import { Effect, Schema } from 'effect';
import type { HttpApi } from '../http-api';
import type { SourceFailure, ThreadPost } from '../interface';
import { denied, incomplete, PageInfo, type Comment, type Member, type Membership, type Project, type Ticket } from './interface';

const service = 'Linear';
const Identity = { viewer: Schema.Struct({ id: Schema.String }), organization: Schema.Struct({ id: Schema.String, urlKey: Schema.String }) };
const identity = 'viewer { id } organization { id urlKey }';
const issueFields = 'id createdAt team { id visibility } sharedAccess { isShared sharedWithCount viewerHasOnlySharedAccess }';
const Issue = Schema.Struct({
  id: Schema.String, createdAt: Schema.String, team: Schema.Struct({ id: Schema.String, visibility: Schema.String }),
  sharedAccess: Schema.Struct({ isShared: Schema.Boolean, sharedWithCount: Schema.Finite, viewerHasOnlySharedAccess: Schema.Boolean }),
});
const scope = (issue: typeof Issue.Type) => JSON.stringify([issue.team, issue.sharedAccess]);
const Members = Schema.Struct({
  ...Identity, project: Schema.Struct({ id: Schema.String, name: Schema.String, slugId: Schema.String,
    issues: Schema.Struct({ pageInfo: PageInfo, nodes: Schema.Array(Schema.Struct({
      ...Issue.fields, comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ createdAt: Schema.String })) }),
    })) }),
  }),
});
const User = Schema.NullOr(Schema.Struct({ id: Schema.String, displayName: Schema.String }));
const postedFields = 'id url body createdAt user { id displayName } parent { id } issueId documentContentId';
const Posted = Schema.Struct({
  id: Schema.String, url: Schema.String, body: Schema.String, createdAt: Schema.String, user: User,
  parent: Schema.NullOr(Schema.Struct({ id: Schema.String })), issueId: Schema.NullOr(Schema.String), documentContentId: Schema.NullOr(Schema.String),
});
const Thread = Schema.Struct({
  ...Posted.fields, externalThread: Schema.NullOr(Schema.Struct({ isConnected: Schema.Boolean })),
  syncedWith: Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.String }))),
  resolvedAt: Schema.NullOr(Schema.String), botActor: Schema.NullOr(Schema.Unknown),
});
const Details = Schema.Struct({
  ...Identity, issue: Schema.Struct({
    ...Issue.fields, identifier: Schema.String, title: Schema.String, description: Schema.NullOr(Schema.String),
    project: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    comments: Schema.Struct({ pageInfo: PageInfo, nodes: Schema.Array(Thread) }),
  }),
});
const Moves = Schema.Struct({ issue: Schema.Struct({ history: Schema.Struct({
  pageInfo: PageInfo, nodes: Schema.Array(Schema.Struct({ createdAt: Schema.String, toProjectId: Schema.NullOr(Schema.String) })),
}) }) });
const Made = Schema.Struct({ commentCreate: Schema.Struct({ success: Schema.Boolean, comment: Posted }) });
const comment = (c: typeof Posted.Type, viewer: string): Comment => ({
  id: c.id, post: c.id, author: c.user?.displayName ?? 'Linear', mine: c.user?.id === viewer,
  url: c.url, kind: 'comment', text: c.body, created: c.createdAt, thread: c.parent?.id ?? c.id, audience: 'issue',
});

export class LinearProject implements Project {
  readonly namespace = 'linear';
  constructor(private readonly link: URL, private readonly api: HttpApi) {}

