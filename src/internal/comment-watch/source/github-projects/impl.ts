/**
 * A GitHub project's issues and pull requests, as one source. An issue's comments are one discussion, and so are a pull
 * request's own comments and reviews; each review thread, a line comment and its replies, is another. GitHub can't close an
 * issue's comments, so settling them leaves them as they are, and settling a review thread resolves it.
 */
import { Effect, Option, Schema } from 'effect';
import type { ImageProvider } from '../../images';
import type { HttpApi, Answer } from '../http-api';
import { GitHubGraphQL, nothingSpent, ORIGIN as origin, RATE_LIMIT, SERVICE as service } from '../github-graphql';
import { reviewThreadsAfter, settleReviewThread, threadStartedBy, type ReviewThread } from '../github-review-threads';
import { repositoryImages } from '../github-pull-requests/images';
import { nextPage } from '../github-pull-requests/impl';
import type { HistoryWindow, ICommentSource, Listing, NoticePlace, ReminderEvent, SettleSignal, Settled, SourceEvent, SourceFailure, ThreadPost } from '../interface';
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
const comment = (p: Post, viewer: string, kind: Comment['kind']): Comment => ({
  id: p.node_id, post: kind === 'review' ? `review:${p.node_id}` : `${kind === 'comment' ? 'conversation' : 'line'}:${p.id}`,
  kind, created: p.submitted_at ?? p.created_at ?? '', url: p.html_url, text: p.body ?? '',
  author: p.user?.login ?? 'deleted user', mine: p.user?.node_id === viewer, bot: p.user?.type === 'Bot',
  thread: kind === 'line comment' ? String(p.in_reply_to_id ?? p.id) : '', audience: 'repository',
  ...(p.path ? { location: p.path + (p.line ? ` line ${p.line}` : '') } : {}),
});

