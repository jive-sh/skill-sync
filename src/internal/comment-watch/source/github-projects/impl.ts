/**
 * A GitHub project's issues and pull requests, as one source. An issue's comments are one discussion, and so are a pull
 * request's own comments and reviews; each review thread, a line comment and its replies, is another. GitHub can't close an
 * issue's comments, so settling them leaves them as they are, and settling a review thread resolves it.
 */
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import type { ImageProvider } from '../../images';
import type { HttpApi, Answer } from '../http-api';
import { GitHubGraphQL, nothingSpent, ORIGIN as origin, RATE_LIMIT, SERVICE as service } from '../github-graphql';
import { reviewThreadsAfter, settleReviewThread, threadStartedBy, type ReviewThread } from '../github-review-threads';
import { repositoryImages } from '../github-pull-requests/images';
import { nextPage } from '../github-pull-requests/impl';
import { defaultAwaitsListing, NO_NEW_SINCE_OPTIONS, noClearReceived, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listing, type NewSinceOptions, type NoticePlace, type ReminderEvent, type SettleSignal, type Settled, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import { keptOpen } from '../kept-open';
import type { TicketSettings } from '../ticket-watch';
import { denied, incomplete, PageInfo, TicketComments, type Check, type Comment, type Discussion, type DiscussionState, type ITicketPlatform, type Member, type Membership, type Ticket } from '../tickets';
import { untitled } from '../untitled';

const fields = 'id number createdAt updatedAt repository { id fullDatabaseId nameWithOwner visibility }';
const Repository = Schema.Struct({
  id: Schema.String, nameWithOwner: Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)), visibility: Schema.String,
  fullDatabaseId: Schema.NullOr(Schema.Union([Schema.Finite, Schema.String.check(Schema.isPattern(/^\d+$/))])),
});
const Content = Schema.Struct({
  __typename: Schema.Literals(['Issue', 'PullRequest']), id: Schema.NonEmptyString,
  number: Schema.Finite, createdAt: Schema.String, updatedAt: Schema.String,
  repository: Repository,
});
const Result = Schema.Struct({
  errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  data: Schema.Struct({
    viewer: Schema.Struct({ login: Schema.String, id: Schema.String }),
    owner: Schema.Struct({ projectV2: Schema.Struct({
      id: Schema.String, title: Schema.String,
      items: Schema.Struct({ pageInfo: PageInfo, nodes: Schema.Array(Schema.Struct({
        id: Schema.String, createdAt: Schema.String, isArchived: Schema.Boolean,
        content: Schema.NullOr(Schema.Union([Content, Schema.Struct({ __typename: Schema.Literal('DraftIssue') })])),
      })) }),
    }) }),
  }),
});
const Issue = Schema.Struct({ node_id: Schema.String, title: Schema.String, body: Schema.NullOr(Schema.String) });
const Post = Schema.Struct({
  id: Schema.Finite, node_id: Schema.String, html_url: Schema.String, body: Schema.NullOr(Schema.String),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String, node_id: Schema.String, type: Schema.String })),
  created_at: Schema.optionalKey(Schema.String), submitted_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pull_request_review_id: Schema.optionalKey(Schema.Finite), in_reply_to_id: Schema.optionalKey(Schema.Finite), path: Schema.optionalKey(Schema.String), line: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
});
type Post = typeof Post.Type;
const noneString = Option.getOrNull(Option.none<string>());
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const weakMapGet = <K extends object, V>(map: WeakMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const propOf = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<unknown> => Option.fromUndefinedOr(record[key]);
const headerOf = (headers: Answer<unknown>['headers'], name: string): Option.Option<string> => Option.fromUndefinedOr(headers[name]);

const comment = (p: Post, viewer: string, kind: Comment['kind']): Comment => {
  const maybeUser = Option.fromNullOr(p.user);
  const created = Option.orElse(
    Option.fromNullishOr(p.submitted_at),
    () => Option.fromUndefinedOr(p.created_at),
  ).pipe(Option.getOrElse(() => ''));
  const maybeLocation = Option.filter(Option.fromUndefinedOr(p.path), (filePath) => filePath.length > 0).pipe(
    Option.map((filePath) => {
      const lineSuffix = Option.filter(Option.fromNullishOr(p.line), (line) => line !== 0).pipe(
        Option.map((line) => ` line ${line}`),
        Option.getOrElse(() => ''),
      );
      return filePath + lineSuffix;
    }),
  );
  return {
    ...THREAD_POST_DEFAULTS,
    id: p.node_id,
    post: kind === 'review' ? `review:${p.node_id}` : `${kind === 'comment' ? 'conversation' : 'line'}:${p.id}`,
    kind,
    created,
    url: p.html_url,
    text: Option.getOrElse(Option.fromNullOr(p.body), () => ''),
    author: Option.match(maybeUser, { onNone: () => 'deleted user', onSome: (user) => user.login }),
    mine: Option.exists(maybeUser, (user) => user.node_id === viewer),
    bot: Option.exists(maybeUser, (user) => user.type === 'Bot'),
    thread: kind === 'line comment' ? String(Option.getOrElse(Option.fromUndefinedOr(p.in_reply_to_id), () => p.id)) : '',
    audience: 'repository',
    ...Option.match(maybeLocation, { onNone: () => ({}), onSome: (location) => ({ location }) }),
  };
};

/** Posts and review threads one query asks about: 100 of each one's 🎉 cost it one point. */
const NODES_A_QUERY = 100;
/** 🎉 settles a discussion on GitHub, whose reactions have no ✅. */
const STATES = `query States($ids: [ID!]!) { ${RATE_LIMIT} states: nodes(ids: $ids) {
  ... on Reactable { id reactions(content: HOORAY, last: 100) { nodes { id createdAt user { login } } } }
  ... on PullRequestReviewThread { id isResolved }
} }`;
const StateReaction = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
});
const StateNode = Schema.Struct({
  id: Schema.String,
  isResolved: Schema.optionalKey(Schema.Boolean),
  reactions: Schema.optionalKey(Schema.Struct({ nodes: Schema.Array(StateReaction) })),
});
type StateNode = typeof StateNode.Type;
const States = Schema.Array(Schema.NullOr(StateNode));
const EMPTY_REACTIONS: ReadonlyArray<typeof StateReaction.Type> = [];

