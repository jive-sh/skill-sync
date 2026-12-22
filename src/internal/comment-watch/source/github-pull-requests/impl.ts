/**
 * The watched authors' open pull requests in the watched repositories, as one source: one cheap poll covers them all
 * (`queries.ts`). What they say is worked out from GitHub on every listing (`conversations.ts`).
 */
import { Effect, Option, Result, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import type { RepositoryAuthor } from './settings';
import type { WatchStoreError } from '../../store/interface';
import type { NamedPlace } from '../../watching';
import { HttpApi, type Answer } from '../http-api';
import { repositoryImages } from './images';
import { keyOf } from '../../key';
import { created, ordinaryRequest, type Pickup } from '../../notice';
import { isOrder } from '../../protocol';
import { ServiceUnavailable, type ICommentSource, type Listing, type NoticePlace, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import { GitHubGraphQL, NOT_THERE, nothingSpent, ORIGIN, SERVICE, UNKNOWN_SHAPE, type Spent } from '../github-graphql';
import { reviewThread, reviewThreadsAfter, settleReviewThread } from '../github-review-threads';
import { keptOpen } from '../kept-open';
import { untitled } from '../untitled';
import type { ISignIn } from '../sign-in';
import { readConversations, updated, type Conversations, type PullRef } from './conversations';
import * as q from './queries';

const PER_PAGE = 100;
/** How long after a pull request's newest change a read of it is sure to hold every one of that second. */
const SETTLED_AFTER_MS = 5_000;

const User = Schema.NullOr(Schema.Struct({ login: Schema.String }));
/** A comment as REST gives it: what Post reads and makes, which costs no GraphQL points. */
const Made = Schema.Struct({ id: Schema.Finite, html_url: Schema.String, user: User, body: Schema.optionalKey(Schema.NullOr(Schema.String)) });
const Line = Schema.Struct({ ...Made.fields, in_reply_to_id: Schema.optionalKey(Schema.NullOr(Schema.Finite)) });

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

interface Read { readonly updatedAt: string; readonly since: string; readonly pair: string; readonly pull: q.PullRequest }

export class GitHubPullRequestsSource implements ICommentSource {
  readonly id = 'github';
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  private readonly api: HttpApi;
  private readonly graph: GitHubGraphQL;
  private readonly repositories: ReadonlyArray<string>;
  private readonly authors: ReadonlyArray<string>;
  /** Each open pull request as it was last read in full, by node id. */
  private readonly read = new Map<string, Read>();
  /** What every poll reads: the reactions on open plans and on each discussion's Done and first post, and whether each review thread is resolved. */
  private polled: ReadonlyArray<string> = [];
  private eyes: Conversations['eyes'] = [];

  constructor(private readonly set: { readonly pairs: ReadonlyArray<RepositoryAuthor>; readonly tag: string }, deps: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn }) {
    this.repositories = distinct(set.pairs.map((p) => p.repository));
    this.authors = distinct(set.pairs.map((p) => p.author));
    this.settings = this.repositories.map((r) => this.place({ repository: r, name: r, link: `https://github.com/${r}`, missing: null, entry: (a) => ({ id: a.toLowerCase(), name: a, link: `https://github.com/${a}`, missing: null, pulls: [], coveredBy: null }) }));
    this.api = new HttpApi({ service: SERVICE, origin: ORIGIN, scheme: 'Bearer', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': 'comment-watch' }, ...deps });
    this.graph = new GitHubGraphQL(this.api);
  }

  *newSince(cursor: Option.Option<string>, _unanswered?: unknown, _history?: unknown, pickup?: Pickup): Effect.fn.Return<Listing, SourceFailure | WatchStoreError> {
    const was = Option.isNone(cursor) ? { since: {}, open: {} } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const spent = nothingSpent();
    if (pickup) {
      this.eyes = [];
      const { notice } = pickup;
      const empty = { events: [], settles: [], threads: [], watched: [], notes: [], cursor: Option.getOrThrow(cursor) };
      if (!this.repositories.some(repo => same(repo, notice.resource)) || !/^\d+$/.test(notice.conversation)) return empty;
      const [owner, name] = notice.resource.split('/');
      const candidate = yield* this.graph.ask(q.CANDIDATE, { owner, name, number: Number(notice.conversation), id: notice.post }, spent);
      const { repository, node, viewer } = yield* this.graph.part(q.Candidate, candidate.data);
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
      if (isOrder(words) && ordinaryRequest(words) && (yield* pickup.eligible(key, post)) &&
          !node.reactionGroups?.some(g => g.content === 'EYES' && g.viewerHasReacted)) {
        const confirmed = pickup.requested(key, created(node.createdAt));
        const done = yield* Effect.result(Effect.gen(() => this.graph.ask(q.ADD_EYES, { id: node.id }, spent)));
        if (Result.isSuccess(done)) yield* confirmed();
      }
      const entries = yield* this.details([{ id: pull.id, pair: pairKey(pair), since, updatedAt: '' }], spent);
      const valid = entries.filter(e => same(e.pull.repository.nameWithOwner, notice.resource) && e.pull.author &&
        same(e.pull.author.login, pair.author) && e.pull.number === Number(notice.conversation));
      const said = readConversations({ pulls: valid, me: viewer.login, tag: this.set.tag });
      this.eyes = said.eyes;
      return { ...empty, events: said.events.map(e => ({ ...e, before: false })), settles: said.settles, threads: said.threads };
    }
    const plans = this.polled;
    const poll = q.pollQuery({ repositories: this.repositories, authors: this.authors, pairs: this.set.pairs, plans: plans.slice(0, q.PLANS_A_QUERY) });
    const asked = yield* this.graph.ask(poll.query, poll.variables, spent);
    const me = (yield* this.graph.part(q.Viewer, asked.data['viewer'])).login;
    const now = yield* this.clock(asked.date);

    // These first: a pull request read in full below has newer ones.
    this.takePlans(yield* this.graph.part(q.Plans, asked.data['plans']));
    for (let at = q.PLANS_A_QUERY; at < plans.length; at += q.PLANS_A_QUERY) {
      const more = yield* this.graph.ask(q.PLANS, { plans: plans.slice(at, at + q.PLANS_A_QUERY) }, spent);
      this.takePlans(yield* this.graph.part(q.Plans, more.data['plans']));
    }

    const repositories = yield* Effect.forEach(this.repositories, (repository, i) =>
      Effect.map(this.graph.part(q.Repository, asked.data[`r${i}`] ?? null), (found) => ({ repository, found, missing: found === null ? asked.failed.get(`r${i}`) ?? NOT_THERE : null })));
    const accounts = yield* Effect.forEach(this.authors, (author, i) => Effect.map(this.graph.part(q.Account, asked.data[`u${i}`] ?? null), (found) => ({ author, found })));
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
      for (let page = yield* this.graph.part(q.Search, found); ;) {
        for (const pull of page.nodes) open.set(pull.id, { ...pull, pair: key });
        if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null) break;
        page = yield* this.graph.part(q.Search, (yield* this.graph.ask(q.MORE_OPEN, { q: q.searchOf(pair), after: page.pageInfo.endCursor }, spent)).data['found']);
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
      threads: [...said.threads, ...saidLast.threads],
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
      notes: [`${spent.cost} point${spent.cost === 1 ? '' : 's'}${spent.remaining === null ? '' : `, ${spent.remaining} left this hour`}; ${changed.length + closed.length} of ${open.size} pull requests read in full, ${plans.length} plans, discussions and review threads checked`],
    };
  }

  *showReceived({ desired, requested }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, WatchStoreError> {
    const changes = [];
    for (const e of this.eyes) {
      const state = yield* desired(e.key);
      if (state === 'ignore' || e.shown === (state === 'show')) continue;
      changes.push({ ...e, eyes: !e.shown });
    }
    const failed: string[] = [];
    for (const { subject, eyes, key, messageAt } of changes) {
      const confirm = eyes ? requested() : undefined;
      const done = yield* Effect.result(Effect.gen(() => this.graph.ask(eyes ? q.ADD_EYES : q.REMOVE_EYES, { id: subject }, nothingSpent())));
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
   * conversation is a comment, which GitHub cannot resolve, so it is only marked settled. Read again first: a thread
   * resolved or gone already is left as it is.
   */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const ref = yield* this.refOf(signal);
    if (ref.thread === null) return yield* keptOpen.settle(signal);
    return yield* settleReviewThread({ graph: this.graph, repository: ref.repository, pull: ref.pull, comment: ref.thread });
  }

  /** The discussion itself, but where its review thread is resolved or gone: in the pull request's own conversation a post links the comment it is on. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    const ref = yield* this.refOf(signal);
    if (ref.thread === null) return Option.some({ ref: signal.ref, opening: signal.url });
    return Option.flatMap(yield* reviewThread({ graph: this.graph, repository: ref.repository, pull: ref.pull, comment: ref.thread }), ({ isResolved }) => (isResolved ? Option.none() : Option.some({ ref: signal.ref, opening: null })));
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
      const found = yield* this.graph.part(q.Details, (yield* this.graph.ask(q.DETAILS, { ids: batch.map((w) => w.id) }, spent)).data['found']);
      for (const { id, ...w } of batch) {
        const pull = found.find((p) => p?.id === id) ?? null;
        if (pull !== null) read.push({ ...w, pull: yield* this.whole(pull, w.since, spent) });
      }
    }
    return read;
  }

  /** A pull request with every comment and review since a time, and every review thread: its first read holds some of each. */
  private *whole(pull: q.PullRequest, since: string, spent: Spent): Effect.fn.Return<q.PullRequest, SourceFailure> {
    const before = (page: q.PullRequest['comments']['pageInfo'], oldest: string | null | undefined): string | null =>
      page.hasPreviousPage && (oldest === null || oldest === undefined || Date.parse(oldest) >= Date.parse(since)) ? page.startCursor : null;
    const comments = [...pull.comments.nodes];
    for (let from = before(pull.comments.pageInfo, comments[0]?.createdAt); from !== null;) {
      const more = yield* this.graph.part(q.MoreComments, (yield* this.graph.ask(q.MORE_COMMENTS, { id: pull.id, before: from }, spent)).data['found'] ?? null);
      if (more === null) break;
      comments.unshift(...more.comments.nodes);
      from = before(more.comments.pageInfo, comments[0]?.createdAt);
    }
    const reviews = [...pull.reviews.nodes];
    for (let from = before(pull.reviews.pageInfo, reviews[0]?.submittedAt); from !== null;) {
      const more = yield* this.graph.part(q.MoreReviews, (yield* this.graph.ask(q.MORE_REVIEWS, { id: pull.id, before: from }, spent)).data['found'] ?? null);
      if (more === null) break;
      reviews.unshift(...more.reviews.nodes);
      from = before(more.reviews.pageInfo, reviews[0]?.submittedAt);
    }
    const whole: q.Review[] = [];
    for (const review of reviews) {
      const lines = [...review.comments.nodes];
      for (let page = review.comments.pageInfo; page.hasNextPage && page.endCursor !== null;) {
        const more = yield* this.graph.part(q.MoreReviewComments, (yield* this.graph.ask(q.MORE_REVIEW_COMMENTS, { id: review.id, after: page.endCursor }, spent)).data['found'] ?? null);
        if (more === null) break;
        lines.push(...more.comments.nodes);
        page = more.comments.pageInfo;
      }
      whole.push({ ...review, comments: { ...review.comments, nodes: lines } });
    }
    const { nodes, pageInfo } = pull.reviewThreads;
    const more = !pageInfo.hasNextPage || pageInfo.endCursor === null ? []
      : yield* reviewThreadsAfter({ graph: this.graph, repository: pull.repository.nameWithOwner, pull: pull.number, after: pageInfo.endCursor, spent });
    return {
      ...pull, comments: { ...pull.comments, nodes: comments }, reviews: { ...pull.reviews, nodes: whole },
      reviewThreads: { ...pull.reviewThreads, nodes: [...nodes, ...more] },
    };
  }

  private takePlans(plans: typeof q.Plans.Type): void {
    for (const plan of plans) {
      if (plan?.id === undefined) continue;
      for (const [id, entry] of this.read) this.read.set(id, { ...entry, pull: updated(entry.pull, plan.id, plan) });
    }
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