/** Posts and review threads one query asks about: 100 of each one's 🎉 cost it one point. */
const NODES_A_QUERY = 100;
/** 🎉 settles a discussion on GitHub, whose reactions have no ✅. */
const STATES = `query States($ids: [ID!]!) { ${RATE_LIMIT} states: nodes(ids: $ids) {
  ... on Reactable { id reactions(content: HOORAY, last: 100) { nodes { id createdAt user { login } } } }
  ... on PullRequestReviewThread { id isResolved }
} }`;
const States = Schema.Array(Schema.NullOr(Schema.Struct({
  id: Schema.String, isResolved: Schema.optionalKey(Schema.Boolean),
  reactions: Schema.optionalKey(Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String, createdAt: Schema.String, user: Schema.NullOr(Schema.Struct({ login: Schema.String })) })) })),
})));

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

  *newSince(cursor: Option.Option<string>, _unanswered?: unknown, history?: HistoryWindow): Effect.fn.Return<Listing, SourceFailure> {
    return yield* this.comments.listing(cursor, history);
  }

  acceptsReminder(event: ReminderEvent) {
    return this.comments.acceptsReminder(event);
  }

  *authorize(event: Pick<SourceEvent, 'ref' | 'target'>): Effect.fn.Return<void, SourceFailure> {
    yield* this.comments.authorize(event);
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
      if (post.thread === '') return Option.some({ ref: signal.ref, opening: signal.url });
      return Option.flatMap(threadStartedBy({ threads: ticket.reviewThreads, comment: post.thread }), ({ isResolved }) => (isResolved ? Option.none() : Option.some({ ref: signal.ref, opening: null })));
    });
  }

  *showReceived() { return { changed: 0, failed: [] }; }
  *removeNotices() { return { removed: 0, failed: [] }; }

  *images(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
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
    const now = new Map<string, NonNullable<(typeof States)['Type'][number]>>();
    for (let at = 0; at < ids.length; at += NODES_A_QUERY) {
      const { data } = yield* this.graph.ask(STATES, { ids: ids.slice(at, at + NODES_A_QUERY) }, nothingSpent());
      for (const node of yield* this.graph.part(States, data['states'])) if (node !== null) now.set(node.id, node);
    }
    const checksOn = (post: Comment): ReadonlyArray<Check> => (now.get(post.id)?.reactions?.nodes ?? [])
      .map((r) => ({ person: r.user?.login.toLowerCase() ?? r.id, created: r.createdAt }));
    return new Map(discussions.map((d) => [d.id, {
      closed: Option.match(threadOf(d), { onNone: () => true, onSome: (thread) => now.get(thread)?.isResolved !== false }),
      resolved: Option.match(threadOf(d), { onNone: () => false, onSome: (thread) => now.get(thread)?.isResolved === true }),
      checks: Option.some({ emoji: '🎉', original: checksOn(d.original), done: Option.match(d.maybeDone, { onNone: () => [], onSome: checksOn }) }),
    }]));
  }

  *members(): Effect.fn.Return<Membership, SourceFailure> {
    const [, owner, login, , number] = this.link.pathname.split('/');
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
    let after: string | null = null;
    let identity = '';
    for (;;) {
      const response: Answer<typeof Result.Type> = yield* this.api.send({
        method: 'POST', url: origin + '/graphql', body: { query, variables: { login, number: Number(number), after } },
      }, Result);
      if (response.body.errors?.length) return yield* Effect.fail(incomplete(service));
      const { viewer, owner: { projectV2: project } } = response.body.data;
      const current = JSON.stringify([viewer.id, project.id]);
      if (identity && identity !== current) return yield* Effect.fail(denied(service));
      identity = current;
      for (const item of project.items.nodes) {
        const c = item.content;
        if (!c || item.isArchived || c.__typename === 'DraftIssue') continue;
        const member = { id: c.id, item: item.id, scope: JSON.stringify([c.repository.id, c.repository.nameWithOwner, c.repository.visibility, c.number]),
          created: c.createdAt, changed: c.updatedAt, joined: item.createdAt };
        this.content.set(member, c);
        members.push(member);
      }
      const { hasNextPage, endCursor } = project.items.pageInfo;
      if (!hasNextPage) return { members, viewer: viewer.id, project: project.id, name: project.title };
      if (!endCursor || seen.has(endCursor)) return yield* Effect.fail(incomplete(service));
      seen.add(endCursor);
      after = endCursor;
    }
  }

  private *all({ repository, path }: { repository: typeof Repository.Type; path: string }): Effect.fn.Return<Post[], SourceFailure> {
    const posts: Post[] = [];
    const seen = new Set<string>();
    // GitHub can switch from owner/name to the repository's numeric ID in pagination links.
    const named = '/repos/' + repository.nameWithOwner + path;
    const numeric = repository.fullDatabaseId === null ? null : '/repositories/' + repository.fullDatabaseId + path;
    for (let url: string | null = origin + named + '?per_page=100'; url;) {
      const pageUrl = URL.parse(url);
      if (!pageUrl || pageUrl.origin !== origin || seen.has(url) ||
        (pageUrl.pathname !== named && pageUrl.pathname !== numeric)) return yield* Effect.fail(incomplete(service));
      seen.add(url);
      const page: Answer<ReadonlyArray<Post>> = yield* this.api.get(url, Schema.Array(Post));
      posts.push(...page.body);
      url = nextPage(page.headers['link']);
    }
    return posts;
  }

  *ticket(member: Member, membership: Membership): Effect.fn.Return<GitHubTicket, SourceFailure> {
    const c = this.content.get(member);
    if (!c) return yield* Effect.fail(denied(service));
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
      const submitted = new Set(reviews.filter((r) => r.submitted_at).map((r) => r.id));
      comments.push(...reviews.filter((r) => submitted.has(r.id)).map((p) => comment(p, membership.viewer, 'review')),
        ...lines.filter((p) => p.pull_request_review_id !== undefined && submitted.has(p.pull_request_review_id))
          .map((p) => comment(p, membership.viewer, 'line comment')));
      if (lines.length > 0) reviewThreads = yield* reviewThreadsAfter({ graph: this.graph, repository: repo, pull: c.number, after: null, spent: nothingSpent() });
    }
    return {
      title: `${repo}#${c.number} ${body.title}`, description: body.body ?? '', comments,
      repository: repo, number: c.number, viewer: membership.viewer, reviewThreads,
    };
  }
}
