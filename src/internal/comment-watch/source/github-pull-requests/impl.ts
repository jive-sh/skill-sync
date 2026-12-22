/**
 * The watched authors' open pull requests in the watched repositories, as one source: one cheap poll covers them all
 * (`queries.ts`). What they say is worked out from GitHub on every listing (`conversations.ts`).
 */
import { Effect, Option, Result, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import type { RepositoryAuthor } from './settings';
import type { NamedPlace } from '../../watching';
import { HttpApi, type Answer } from '../http-api';
import { repositoryImages } from './images';
import { keyOf } from '../../key';
import { created, ordinaryRequest, type Pickup } from '../../notice';
import { isOrder } from '../../protocol';
import { Refused, ServiceUnavailable, type ICommentSource, type Listing, type NoticePlace, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import { missingWhereForbidden } from '../forbidden';
import { keptOpen } from '../kept-open';
import { untitled } from '../untitled';
import type { ISignIn } from '../sign-in';
import { readConversations, updated, type Conversations, type PullRef } from './conversations';
import * as q from './queries';

const ORIGIN = 'https://api.github.com';
const SERVICE = 'GitHub';
const PER_PAGE = 100;
/** How long after a pull request's newest change a read of it is sure to hold every one of that second. */
const SETTLED_AFTER_MS = 5_000;
const UNKNOWN_SHAPE = `${SERVICE} answered in a way this version doesn't know`;
const NOT_THERE = "not there, or the signed-in account can't see it";

const User = Schema.NullOr(Schema.Struct({ login: Schema.String }));
/** A comment as REST gives it: what Post reads and makes, which costs no GraphQL points. */
const Made = Schema.Struct({ id: Schema.Finite, html_url: Schema.String, user: User, body: Schema.optionalKey(Schema.NullOr(Schema.String)) });
const Line = Schema.Struct({ ...Made.fields, in_reply_to_id: Schema.optionalKey(Schema.NullOr(Schema.Finite)) });

const GraphQL = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String, type: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Union([Schema.String, Schema.Finite])))) }))),
});

const Cursor = Schema.fromJsonString(Schema.Struct({
  /** When each author was first watched in each repository, by GitHub's clock: what was written earlier was there before. */
  since: Schema.Record(Schema.String, Schema.String),
  /** The pull requests open at the last listing: one no longer open is read a last time, for what was left before it closed. */
  open: Schema.Record(Schema.String, Schema.String),
}));
const Ref = Schema.fromJsonString(Schema.Struct({ repository: Schema.String, pull: Schema.Finite, thread: Schema.NullOr(Schema.String) }));

const pairKey = (p: RepositoryAuthor) => `${p.repository} ${p.author}`.toLowerCase();
const distinct = (names: ReadonlyArray<string>) => [...new Map(names.map((n) => [n.toLowerCase(), n])).values()];
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The next page's URL, as GitHub gives it: never built here. Pure. */
export const nextPage = (link: string | undefined): string | null => /<([^>]+)>;\s*rel="next"/.exec(link ?? '')?.[1] ?? null;

interface Spent { cost: number; remaining: number | null }
interface Asked { readonly data: Readonly<Record<string, unknown>>; readonly failed: ReadonlyMap<string, string>; readonly date: string | undefined }
interface Read { readonly updatedAt: string; readonly since: string; readonly pair: string; readonly pull: q.PullRequest }

export class GitHubPullRequestsSource implements ICommentSource {
  readonly id = 'github';
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  private readonly api: HttpApi;
  private readonly repositories: ReadonlyArray<string>;
  private readonly authors: ReadonlyArray<string>;
  /** Each open pull request as it was last read in full, by node id. */
  private readonly read = new Map<string, Read>();
  /** The posts whose reactions every poll reads: open plans, and each discussion's Done and first post. */
  private polled: ReadonlyArray<string> = [];
  private eyes: Conversations['eyes'] = [];