/** An issue or pull request as read: what a reply to one of its comments is bound to. */
interface GitHubTicket extends Ticket {
  readonly repository: string;
  readonly number: number;
  readonly viewer: string;
  /** None for an issue, or for a pull request with no line comments. */
  readonly reviewThreads: ReadonlyArray<ReviewThread>;
}

/** GraphQL supplies membership and what is resolved. REST supplies each ticket's conversation, including submitted reviews and inline replies. */
export class GitHubProjectsSource implements ICommentSource, ITicketPlatform<GitHubTicket> {
  readonly service = service;
  readonly namespace = 'github';
  readonly id: string;
  readonly settings: ICommentSource['settings'];
  readonly replyFormat = 'markdown';
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  readonly awaitsListing = defaultAwaitsListing;
  readonly clearReceived = noClearReceived;
  readonly removeDeletedImage = SOURCE_DEFAULTS.removeDeletedImage;
  readonly prepareReply = SOURCE_DEFAULTS.prepareReply;
  readonly authorize = Option.some((event: Pick<SourceEvent, 'ref' | 'target'>) => this.comments.authorize(event));
  readonly images = Option.some((event: Pick<SourceEvent, 'ref'>) => this.resolveImages(event));
  private readonly link: URL;
  private readonly api: HttpApi;
  private readonly graph: GitHubGraphQL;
  private readonly comments: TicketComments<GitHubTicket>;
  private readonly content = new WeakMap<Member, typeof Content.Type>();

  constructor(input: { readonly watch: TicketSettings; readonly tag: string; readonly api: HttpApi }) {
    const { watch, tag, api } = input;
    this.link = new URL(watch.link);
    this.api = api;
    this.graph = new GitHubGraphQL(api);
    this.comments = new TicketComments({ watch, tag, platform: this });
    this.id = this.comments.id;
    this.settings = this.comments.settings;
  }

  *newSince(cursor: Option.Option<string>, options: NewSinceOptions = NO_NEW_SINCE_OPTIONS): Effect.fn.Return<Listing, SourceFailure> {
    return yield* this.comments.listing(cursor, options.history);
  }

  acceptsReminder(event: ReminderEvent) {
    return this.comments.acceptsReminder(event);
  }

