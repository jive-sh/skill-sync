/**
 * The watched authors' open pull requests in the watched repositories, as one source: one cheap poll covers them all
 * (`queries.ts`). What they say is worked out from GitHub on every listing (`conversations.ts`).
 */
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import type { RepositoryAuthor } from './settings';
import type { WatchStoreError } from '../../store/interface';
import type { NamedPlace } from '../../watching';
import { HttpApi, type Answer } from '../http-api';
import { repositoryImages } from './images';
import { keyOf } from '../../key';
import { created, ordinaryRequest } from '../../notice';
import { isOrder } from '../../protocol';
import { defaultAcceptsReminder, defaultAwaitsListing, NO_NEW_SINCE_OPTIONS, noClearReceived, ServiceUnavailable, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listing, type NewSinceOptions, type NoticePlace, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import { GitHubGraphQL, NOT_THERE, nothingSpent, ORIGIN, SERVICE, UNKNOWN_SHAPE, type Spent } from '../github-graphql';
import { reviewThread, reviewThreadsAfter, settleReviewThread } from '../github-review-threads';
import { keptOpen } from '../kept-open';
import { untitled } from '../untitled';
import type { ISignIn } from '../sign-in';
import { readConversations, updated, type Conversations } from './conversations';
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
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const recordGet = <V>(record: Readonly<Record<string, V>>, key: string): Option.Option<V> => Option.fromUndefinedOr(record[key]);
const splitRepository = (repository: string): readonly [string, string] => {
  const parts = repository.split('/');
  return [
    Option.getOrElse(EffectArray.get(parts, 0), () => ''),
    Option.getOrElse(EffectArray.get(parts, 1), () => ''),
  ];
};
const noneString = Option.getOrNull(Option.none<string>());

const parseNextPage = (link: Option.Option<string>): Option.Option<string> =>
  Option.flatMap(link, (header) =>
    Option.fromNullOr(/<([^>]+)>;\s*rel="next"/.exec(header)).pipe(
      Option.flatMap((match) => EffectArray.get(match, 1)),
      Option.flatMap(Option.fromUndefinedOr),
    ),
  );

/** The next page's URL, as GitHub gives it: never built here. Pure. */
export const nextPage = (link: string | undefined): string | null =>
  Option.getOrNull(parseNextPage(Option.fromUndefinedOr(link)));

interface Read { readonly updatedAt: string; readonly since: string; readonly pair: string; readonly pull: q.PullRequest }
interface DecodedRef { readonly repository: string; readonly pull: number; readonly thread: Option.Option<string> }

export class GitHubPullRequestsSource implements ICommentSource {
  readonly id = 'github';
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly replyFormat = 'markdown' as const;
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  readonly acceptsReminder = defaultAcceptsReminder;
  readonly awaitsListing = defaultAwaitsListing;
  readonly authorize = SOURCE_DEFAULTS.authorize;
  readonly clearReceived = noClearReceived;
  readonly removeDeletedImage = SOURCE_DEFAULTS.removeDeletedImage;
  readonly prepareReply = SOURCE_DEFAULTS.prepareReply;
  readonly images = Option.some((event: Pick<SourceEvent, 'key' | 'ref'>) => this.resolveImages(event));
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
    this.settings = this.repositories.map((r) => this.place({
      repository: r,
      name: r,
      link: `https://github.com/${r}`,
      missing: Option.none(),
      entry: (a) => ({ id: a.toLowerCase(), name: a, link: `https://github.com/${a}`, missing: noneString, pulls: [], coveredBy: noneString }),
    }));
    this.api = new HttpApi({ service: SERVICE, origin: ORIGIN, scheme: 'Bearer', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': 'comment-watch' }, ...deps });
    this.graph = new GitHubGraphQL(this.api);
  }

  *newSince(cursor: Option.Option<string>, options: NewSinceOptions = NO_NEW_SINCE_OPTIONS): Effect.fn.Return<Listing, SourceFailure | WatchStoreError> {
    const was = Option.isNone(cursor) ? { since: {}, open: {} } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const spent = nothingSpent();
    const maybePickup = options.pickup;
    if (Option.isSome(maybePickup)) {
      this.eyes = [];
      const currentPickup = maybePickup.value;
      const { notice } = currentPickup;
      const empty = { events: [], settles: [], threads: [], watched: [], notes: [], cursor: Option.getOrThrow(cursor) };
      if (!this.repositories.some((repo) => same(repo, notice.resource)) || !/^\d+$/.test(notice.conversation)) return empty;
      const [owner, name] = splitRepository(notice.resource);
      const candidate = yield* this.graph.ask(q.CANDIDATE, { owner, name, number: Number(notice.conversation), id: notice.post }, spent);
      const decoded = yield* this.graph.part(q.Candidate, candidate.data);
      const maybeRepository = Option.fromNullOr(decoded.repository);
      const maybePull = Option.flatMap(maybeRepository, (repo) => Option.fromNullOr(repo.pullRequest));
      const maybePullAuthor = Option.flatMap(maybePull, (pr) => Option.fromNullOr(pr.author));
      const maybeNode = Option.fromNullOr(decoded.node);
      if (Option.isNone(maybeRepository) || Option.isNone(maybePull) || Option.isNone(maybePullAuthor) || Option.isNone(maybeNode)) return empty;
      const repository = maybeRepository.value;
      const pull = maybePull.value;
      const pullAuthor = maybePullAuthor.value;
      const node = maybeNode.value;
      if (Option.contains(Option.fromUndefinedOr(node.state), 'PENDING') || node.id !== notice.post || String(repository.databaseId) !== notice.tenant ||
          !same(repository.nameWithOwner, notice.resource) || repository.isArchived || pull.state !== 'OPEN' ||
          !(node.url.startsWith(pull.url + '#') || node.url.startsWith(pull.url + '/'))) return empty;
      const maybePair = EffectArray.findFirst(this.set.pairs, (p) => same(p.repository, notice.resource) && same(p.author, pullAuthor.login));
      if (Option.isNone(maybePair)) return empty;
      const pair = maybePair.value;
      const maybeSince = recordGet(was.since, pairKey(pair)).pipe(Option.filter((value) => value.length > 0));
      const maybeSubmittedAt = Option.fromNullishOr(node.submittedAt).pipe(Option.filter((value) => value.length > 0));
      const maybeCreatedAt = Option.fromUndefinedOr(node.createdAt);
      const at = created(Option.getOrUndefined(Option.orElse(maybeSubmittedAt, () => maybeCreatedAt)));
      if (Option.isNone(maybeSince) || !(at >= created(maybeSince.value)) || (node.__typename === 'PullRequestReview' && Option.isNone(maybeSubmittedAt))) return empty;
      const since = maybeSince.value;
      const key = keyOf({ of: this.id, id: node.id });
      const post = node.__typename === 'PullRequestReview' ? 'review:' + node.id :
        (node.__typename === 'IssueComment' ? 'conversation:' : 'line:') + Option.getOrElse(Option.map(Option.fromUndefinedOr(node.fullDatabaseId), String), () => '');
      const words = { text: node.body, tag: this.set.tag };
      const hasViewerEyes = Option.exists(
        Option.fromNullOr(node.reactionGroups),
        (groups) => groups.some((g) => g.content === 'EYES' && g.viewerHasReacted),
      );
      if (isOrder(words) && ordinaryRequest(words) && (yield* currentPickup.eligible(key, post)) && !hasViewerEyes) {
        const confirmed = currentPickup.requested(key, created(Option.getOrUndefined(maybeCreatedAt)));
        const done = yield* Effect.result(Effect.gen(() => this.graph.ask(q.ADD_EYES, { id: node.id }, spent)));
        if (Result.isSuccess(done)) yield* confirmed();
      }
      const entries = yield* this.details([{ id: pull.id, pair: pairKey(pair), since, updatedAt: '' }], spent);
      const valid = entries.filter((e) =>
        same(e.pull.repository.nameWithOwner, notice.resource) &&
        Option.exists(Option.fromNullOr(e.pull.author), (author) => same(author.login, pair.author)) &&
        e.pull.number === Number(notice.conversation),
      );
      const said = readConversations({ pulls: valid, me: decoded.viewer.login, tag: this.set.tag });
      this.eyes = said.eyes;
      return { ...empty, events: said.events.map((e) => ({ ...e, before: false, reopens: false })), settles: said.settles, threads: said.threads };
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
      Effect.map(this.graph.part(q.Repository, Option.getOrNull(recordGet(asked.data, `r${i}`))), (rawFound) => {
        const found = Option.fromNullOr(rawFound);
        const missing = Option.isSome(found)
          ? Option.none<string>()
          : Option.some(Option.getOrElse(mapGet(asked.failed, `r${i}`), () => NOT_THERE));
        return { repository, found, missing };
      }),
    );
    const accounts = yield* Effect.forEach(this.authors, (author, i) =>
      Effect.map(this.graph.part(q.Account, Option.getOrNull(recordGet(asked.data, `u${i}`))), (rawFound) => ({
        author,
        found: Option.fromNullOr(rawFound),
      })),
    );
    const repositoryOf = (name: string) => EffectArray.findFirst(repositories, (r) => same(r.repository, name));
    const accountOf = (name: string) => Option.flatMap(EffectArray.findFirst(accounts, (a) => same(a.author, name)), (a) => a.found);

    const open = new Map<string, q.OpenPull & { readonly pair: string }>();
    const since: Record<string, string> = {};
    /** Why a repository and author could not be read now, by pair: what is known of them stands. */
    const unread = new Map<string, string>();
    for (const [i, pair] of this.set.pairs.entries()) {
      const key = pairKey(pair);
      const maybeFound = Option.fromNullishOr(asked.data[`s${i}`]);
      const maybeRepoMissing = Option.flatMap(repositoryOf(pair.repository), (r) => r.missing);
      const maybeWhy = Option.orElse(
        maybeRepoMissing,
        () => Option.orElse(mapGet(asked.failed, `s${i}`), () => (Option.isNone(maybeFound) ? Option.some(UNKNOWN_SHAPE) : Option.none<string>())),
      );
      if (Option.isSome(maybeWhy)) unread.set(key, maybeWhy.value);
      const maybePreviousSince = recordGet(was.since, key);
      if (Option.isSome(maybeWhy) || Option.isNone(accountOf(pair.author))) {
        // One never read starts when it first is.
        if (Option.isSome(maybePreviousSince)) since[key] = maybePreviousSince.value;
        continue;
      }
      since[key] = Option.getOrElse(maybePreviousSince, () => now);
      for (let page = yield* this.graph.part(q.Search, Option.getOrNull(maybeFound)); ;) {
        for (const pull of page.nodes) open.set(pull.id, { ...pull, pair: key });
        const maybeNext = page.pageInfo.hasNextPage ? Option.fromNullOr(page.pageInfo.endCursor) : Option.none<string>();
        if (Option.isNone(maybeNext)) break;
        const more = yield* this.graph.ask(q.MORE_OPEN, { q: q.searchOf(pair), after: maybeNext.value }, spent);
        page = yield* this.graph.part(q.Search, Option.getOrNull(recordGet(more.data, 'found')));
      }
    }

    for (const [id, read] of this.read) if (!open.has(id) && !unread.has(read.pair)) this.read.delete(id);
    const changed = [...open.values()].filter((p) => !Option.exists(mapGet(this.read, p.id), (entry) => entry.updatedAt === p.updatedAt));
    // GitHub's times are to the second: one that changed as it was read may change again in that second, so it is read once more.
    const settled = (p: q.OpenPull) => Date.parse(p.updatedAt) < Date.parse(now) - SETTLED_AFTER_MS;
    const changedWanted = changed.flatMap((p) => Option.toArray(
      Option.map(recordGet(since, p.pair), (pairSince) => ({
        id: p.id,
        updatedAt: settled(p) ? p.updatedAt : '',
        pair: p.pair,
        since: pairSince,
      })),
    ));
    for (const entry of yield* this.details(changedWanted, spent)) this.read.set(entry.pull.id, entry);
    // One that has closed since is read a last time. Until this listing is taken the cursor still names it, so it is read again.
    const closedWanted = Object.entries(was.open).flatMap(([id, pair]) => Option.toArray(
      open.has(id) || unread.has(pair)
        ? Option.none()
        : Option.map(recordGet(since, pair), (pairSince) => ({ id, updatedAt: '', pair, since: pairSince })),
    ));
    const closed = yield* this.details(closedWanted, spent);

    const said = readConversations({ pulls: [...this.read.values()], me, tag: this.set.tag });
    const saidLast = readConversations({ pulls: closed, me, tag: this.set.tag });
    this.polled = [...new Set([...said.openPlans, ...said.settling])];
    this.eyes = [...said.eyes, ...saidLast.eyes];
    const keptOpen = Object.entries(was.open).filter(([, pair]) => unread.has(pair));
    return {
      events: [...said.events, ...saidLast.events].map(({ event, conversation }) => ({ event, before: false, conversation, reopens: false })),
      settles: [...said.settles, ...saidLast.settles],
      threads: [...said.threads, ...saidLast.threads],
      cursor: JSON.stringify({ since, open: Object.fromEntries([...keptOpen, ...[...open.values()].map((p) => [p.id, p.pair] as const)]) } satisfies (typeof Cursor)['Type']),
      watched: repositories.map(({ repository, found, missing }) => this.place({
        repository,
        name: Option.match(found, { onNone: () => repository, onSome: (r) => r.nameWithOwner }),
        link: Option.match(found, { onNone: () => `https://github.com/${repository}`, onSome: (r) => r.url }),
        missing,
        entry: (author) => {
          const account = accountOf(author);
          const entryMissing = Option.isNone(account)
            ? Option.some(`${SERVICE} has no such account`)
            : Option.isNone(missing)
              ? mapGet(unread, pairKey({ repository, author }))
              : Option.none<string>();
          return {
            id: author.toLowerCase(),
            name: Option.match(account, { onNone: () => author, onSome: (a) => a.login }),
            link: Option.match(account, { onNone: () => `https://github.com/${author}`, onSome: (a) => a.url }),
            missing: Option.getOrNull(entryMissing),
            pulls: [...open.values()].filter((p) => p.pair === pairKey({ repository, author })).map((p) => ({ title: p.title, number: p.number, link: p.url })),
            coveredBy: noneString,
          };
        },
      })),
      notes: [`${spent.cost} point${spent.cost === 1 ? '' : 's'}${Option.match(spent.remaining, { onNone: () => '', onSome: (remaining) => `, ${remaining} left this hour` })}; ${changed.length + closed.length} of ${open.size} pull requests read in full, ${plans.length} plans, discussions and review threads checked`],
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
      const maybeConfirm = eyes ? Option.some(requested()) : Option.none();
      const done = yield* Effect.result(Effect.gen(() => this.graph.ask(eyes ? q.ADD_EYES : q.REMOVE_EYES, { id: subject }, nothingSpent())));
      if (Result.isFailure(done)) {
        failed.push(`👀 could not be ${eyes ? 'put on' : 'taken off'} a comment: ${done.failure.reason}`);
        continue;
      }
      if (Option.isSome(maybeConfirm)) yield* maybeConfirm.value(key, messageAt);
      // A reaction doesn't change its pull request's `updatedAt`, so it is not read again for this.
      for (const [pull, entry] of this.read) this.read.set(pull, { ...entry, pull: updated(entry.pull, subject, { eyes }) });
    }
    return { changed: changes.length - failed.length, failed };
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const ref = yield* this.refOf(event);
    const me = (yield* this.api.get(`${ORIGIN}/user`, Schema.Struct({ login: Schema.String }))).body.login;
    const post = (kind: 'line' | 'conversation') => (c: typeof Made.Type): ThreadPost => {
      const maybeUser = Option.fromNullOr(c.user);
      return {
        ...THREAD_POST_DEFAULTS,
        post: `${kind}:${c.id}`,
        author: Option.match(maybeUser, { onNone: () => 'a deleted account', onSome: (u) => u.login }),
        text: Option.getOrElse(Option.fromNullishOr(c.body), () => ''),
        url: c.html_url,
        mine: Option.exists(maybeUser, (u) => same(u.login, me)),
      };
    };
    if (Option.isNone(ref.thread)) return (yield* this.every(`${ORIGIN}/repos/${ref.repository}/issues/${ref.pull}/comments?per_page=${PER_PAGE}`, Made)).map(post('conversation'));
    const threadId = ref.thread.value;
    const lines = yield* this.every(`${ORIGIN}/repos/${ref.repository}/pulls/${ref.pull}/comments?per_page=${PER_PAGE}`, Line);
    return lines
      .filter((c) => String(c.id) === threadId || Option.exists(Option.fromNullishOr(c.in_reply_to_id), (replyId) => String(replyId) === threadId))
      .map(post('line'));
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
    if (Option.isNone(ref.thread)) return yield* keptOpen.settle(signal);
    return yield* settleReviewThread({ graph: this.graph, repository: ref.repository, pull: ref.pull, comment: ref.thread.value });
  }

  /** The discussion itself, but where its review thread is resolved or gone: in the pull request's own conversation a post links the comment it is on. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    const ref = yield* this.refOf(signal);
    if (Option.isNone(ref.thread)) return Option.some({ ref: signal.ref, opening: Option.some(signal.url) });
    return Option.flatMap(
      yield* reviewThread({ graph: this.graph, repository: ref.repository, pull: ref.pull, comment: ref.thread.value }),
      ({ isResolved }) => (isResolved ? Option.none() : Option.some({ ref: signal.ref, opening: Option.none() })),
    );
  }

  private *resolveImages(event: Pick<SourceEvent, 'key' | 'ref'>) {
    const ref = yield* this.refOf(event);
    return repositoryImages(this.api, ref.repository);
  }

  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const ref = yield* this.refOf(event);
    const url = Option.match(ref.thread, {
      onNone: () => `${ORIGIN}/repos/${ref.repository}/issues/${ref.pull}/comments`,
      onSome: (thread) => `${ORIGIN}/repos/${ref.repository}/pulls/${ref.pull}/comments/${thread}/replies`,
    });
    const { body } = yield* this.api.send({ method: 'POST', url, body: { body: text } }, Made);
    return {
      ...THREAD_POST_DEFAULTS,
      post: `${Option.isNone(ref.thread) ? 'conversation' : 'line'}:${body.id}`,
      author: Option.match(Option.fromNullOr(body.user), { onNone: () => 'this account', onSome: (u) => u.login }),
      text,
      url: body.html_url,
      mine: true,
    };
  }

  /** Pull requests read in full, with every comment and review since each was first watched. One GitHub no longer has is left out. */
  private *details(wanted: ReadonlyArray<Omit<Read, 'pull'> & { readonly id: string }>, spent: Spent): Effect.fn.Return<ReadonlyArray<Read>, SourceFailure> {
    const read: Read[] = [];
    for (let at = 0; at < wanted.length; at += q.DETAILS_A_QUERY) {
      const batch = wanted.slice(at, at + q.DETAILS_A_QUERY);
      const asked = yield* this.graph.ask(q.DETAILS, { ids: batch.map((w) => w.id) }, spent);
      const found = yield* this.graph.part(q.Details, asked.data['found']);
      const pulls = found.flatMap((p) => Option.toArray(Option.fromNullOr(p)));
      for (const { id, ...w } of batch) {
        const maybePull = EffectArray.findFirst(pulls, (p) => p.id === id);
        if (Option.isSome(maybePull)) read.push({ ...w, pull: yield* this.whole(maybePull.value, w.since, spent) });
      }
    }
    return read;
  }

  /** A pull request with every comment and review since a time, and every review thread: its first read holds some of each. */
  private *whole(pull: q.PullRequest, since: string, spent: Spent): Effect.fn.Return<q.PullRequest, SourceFailure> {
    const before = (page: q.PullRequest['comments']['pageInfo'], oldest: Option.Option<string>): Option.Option<string> =>
      page.hasPreviousPage && Option.match(oldest, { onNone: () => true, onSome: (time) => Date.parse(time) >= Date.parse(since) })
        ? Option.fromNullOr(page.startCursor)
        : Option.none();
    const comments = [...pull.comments.nodes];
    for (let maybeFrom = before(pull.comments.pageInfo, Option.map(EffectArray.head(comments), (c) => c.createdAt)); Option.isSome(maybeFrom);) {
      const askedMore = yield* this.graph.ask(q.MORE_COMMENTS, { id: pull.id, before: maybeFrom.value }, spent);
      const maybeMore = Option.fromNullOr(yield* this.graph.part(q.MoreComments, Option.getOrNull(recordGet(askedMore.data, 'found'))));
      if (Option.isNone(maybeMore)) break;
      comments.unshift(...maybeMore.value.comments.nodes);
      maybeFrom = before(maybeMore.value.comments.pageInfo, Option.map(EffectArray.head(comments), (c) => c.createdAt));
    }
    const reviews = [...pull.reviews.nodes];
    for (let maybeFrom = before(pull.reviews.pageInfo, Option.flatMap(EffectArray.head(reviews), (r) => Option.fromNullOr(r.submittedAt))); Option.isSome(maybeFrom);) {
      const askedMore = yield* this.graph.ask(q.MORE_REVIEWS, { id: pull.id, before: maybeFrom.value }, spent);
      const maybeMore = Option.fromNullOr(yield* this.graph.part(q.MoreReviews, Option.getOrNull(recordGet(askedMore.data, 'found'))));
      if (Option.isNone(maybeMore)) break;
      reviews.unshift(...maybeMore.value.reviews.nodes);
      maybeFrom = before(maybeMore.value.reviews.pageInfo, Option.flatMap(EffectArray.head(reviews), (r) => Option.fromNullOr(r.submittedAt)));
    }
    const whole: q.Review[] = [];
    for (const review of reviews) {
      const lines = [...review.comments.nodes];
      for (let maybeAfter = review.comments.pageInfo.hasNextPage ? Option.fromNullOr(review.comments.pageInfo.endCursor) : Option.none<string>(); Option.isSome(maybeAfter);) {
        const askedMore = yield* this.graph.ask(q.MORE_REVIEW_COMMENTS, { id: review.id, after: maybeAfter.value }, spent);
        const maybeMore = Option.fromNullOr(yield* this.graph.part(q.MoreReviewComments, Option.getOrNull(recordGet(askedMore.data, 'found'))));
        if (Option.isNone(maybeMore)) break;
        lines.push(...maybeMore.value.comments.nodes);
        maybeAfter = maybeMore.value.comments.pageInfo.hasNextPage ? Option.fromNullOr(maybeMore.value.comments.pageInfo.endCursor) : Option.none();
      }
      whole.push({ ...review, comments: { ...review.comments, nodes: lines } });
    }
    const { nodes, pageInfo } = pull.reviewThreads;
    const maybeThreadsAfter = pageInfo.hasNextPage ? Option.fromNullOr(pageInfo.endCursor) : Option.none<string>();
    const more = Option.isNone(maybeThreadsAfter) ? []
      : yield* reviewThreadsAfter({ graph: this.graph, repository: pull.repository.nameWithOwner, pull: pull.number, after: maybeThreadsAfter.value, spent });
    return {
      ...pull, comments: { ...pull.comments, nodes: comments }, reviews: { ...pull.reviews, nodes: whole },
      reviewThreads: { ...pull.reviewThreads, nodes: [...nodes, ...more] },
    };
  }

  private takePlans(plans: typeof q.Plans.Type): void {
    for (const rawPlan of plans) {
      const maybePlan = Option.fromNullOr(rawPlan);
      if (Option.isNone(maybePlan)) continue;
      const maybeId = Option.fromUndefinedOr(maybePlan.value.id);
      if (Option.isNone(maybeId)) continue;
      for (const [id, entry] of this.read) this.read.set(id, { ...entry, pull: updated(entry.pull, maybeId.value, maybePlan.value) });
    }
  }

  /** GitHub's clock, never this machine's: the times compared with it are GitHub's. */
  private *clock(maybeDate: Option.Option<string>): Effect.fn.Return<string, SourceFailure> {
    const maybeParsed = Option.map(maybeDate, (date) => Date.parse(date)).pipe(Option.filter((ms) => !Number.isNaN(ms)));
    if (Option.isNone(maybeParsed)) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'its answer carries no date', plain: UNKNOWN_SHAPE }));
    return new Date(maybeParsed.value).toISOString();
  }

  /** Every item of a REST listing, following GitHub's own link to each next page. */
  private *every<A>(first: string, item: Schema.Codec<A, unknown>): Effect.fn.Return<ReadonlyArray<A>, SourceFailure> {
    const all: A[] = [];
    for (let maybeUrl: Option.Option<string> = Option.some(first); Option.isSome(maybeUrl);) {
      const page: Answer<ReadonlyArray<A>> = yield* this.api.get(maybeUrl.value, Schema.Array(item));
      all.push(...page.body);
      maybeUrl = parseNextPage(Option.fromUndefinedOr(page.headers['link']));
    }
    return all;
  }

  private place(p: { readonly repository: string; readonly name: string; readonly link: string; readonly missing: Option.Option<string>; readonly entry: (author: string) => NamedPlace['entries'][number] }): NamedPlace {
    return { id: p.repository.toLowerCase(), kind: 'github-pull-requests', name: p.name, link: p.link, missing: Option.getOrNull(p.missing), entries: this.set.pairs.filter((x) => same(x.repository, p.repository)).map((x) => p.entry(x.author)) };
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<DecodedRef> {
    const ref = yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
    return { repository: ref.repository, pull: ref.pull, thread: Option.fromNullOr(ref.thread) };
  }
}