  private *request<A>(query: string, variables: object, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SourceFailure> {
    const { body } = yield* this.api.send({ method: 'POST', url: 'https://api.linear.app/graphql', body: { query, variables }, retry: false },
      Schema.Struct({ errors: Schema.optionalKey(Schema.Array(Schema.Unknown)), data: Schema.Unknown }));
    if (body.errors?.length) return yield* Effect.fail(incomplete(service));
    return yield* Effect.mapError(Schema.decodeUnknownEffect(schema)(body.data), () => incomplete(service));
  }

  *members(): Effect.fn.Return<Membership, SourceFailure> {
    const [, workspace, , id] = this.link.pathname.split('/');
    const members: Member[] = [];
    const seen = new Set<string>();
    let after: string | null = null;
    let account = '';
    for (;;) {
      const page: typeof Members.Type = yield* this.request(`query WatchProject($id:String!, $after:String) {
        ${identity} project(id:$id) { id name slugId issues(first:50,after:$after) {
          pageInfo { hasNextPage endCursor } nodes { ${issueFields} comments(first:1) { nodes { createdAt } } }
        } }
      }`, { id, after }, Members);
      const { organization, viewer, project } = page;
      const current = JSON.stringify([organization.id, viewer.id, project.id]);
      if (organization.urlKey.toLowerCase() !== workspace || project.slugId.toLowerCase() !== id || (account && account !== current)) return yield* Effect.fail(denied(service));
      account = current;
      for (const issue of project.issues.nodes) {
        members.push({ id: issue.id, item: issue.id, scope: scope(issue), created: issue.createdAt, changed: issue.comments.nodes[0]?.createdAt ?? issue.createdAt });
      }
      const { hasNextPage, endCursor } = project.issues.pageInfo;
      if (!hasNextPage) return { members, project: project.id, viewer: viewer.id, name: project.name };
      if (!endCursor || seen.has(endCursor)) return yield* Effect.fail(incomplete(service));
      seen.add(endCursor);
      after = endCursor;
    }
  }

  private *latestMove(id: string, project: string): Effect.fn.Return<number | undefined, SourceFailure> {
    const seen = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const page: typeof Moves.Type = yield* this.request(`query ProjectMoves($id:String!, $after:String) {
        issue(id:$id) { history(first:100,after:$after) { pageInfo { hasNextPage endCursor } nodes { createdAt toProjectId } } }
      }`, { id, after }, Moves);
      const { nodes, pageInfo } = page.issue.history;
      const move = nodes.find((entry) => entry.toProjectId === project);
      if (move) return Date.parse(move.createdAt);
      if (!pageInfo.hasNextPage) return undefined;
      if (!pageInfo.endCursor || seen.has(pageInfo.endCursor)) return yield* Effect.fail(incomplete(service));
      seen.add(pageInfo.endCursor);
      after = pageInfo.endCursor;
    }
  }

  *ticket(member: Member, membership: Membership): Effect.fn.Return<Ticket, SourceFailure> {
    const rows: Array<typeof Thread.Type> = [];
    const seen = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const page: typeof Details.Type = yield* this.request(`query WatchIssue($id:String!, $after:String) {
        ${identity} issue(id:$id) { ${issueFields} identifier title description project { id }
          comments(first:100,after:$after) { pageInfo { hasNextPage endCursor }
            nodes { ${postedFields} resolvedAt botActor { __typename } externalThread { isConnected } syncedWith { id } }
          }
        }
      }`, { id: member.id, after }, Details);
      const { issue, viewer } = page;
      if (issue.id !== member.id || viewer.id !== membership.viewer || issue.project?.id !== membership.project || scope(issue) !== member.scope) return yield* Effect.fail(denied(service));
      rows.push(...issue.comments.nodes);
      const { hasNextPage, endCursor } = issue.comments.pageInfo;
      if (!hasNextPage) {
        // An external sync can forward a reply beyond the Linear issue. Never fall back to an unthreaded comment.
        const roots = new Map(rows.filter((c) => !c.parent && !c.resolvedAt && !c.externalThread && !c.syncedWith?.length).map((c) => [c.id, c]));
        const comments = rows.flatMap((row): Comment[] => {
          const root = roots.get(row.parent?.id ?? row.id);
          if (!root || row.externalThread || row.syncedWith?.length || row.documentContentId !== root.documentContentId ||
            (row.issueId !== member.id && !(row.issueId === null && row.documentContentId))) return [];
          return [{ ...comment(row, viewer.id), bot: !!row.botActor }];
        });
        const joinedAt = yield* this.latestMove(member.id, membership.project);
        return { ...(joinedAt === undefined ? {} : { joinedAt }), title: `${issue.identifier} ${issue.title}`, description: issue.description ?? '', comments,
          post: (original, text) => this.reply({ issue: issue.id, viewer: viewer.id, original, text, document: roots.get(original.thread)!.documentContentId }) };
      }
      if (!endCursor || seen.has(endCursor)) return yield* Effect.fail(incomplete(service));
      seen.add(endCursor);
      after = endCursor;
    }
  }

  private *reply(input: { issue: string; viewer: string; original: Comment; text: string; document: string | null }): Effect.fn.Return<ThreadPost, SourceFailure> {
    const parent = input.document ? { documentContentId: input.document } : { issueId: input.issue };
    const { commentCreate } = yield* this.request(`mutation WatchReply($input:CommentCreateInput!) {
      commentCreate(input:$input) { success comment { ${postedFields} } }
    }`, { input: { ...parent, parentId: input.original.thread, body: input.text } }, Made);
    const made = commentCreate.comment;
    if (!commentCreate.success || made.parent?.id !== input.original.thread || made.user?.id !== input.viewer ||
      (input.document ? made.documentContentId !== input.document : made.issueId !== input.issue)) return yield* Effect.fail(incomplete(service));
    return comment(made, input.viewer);
  }
}