  *thread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    return (yield* this.comments.current(event)).posts;
  }

  /** Resolves a review thread, and leaves a conversation GitHub can't close as it is. */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const maybeFound = yield* this.comments.discussionNow(signal);
    if (Option.isNone(maybeFound)) return { settled: 'the discussion is gone already' };
    const { ticket: { repository, number }, post } = maybeFound.value;
    if (post.thread === '') return yield* keptOpen.settle(signal);
    return yield* settleReviewThread({ graph: this.graph, repository, pull: number, comment: post.thread });
  }

  /** The discussion itself, but where its review thread is resolved or gone: outside one a post links the comment it is on. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    return Option.flatMap(yield* this.comments.discussionNow(signal), ({ ticket, post }) => {
      if (post.thread === '') return Option.some({ ref: signal.ref, opening: Option.some(signal.url) });
      return Option.flatMap(threadStartedBy({ threads: ticket.reviewThreads, comment: post.thread }), ({ isResolved }) => (isResolved ? Option.none() : Option.some({ ref: signal.ref, opening: Option.none() })));
    });
  }

  *showReceived() { return { changed: 0, failed: [] }; }
  *removeNotices() { return { removed: 0, failed: [] }; }

  private *resolveImages(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ticket } = yield* this.comments.current(event);
    return repositoryImages(this.api, ticket.repository);
  }

  *reply(event: Pick<SourceEvent, 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { ticket: { repository, number, viewer }, post } = yield* this.comments.current(event);
    const url = `${origin}/repos/${repository}` + (post.thread ? `/pulls/${number}/comments/${post.thread}/replies` : `/issues/${number}/comments`);
    const made = yield* this.api.send({ method: 'POST', url, body: { body: text }, retry: false }, Post);
    const result = comment(made.body, viewer, post.thread ? 'line comment' : 'comment');
    if (!result.mine || result.thread !== post.thread) return yield* Effect.fail(incomplete(service));
    return result;
  }

  *states(discussions: ReadonlyArray<Discussion<GitHubTicket>>): Effect.fn.Return<ReadonlyMap<string, DiscussionState>, SourceFailure> {
    const threadOf = ({ ticket, original }: Discussion<GitHubTicket>) => Option.map(threadStartedBy({ threads: ticket.reviewThreads, comment: original.thread }), ({ id }) => id);
    const ids = [...new Set(discussions.flatMap((d) => [d.original.id, ...Option.toArray(d.maybeDone).map((done) => done.id), ...Option.toArray(threadOf(d))]))];
    const now = new Map<string, StateNode>();
    for (let at = 0; at < ids.length; at += NODES_A_QUERY) {
      const { data } = yield* this.graph.ask(STATES, { ids: ids.slice(at, at + NODES_A_QUERY) }, nothingSpent());
      for (const maybeNode of yield* this.graph.part(States, Option.getOrUndefined(propOf(data, 'states')))) {
        const node = Option.fromNullOr(maybeNode);
        if (Option.isSome(node)) now.set(node.value.id, node.value);
      }
    }
    const checksOn = (post: Comment): ReadonlyArray<Check> =>
      mapGet(now, post.id).pipe(
        Option.flatMap((node) => Option.fromUndefinedOr(node.reactions)),
        Option.map((reactions) => reactions.nodes),
        Option.getOrElse(() => EMPTY_REACTIONS),
      ).map((r) => ({
        person: Option.match(Option.fromNullOr(r.user), {
          onNone: () => r.id,
          onSome: (user) => user.login.toLowerCase(),
        }),
        created: r.createdAt,
      }));
    const isThreadResolved = (thread: string): Option.Option<boolean> =>
      mapGet(now, thread).pipe(Option.flatMap((node) => Option.fromUndefinedOr(node.isResolved)));
    return new Map(discussions.map((d) => [d.id, {
      closed: Option.match(threadOf(d), {
        onNone: () => true,
        onSome: (thread) => !Option.contains(isThreadResolved(thread), false),
      }),
      resolved: Option.match(threadOf(d), {
        onNone: () => false,
        onSome: (thread) => Option.contains(isThreadResolved(thread), true),
      }),
      checks: Option.some({ emoji: '🎉', original: checksOn(d.original), done: Option.match(d.maybeDone, { onNone: () => [], onSome: checksOn }) }),
    }]));
  }

  *members(): Effect.fn.Return<Membership, SourceFailure> {
    const segments = this.link.pathname.split('/');
    const maybeProject = Option.all({
      owner: EffectArray.get(segments, 1),
      login: EffectArray.get(segments, 2),
      number: EffectArray.get(segments, 4),
    });
    if (Option.isNone(maybeProject)) return yield* Effect.fail(incomplete(service));
    const { owner, login, number } = maybeProject.value;
    const query = `query WatchProject($login:String!, $number:Int!, $after:String) {
      viewer { id login }
      owner: ${owner === 'orgs' ? 'organization' : 'user'}(login:$login) {
        projectV2(number:$number) { id title items(first:100,after:$after) {
          pageInfo { hasNextPage endCursor }
          nodes { id createdAt isArchived content { __typename ... on Issue { ${fields} } ... on PullRequest { ${fields} } } }
        } }
      }
    }`;
    const members: Member[] = [];
    const seen = new Set<string>();
    let maybeAfter = Option.none<string>();
    let identity = '';
    for (;;) {
      const response: Answer<typeof Result.Type> = yield* this.api.send({
        method: 'POST', url: origin + '/graphql', body: { query, variables: { login, number: Number(number), after: Option.getOrNull(maybeAfter) } },
      }, Result);
      if (Option.exists(Option.fromUndefinedOr(response.body.errors), (errors) => errors.length > 0)) return yield* Effect.fail(incomplete(service));
      const { viewer, owner: { projectV2: project } } = response.body.data;
      const current = JSON.stringify([viewer.id, project.id]);
      if (identity && identity !== current) return yield* Effect.fail(denied(service));
      identity = current;
      for (const item of project.items.nodes) {
        const maybeContent = Option.fromNullOr(item.content);
        if (Option.isNone(maybeContent) || item.isArchived || maybeContent.value.__typename === 'DraftIssue') continue;
        const c = maybeContent.value;
        const member = { id: c.id, item: item.id, scope: JSON.stringify([c.repository.id, c.repository.nameWithOwner, c.repository.visibility, c.number]),
          created: c.createdAt, changed: c.updatedAt, joined: item.createdAt };
        this.content.set(member, c);
        members.push(member);
      }
      const { hasNextPage, endCursor } = project.items.pageInfo;
      if (!hasNextPage) return { members, viewer: viewer.id, project: project.id, name: project.title };
      const maybeCursor = Option.filter(Option.fromNullOr(endCursor), (cursor) => cursor.length > 0 && !seen.has(cursor));
      if (Option.isNone(maybeCursor)) return yield* Effect.fail(incomplete(service));
      seen.add(maybeCursor.value);
      maybeAfter = maybeCursor;
    }
  }

  private *all({ repository, path }: { repository: typeof Repository.Type; path: string }): Effect.fn.Return<Post[], SourceFailure> {
    const posts: Post[] = [];
    const seen = new Set<string>();
    // GitHub can switch from owner/name to the repository's numeric ID in pagination links.
    const named = '/repos/' + repository.nameWithOwner + path;
    const maybeNumeric = Option.map(Option.fromNullOr(repository.fullDatabaseId), (id) => '/repositories/' + id + path);
    let maybeUrl = Option.some(origin + named + '?per_page=100');
    while (Option.isSome(maybeUrl)) {
      const url = maybeUrl.value;
      const maybePageUrl = Option.fromNullOr(URL.parse(url));
      if (
        Option.isNone(maybePageUrl) ||
        maybePageUrl.value.origin !== origin ||
        seen.has(url) ||
        (maybePageUrl.value.pathname !== named && !Option.contains(maybeNumeric, maybePageUrl.value.pathname))
      ) return yield* Effect.fail(incomplete(service));
      seen.add(url);
      const page: Answer<ReadonlyArray<Post>> = yield* this.api.get(url, Schema.Array(Post));
      posts.push(...page.body);
      maybeUrl = Option.fromNullOr(nextPage(Option.getOrUndefined(headerOf(page.headers, 'link'))));
    }
    return posts;
  }

  *ticket(member: Member, membership: Membership): Effect.fn.Return<GitHubTicket, SourceFailure> {
    const maybeContent = weakMapGet(this.content, member);
    if (Option.isNone(maybeContent)) return yield* Effect.fail(denied(service));
    const c = maybeContent.value;
    const repo = c.repository.nameWithOwner;
    const base = `${origin}/repos/${repo}`;
    const issue = `/issues/${c.number}`;
    const pull = `/pulls/${c.number}`;
    const { body } = yield* this.api.get(base + issue, Issue);
    if (body.node_id !== member.id) return yield* Effect.fail(denied(service));
    const comments = (yield* this.all({ repository: c.repository, path: issue + '/comments' })).map((p) => comment(p, membership.viewer, 'comment'));
    let reviewThreads: ReadonlyArray<ReviewThread> = [];
    if (c.__typename === 'PullRequest') {
      const reviews = yield* this.all({ repository: c.repository, path: pull + '/reviews' });
      const lines = yield* this.all({ repository: c.repository, path: pull + '/comments' });
      const submitted = new Set(
        reviews
          .filter((r) => Option.exists(Option.fromNullishOr(r.submitted_at), (submittedAt) => submittedAt.length > 0))
          .map((r) => r.id),
      );
      comments.push(
        ...reviews.filter((r) => submitted.has(r.id)).map((p) => comment(p, membership.viewer, 'review')),
        ...lines
          .filter((p) => Option.exists(Option.fromUndefinedOr(p.pull_request_review_id), (reviewId) => submitted.has(reviewId)))
          .map((p) => comment(p, membership.viewer, 'line comment')),
      );
      if (lines.length > 0) {
        reviewThreads = yield* reviewThreadsAfter({
          graph: this.graph,
          repository: repo,
          pull: c.number,
          after: noneString,
          spent: nothingSpent(),
        });
      }
    }
    return {
      title: `${repo}#${c.number} ${body.title}`,
      description: Option.getOrElse(Option.fromNullOr(body.body), () => ''),
      comments,
      repository: repo,
      number: c.number,
      viewer: membership.viewer,
      reviewThreads,
    };
  }
}