  constructor(private readonly set: { readonly pairs: ReadonlyArray<RepositoryAuthor>; readonly tag: string }, deps: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn }) {
    this.repositories = distinct(set.pairs.map((p) => p.repository));
    this.authors = distinct(set.pairs.map((p) => p.author));
    this.settings = this.repositories.map((r) => this.place({ repository: r, name: r, link: `https://github.com/${r}`, missing: null, entry: (a) => ({ id: a.toLowerCase(), name: a, link: `https://github.com/${a}`, missing: null, pulls: [], coveredBy: null }) }));
    this.api = new HttpApi({ service: SERVICE, origin: ORIGIN, scheme: 'Bearer', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': 'comment-watch' }, ...deps });
  }

  *newSince(cursor: Option.Option<string>, _unanswered?: unknown, _history?: unknown, pickup?: Pickup): Effect.fn.Return<Listing, SourceFailure> {
    const was = Option.isNone(cursor) ? { since: {}, open: {} } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const spent: Spent = { cost: 0, remaining: null };
    if (pickup) {
      this.eyes = [];
      const { notice } = pickup;
      const empty = { events: [], settles: [], watched: [], notes: [], cursor: Option.getOrThrow(cursor) };
      if (!this.repositories.some(repo => same(repo, notice.resource)) || !/^\d+$/.test(notice.conversation)) return empty;
      const [owner, name] = notice.resource.split('/');
      const candidate = yield* this.ask(q.CANDIDATE, { owner, name, number: Number(notice.conversation), id: notice.post }, spent);
      const { repository, node, viewer } = yield* this.part(q.Candidate, candidate.data);
      const pull = repository?.pullRequest;
      if (!repository || !pull?.author || !node || node.state === 'PENDING' || node.id !== notice.post || String(repository.databaseId) !== notice.tenant ||
          !same(repository.nameWithOwner, notice.resource) || repository.isArchived || pull.state !== 'OPEN' ||
          !(node.url.startsWith(pull.url + '#') || node.url.startsWith(pull.url + '/'))) return empty;
      const pair = this.set.pairs.find(p => same(p.repository, notice.resource) && same(p.author, pull.author!.login));
      if (!pair) return empty;
      const since = was.since[pairKey(pair)];
      const at = created(node.submittedAt ?? node.createdAt);
      if (!since || !(at >= created(since)) || (node.__typename === 'PullRequestReview' && !node.submittedAt)) return empty;
      const key = keyOf({ of: this.id, id: node.id });
      const post = node.__typename === 'PullRequestReview' ? 'review:' + node.id :
        (node.__typename === 'IssueComment' ? 'conversation:' : 'line:') + node.fullDatabaseId;
      const words = { text: node.body, tag: this.set.tag };
      if (isOrder(words) && ordinaryRequest(words) && pickup.eligible(key, post) &&
          !node.reactionGroups?.some(g => g.content === 'EYES' && g.viewerHasReacted)) {
        const confirmed = pickup.requested(key, created(node.createdAt));
        const done = yield* Effect.result(Effect.gen(() => this.ask(q.ADD_EYES, { id: node.id }, spent)));
        if (Result.isSuccess(done)) confirmed();
      }
      const entries = yield* this.details([{ id: pull.id, pair: pairKey(pair), since, updatedAt: '' }], spent);
      const valid = entries.filter(e => same(e.pull.repository.nameWithOwner, notice.resource) && e.pull.author &&
        same(e.pull.author.login, pair.author) && e.pull.number === Number(notice.conversation));
      const said = readConversations({ pulls: valid, me: viewer.login, tag: this.set.tag });
      this.eyes = said.eyes;
      return { ...empty, events: said.events.map(e => ({ ...e, before: false })), settles: said.settles };
    }
    const plans = this.polled;
    const poll = q.pollQuery({ repositories: this.repositories, authors: this.authors, pairs: this.set.pairs, plans: plans.slice(0, q.PLANS_A_QUERY) });
    const asked = yield* this.ask(poll.query, poll.variables, spent);
    const me = (yield* this.part(q.Viewer, asked.data['viewer'])).login;
    const now = yield* this.clock(asked.date);

    // The reactions on open plans, first: a pull request read in full below has newer ones.
    this.takePlans(yield* this.part(q.Plans, asked.data['plans']));
    for (let at = q.PLANS_A_QUERY; at < plans.length; at += q.PLANS_A_QUERY) {
      const more = yield* this.ask(q.PLANS, { plans: plans.slice(at, at + q.PLANS_A_QUERY) }, spent);
      this.takePlans(yield* this.part(q.Plans, more.data['plans']));
    }

    const repositories = yield* Effect.forEach(this.repositories, (repository, i) =>
      Effect.map(this.part(q.Repository, asked.data[`r${i}`] ?? null), (found) => ({ repository, found, missing: found === null ? asked.failed.get(`r${i}`) ?? NOT_THERE : null })));
    const accounts = yield* Effect.forEach(this.authors, (author, i) => Effect.map(this.part(q.Account, asked.data[`u${i}`] ?? null), (found) => ({ author, found })));
    const repositoryOf = (name: string) => repositories.find((r) => same(r.repository, name))!;
    const accountOf = (name: string) => accounts.find((a) => same(a.author, name))!.found;

    const open = new Map<string, q.OpenPull & { readonly pair: string }>();
    const since: Record<string, string> = {};
    /** Why a repository and author could not be read now, by pair: what is known of them stands. */
    const unread = new Map<string, string>();
    for (const [i, pair] of this.set.pairs.entries()) {
      const key = pairKey(pair);
      const found = asked.data[`s${i}`] ?? null;
      const why = repositoryOf(pair.repository).missing ?? asked.failed.get(`s${i}`) ?? (found === null ? UNKNOWN_SHAPE : null);
      if (why !== null) unread.set(key, why);
      if (why !== null || accountOf(pair.author) === null) {
        // One never read starts when it first is.
        if (was.since[key] !== undefined) since[key] = was.since[key];
        continue;
      }
      since[key] = was.since[key] ?? now;
      for (let page = yield* this.part(q.Search, found); ;) {
        for (const pull of page.nodes) open.set(pull.id, { ...pull, pair: key });
        if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null) break;
        page = yield* this.part(q.Search, (yield* this.ask(q.MORE_OPEN, { q: q.searchOf(pair), after: page.pageInfo.endCursor }, spent)).data['found']);
      }
    }

    for (const [id, read] of this.read) if (!open.has(id) && !unread.has(read.pair)) this.read.delete(id);
    const changed = [...open.values()].filter((p) => this.read.get(p.id)?.updatedAt !== p.updatedAt);
    // GitHub's times are to the second: one that changed as it was read may change again in that second, so it is read once more.
    const settled = (p: q.OpenPull) => Date.parse(p.updatedAt) < Date.parse(now) - SETTLED_AFTER_MS;
    for (const entry of yield* this.details(changed.map((p) => ({ id: p.id, updatedAt: settled(p) ? p.updatedAt : '', pair: p.pair, since: since[p.pair]! })), spent)) this.read.set(entry.pull.id, entry);
    // One that has closed since is read a last time. Until this listing is taken the cursor still names it, so it is read again.
    const closed = yield* this.details(Object.entries(was.open).flatMap(([id, pair]) => (open.has(id) || unread.has(pair) || since[pair] === undefined ? [] : [{ id, updatedAt: '', pair, since: since[pair] }])), spent);

    const said = readConversations({ pulls: [...this.read.values()], me, tag: this.set.tag });
    const saidLast = readConversations({ pulls: closed, me, tag: this.set.tag });
    this.polled = [...new Set([...said.openPlans, ...said.settling])];
    this.eyes = [...said.eyes, ...saidLast.eyes];
    const keptOpen = Object.entries(was.open).filter(([, pair]) => unread.has(pair));
    return {
      events: [...said.events, ...saidLast.events].map(({ event, conversation }) => ({ event, before: false, conversation })),
      settles: [...said.settles, ...saidLast.settles],
      cursor: JSON.stringify({ since, open: Object.fromEntries([...keptOpen, ...[...open.values()].map((p) => [p.id, p.pair] as const)]) } satisfies (typeof Cursor)['Type']),
      watched: repositories.map(({ repository, found, missing }) => this.place({
        repository, name: found?.nameWithOwner ?? repository, link: found?.url ?? `https://github.com/${repository}`, missing,
        entry: (author) => {
          const account = accountOf(author);
          return {
            id: author.toLowerCase(), name: account?.login ?? author, link: account?.url ?? `https://github.com/${author}`,
            missing: account === null ? `${SERVICE} has no such account` : missing === null ? unread.get(pairKey({ repository, author })) ?? null : null,
            pulls: [...open.values()].filter((p) => p.pair === pairKey({ repository, author })).map((p) => ({ title: p.title, number: p.number, link: p.url })),
            coveredBy: null,
          };
        },
      })),
      notes: [`${spent.cost} point${spent.cost === 1 ? '' : 's'}${spent.remaining === null ? '' : `, ${spent.remaining} left this hour`}; ${changed.length + closed.length} of ${open.size} pull requests read in full, ${plans.length} plans and discussions checked for reactions`],
    };
  }

  *showReceived({ desired, requested }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, import('../../store/interface').WatchStoreError> {
    const changes = this.eyes.flatMap((e) => {
      const state = desired(e.key);
      if (state === 'ignore' || e.shown === (state === 'show')) return [];
      return [{ ...e, eyes: !e.shown }];
    });
    const failed: string[] = [];
    for (const { subject, eyes, key, messageAt } of changes) {
      const confirm = eyes ? requested() : undefined;
      const done = yield* Effect.result(Effect.gen(() => this.ask(eyes ? q.ADD_EYES : q.REMOVE_EYES, { id: subject }, { cost: 0, remaining: null })));
      if (Result.isFailure(done)) {
        failed.push(`👀 could not be ${eyes ? 'put on' : 'taken off'} a comment: ${done.failure.reason}`);
        continue;
      }
      if (confirm) yield* confirm(key, messageAt);
      // A reaction doesn't change its pull request's `updatedAt`, so it is not read again for this.
      for (const [pull, entry] of this.read) this.read.set(pull, { ...entry, pull: updated(entry.pull, subject, { eyes }) });
    }
    return { changed: changes.length - failed.length, failed };
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const ref = yield* this.refOf(event);
    const me = (yield* this.api.get(`${ORIGIN}/user`, Schema.Struct({ login: Schema.String }))).body.login;
    const post = (kind: 'line' | 'conversation') => (c: typeof Made.Type): ThreadPost => ({ post: `${kind}:${c.id}`, author: c.user?.login ?? 'a deleted account', text: c.body ?? '', url: c.html_url, mine: c.user !== null && same(c.user.login, me) });
    if (ref.thread === null) return (yield* this.every(`${ORIGIN}/repos/${ref.repository}/issues/${ref.pull}/comments?per_page=${PER_PAGE}`, Made)).map(post('conversation'));
    const lines = yield* this.every(`${ORIGIN}/repos/${ref.repository}/pulls/${ref.pull}/comments?per_page=${PER_PAGE}`, Line);
    return lines.filter((c) => String(c.id) === ref.thread || String(c.in_reply_to_id) === ref.thread).map(post('line'));
  }

  /** GitHub posts nothing of its own in a conversation when a comment is answered. */
  *removeNotices(): Effect.fn.Return<Removed, SourceFailure> {
    return { removed: 0, failed: [] };
  }

  /**
   * Resolves the review thread a discussion is, and leaves the pull request open. A discussion in the pull request's own
   * conversation is a comment, which GitHub cannot resolve, so it is only marked settled. Read again first: a thread resolved
   * already is left as it is.
   */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const ref = yield* this.refOf(signal);
    if (ref.thread === null) return yield* keptOpen.settle(signal);
    const thread = yield* this.reviewThread({ ...ref, thread: ref.thread });
    if (thread.isResolved) return { settled: 'the review thread was resolved already' };
    const maybeMissing = yield* missingWhereForbidden(() => this.resolve(thread.id), {
      permission: `the Write role in ${ref.repository} for the account posting this`,
      grant: `have an admin of the repository open https://github.com/${ref.repository}/settings/access and give that account the Write role`,
    });
    return Option.isSome(maybeMissing) ? { missing: maybeMissing.value } : { settled: 'resolved the review thread' };
  }

  /** The discussion itself, but where its review thread is resolved: in the pull request's own conversation a post links the comment it is on. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    const ref = yield* this.refOf(signal);
    if (ref.thread === null) return Option.some({ ref: signal.ref, opening: signal.url });
    const { isResolved } = yield* this.reviewThread({ ...ref, thread: ref.thread });
    return isResolved ? Option.none() : Option.some({ ref: signal.ref, opening: null });
  }

  private *resolve(id: string): Effect.fn.Return<void, SourceFailure> {
    const resolved = yield* this.part(q.Resolved, (yield* this.ask(q.RESOLVE_THREAD, { id }, { cost: 0, remaining: null })).data);
    if (resolved.resolveReviewThread?.thread?.isResolved !== true) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'the review thread was not confirmed resolved', plain: 'GitHub did not confirm the thread is resolved' }));
  }

  /** A review thread by its first comment, as GitHub has it now. */
  private *reviewThread(ref: PullRef & { readonly thread: string }): Effect.fn.Return<{ readonly id: string; readonly isResolved: boolean }, SourceFailure> {
    const [owner, name] = ref.repository.split('/') as [string, string];
    for (let after: string | null = null; ;) {
      const asked: Asked = yield* this.ask(q.REVIEW_THREADS, { owner, name, number: ref.pull, after }, { cost: 0, remaining: null });
      const found: typeof q.ReviewThreads.Type = yield* this.part(q.ReviewThreads, asked.data['found'] ?? null);
      const page = found?.pullRequest?.reviewThreads;
      if (page === undefined) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `${ref.repository}#${ref.pull}: ${NOT_THERE}`, status: 404, plain: NOT_THERE }));
      const thread = page.nodes.find((t) => t.comments.nodes.some((c) => String(c.fullDatabaseId) === ref.thread));
      if (thread !== undefined) return thread;
      if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `review thread ${ref.thread} is not on ${ref.repository}#${ref.pull}`, status: 404, plain: 'the review thread is no longer on the pull request' }));
      after = page.pageInfo.endCursor;
    }
  }

  *images(event: Pick<SourceEvent, 'key' | 'ref'>) {
    const ref = yield* this.refOf(event);
    return repositoryImages(this.api, ref.repository);
  }

  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const ref = yield* this.refOf(event);
    const url = ref.thread === null ? `${ORIGIN}/repos/${ref.repository}/issues/${ref.pull}/comments` : `${ORIGIN}/repos/${ref.repository}/pulls/${ref.pull}/comments/${ref.thread}/replies`;
    const { body } = yield* this.api.send({ method: 'POST', url, body: { body: text } }, Made);
    return { post: `${ref.thread === null ? 'conversation' : 'line'}:${body.id}`, author: body.user?.login ?? 'this account', text, url: body.html_url, mine: true };
  }

  /** Pull requests read in full, with every comment and review since each was first watched. One GitHub no longer has is left out. */
  private *details(wanted: ReadonlyArray<Omit<Read, 'pull'> & { readonly id: string }>, spent: Spent): Effect.fn.Return<ReadonlyArray<Read>, SourceFailure> {
    const read: Read[] = [];
    for (let at = 0; at < wanted.length; at += q.DETAILS_A_QUERY) {
      const batch = wanted.slice(at, at + q.DETAILS_A_QUERY);
      const found = yield* this.part(q.Details, (yield* this.ask(q.DETAILS, { ids: batch.map((w) => w.id) }, spent)).data['found']);
      for (const { id, ...w } of batch) {
        const pull = found.find((p) => p?.id === id) ?? null;
        if (pull !== null) read.push({ ...w, pull: yield* this.whole(pull, w.since, spent) });
      }
    }
    return read;
  }

  /** A pull request with every comment and review since a time: its first read holds the newest of each. */
  private *whole(pull: q.PullRequest, since: string, spent: Spent): Effect.fn.Return<q.PullRequest, SourceFailure> {
    const before = (page: q.PullRequest['comments']['pageInfo'], oldest: string | null | undefined): string | null =>
      page.hasPreviousPage && (oldest === null || oldest === undefined || Date.parse(oldest) >= Date.parse(since)) ? page.startCursor : null;
    const comments = [...pull.comments.nodes];
    for (let from = before(pull.comments.pageInfo, comments[0]?.createdAt); from !== null;) {
      const more = yield* this.part(q.MoreComments, (yield* this.ask(q.MORE_COMMENTS, { id: pull.id, before: from }, spent)).data['found'] ?? null);
      if (more === null) break;
      comments.unshift(...more.comments.nodes);
      from = before(more.comments.pageInfo, comments[0]?.createdAt);
    }
    const reviews = [...pull.reviews.nodes];
    for (let from = before(pull.reviews.pageInfo, reviews[0]?.submittedAt); from !== null;) {
      const more = yield* this.part(q.MoreReviews, (yield* this.ask(q.MORE_REVIEWS, { id: pull.id, before: from }, spent)).data['found'] ?? null);
      if (more === null) break;
      reviews.unshift(...more.reviews.nodes);
      from = before(more.reviews.pageInfo, reviews[0]?.submittedAt);
    }
    const whole: q.Review[] = [];
    for (const review of reviews) {
      const lines = [...review.comments.nodes];
      for (let page = review.comments.pageInfo; page.hasNextPage && page.endCursor !== null;) {
        const more = yield* this.part(q.MoreReviewComments, (yield* this.ask(q.MORE_REVIEW_COMMENTS, { id: review.id, after: page.endCursor }, spent)).data['found'] ?? null);
        if (more === null) break;
        lines.push(...more.comments.nodes);
        page = more.comments.pageInfo;
      }
      whole.push({ ...review, comments: { ...review.comments, nodes: lines } });
    }
    return { ...pull, comments: { ...pull.comments, nodes: comments }, reviews: { ...pull.reviews, nodes: whole } };
  }

  private takePlans(plans: typeof q.Plans.Type): void {
    for (const plan of plans) {
      if (plan?.id === undefined || plan.reactions === undefined) continue;
      for (const [id, entry] of this.read) this.read.set(id, { ...entry, pull: updated(entry.pull, plan.id, { reactions: plan.reactions }) });
    }
  }

  /** Asks GraphQL. GitHub answers a part it refuses with none of it and an error naming it, beside the parts it gives. */
  private *ask(query: string, variables: object, spent: Spent): Effect.fn.Return<Asked, SourceFailure> {
    const { body, headers } = yield* this.api.send({ method: 'POST', url: `${ORIGIN}/graphql`, body: { query, variables } }, GraphQL);
    const errors = body.errors ?? [];
    const why = errors.map((e) => e.message).join('; ');
    // A limit reached is answered with 200 and an error.
    if (errors.some((e) => e.type === 'RATE_LIMITED' || /rate limit/i.test(e.message)) || (errors.length > 0 && headers['x-ratelimit-remaining'] === '0')) {
      return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: why, plain: `${SERVICE}'s limit on requests is reached` }));
    }
    const isMutation = query.startsWith('mutation');
    const named = errors.filter((e) => e.path !== undefined && e.path !== null && e.path.length > 0);
    if (isMutation && errors.length > 0) return yield* Effect.fail(new Refused({ service: SERVICE, reason: why, status: errors.some((e) => e.type === 'FORBIDDEN') ? 403 : null, plain: `${SERVICE} refused` }));
    if (typeof body.data !== 'object' || body.data === null || named.length < errors.length) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: why === '' ? 'no data' : why, plain: UNKNOWN_SHAPE }));
    const data = body.data as Readonly<Record<string, unknown>>;
    if (!isMutation) {
      const { rateLimit } = yield* this.part(q.Answered, data);
      spent.cost += rateLimit.cost;
      spent.remaining = rateLimit.remaining;
    }
    const plain = (type: string | undefined) => (type === 'NOT_FOUND' ? NOT_THERE : type === 'FORBIDDEN' ? "the signed-in account isn't allowed to" : `${SERVICE} refused`);
    return { data, failed: new Map(named.map((e) => [String(e.path![0]), plain(e.type)])), date: headers['date'] };
  }

  private part<A>(schema: Schema.Codec<A, unknown>, value: unknown): Effect.Effect<A, SourceFailure> {
    return Effect.mapError(Schema.decodeUnknownEffect(schema)(value), (e) => new ServiceUnavailable({ service: SERVICE, reason: `an answer of a shape this version does not know: ${e.message.slice(0, 300)}`, plain: UNKNOWN_SHAPE }));
  }

  /** GitHub's clock, never this machine's: the times compared with it are GitHub's. */
  private *clock(date: string | undefined): Effect.fn.Return<string, SourceFailure> {
    if (date === undefined || Number.isNaN(Date.parse(date))) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'its answer carries no date', plain: UNKNOWN_SHAPE }));
    return new Date(Date.parse(date)).toISOString();
  }

  /** Every item of a REST listing, following GitHub's own link to each next page. */
  private *every<A>(first: string, item: Schema.Codec<A, unknown>): Effect.fn.Return<ReadonlyArray<A>, SourceFailure> {
    const all: A[] = [];
    for (let url: string | null = first; url !== null;) {
      const page: Answer<ReadonlyArray<A>> = yield* this.api.get(url, Schema.Array(item));
      all.push(...page.body);
      url = nextPage(page.headers['link']);
    }
    return all;
  }

  private place(p: { readonly repository: string; readonly name: string; readonly link: string; readonly missing: string | null; readonly entry: (author: string) => NamedPlace['entries'][number] }): NamedPlace {
    return { id: p.repository.toLowerCase(), kind: 'github-pull-requests', name: p.name, link: p.link, missing: p.missing, entries: this.set.pairs.filter((x) => same(x.repository, p.repository)).map((x) => p.entry(x.author)) };
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<PullRef> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }
}
