import { Effect, Schema } from 'effect';
import type { HttpApi, Answer } from '../http-api';
import { repositoryImages } from '../github-pull-requests/images';
import { nextPage } from '../github-pull-requests/impl';
import type { SourceFailure, ThreadPost } from '../interface';
import { denied, incomplete, PageInfo, type Comment, type Member, type Membership, type Project, type Ticket } from './interface';

const origin = 'https://api.github.com';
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
const service = 'GitHub';
const comment = (p: Post, viewer: string, kind: Comment['kind']): Comment => ({
  id: p.node_id, post: kind === 'review' ? `review:${p.node_id}` : `${kind === 'comment' ? 'conversation' : 'line'}:${p.id}`,
  kind, created: p.submitted_at ?? p.created_at ?? '', url: p.html_url, text: p.body ?? '',
  author: p.user?.login ?? 'deleted user', mine: p.user?.node_id === viewer, bot: p.user?.type === 'Bot',
  thread: kind === 'line comment' ? String(p.in_reply_to_id ?? p.id) : '', audience: 'repository',
  ...(p.path ? { location: p.path + (p.line ? ` line ${p.line}` : '') } : {}),
});

/** GraphQL supplies membership. REST supplies each ticket's conversation, including submitted reviews and inline replies. */
export class GitHubProject implements Project {
  readonly namespace = 'github';
  private readonly content = new WeakMap<Member, typeof Content.Type>();
  constructor(private readonly link: URL, private readonly api: HttpApi) {}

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

  *ticket(member: Member, membership: Membership): Effect.fn.Return<Ticket, SourceFailure> {
    const c = this.content.get(member);
    if (!c) return yield* Effect.fail(denied(service));
    const repo = c.repository.nameWithOwner;
    const base = `${origin}/repos/${repo}`;
    const issue = `/issues/${c.number}`;
    const pull = `/pulls/${c.number}`;
    const { body } = yield* this.api.get(base + issue, Issue);
    if (body.node_id !== member.id) return yield* Effect.fail(denied(service));
    const comments = (yield* this.all({ repository: c.repository, path: issue + '/comments' })).map((p) => comment(p, membership.viewer, 'comment'));
    if (c.__typename === 'PullRequest') {
      const reviews = yield* this.all({ repository: c.repository, path: pull + '/reviews' });
      const lines = yield* this.all({ repository: c.repository, path: pull + '/comments' });
      const submitted = new Set(reviews.filter((r) => r.submitted_at).map((r) => r.id));
      comments.push(...reviews.filter((r) => submitted.has(r.id)).map((p) => comment(p, membership.viewer, 'review')),
        ...lines.filter((p) => p.pull_request_review_id !== undefined && submitted.has(p.pull_request_review_id))
          .map((p) => comment(p, membership.viewer, 'line comment')));
    }
    const api = this.api;
    return {
      title: `${repo}#${c.number} ${body.title}`, description: body.body ?? '', comments,
      *images() { return repositoryImages(api, repo); },
      *post(original, text): Effect.fn.Return<ThreadPost, SourceFailure> {
        const url = base + (original.thread ? `${pull}/comments/${original.thread}/replies` : issue + '/comments');
        const made = yield* api.send({ method: 'POST', url, body: { body: text }, retry: false }, Post);
        const result = comment(made.body, membership.viewer, original.thread ? 'line comment' : 'comment');
        if (!result.mine || result.thread !== original.thread) return yield* Effect.fail(incomplete(service));
        return result;
      },
    };
  }
}
