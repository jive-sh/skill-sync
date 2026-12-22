/**
 * A Linear project's issues, as one source. Each top-level comment with its replies is one discussion, as Linear resolves
 * them: settling one resolves its comment thread. A resolved thread takes no requests.
 */
import { Effect, Option, Schema } from 'effect';
import { markdownImage, unavailableImages, type ImageProvider } from '../../images';
import { missingWhereForbidden } from '../forbidden';
import type { HttpApi } from '../http-api';
import { Refused, type HistoryWindow, type ICommentSource, type Listing, type NoticePlace, type ReminderEvent, type SettleSignal, type Settled, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import type { TicketSettings } from '../ticket-watch';
import { denied, incomplete, PageInfo, TicketComments, type Check, type Comment, type Discussion, type DiscussionState, type ITicketPlatform, type Member, type Membership, type Ticket } from '../tickets';
import { untitled } from '../untitled';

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

/** ✅, by the name Linear gives it. */
const SETTLES = 'white_check_mark';
/** Comments one query asks about. */
const COMMENTS_A_QUERY = 100;
const States = Schema.Struct({ comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({
  id: Schema.String, resolvedAt: Schema.NullOr(Schema.String),
  reactions: Schema.Array(Schema.Struct({ id: Schema.String, emoji: Schema.String, createdAt: Schema.String, user: Schema.NullOr(Schema.Struct({ id: Schema.String })) })),
})) }) });
const Resolved = Schema.Struct({ commentResolve: Schema.Struct({ success: Schema.Boolean }) });
const GraphQL = Schema.Struct({
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ extensions: Schema.optionalKey(Schema.Struct({ type: Schema.optionalKey(Schema.String) })) }))),
  data: Schema.optionalKey(Schema.Unknown),
});

/** An issue as read: what a reply to one of its comments, or an image in one, is bound to. */
interface LinearTicket extends Ticket {
  readonly issue: string;
  readonly viewer: string;
  readonly shared: boolean;
  /** Each comment that starts a thread, by its id. */
  readonly roots: ReadonlyMap<string, typeof Thread.Type>;
}

export class LinearSource implements ICommentSource, ITicketPlatform<LinearTicket> {
  readonly service = service;
  readonly namespace = 'linear';
  readonly id: string;
  readonly settings: ICommentSource['settings'];
  readonly replyFormat = 'markdown';
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  private readonly link: URL;
  private readonly api: HttpApi;
  private readonly assets: HttpApi | undefined;
  private readonly comments: TicketComments<LinearTicket>;

  constructor(input: { readonly watch: TicketSettings; readonly tag: string; readonly api: HttpApi; readonly assets?: HttpApi }) {
    const { watch, tag, api, assets } = input;
    this.link = new URL(watch.link);
    this.api = api;
    this.assets = assets;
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

  /** Resolves the comment thread. Read again first: one resolved or gone already is left as it is. */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const maybeFound = yield* this.comments.discussionNow(signal);
    if (Option.isNone(maybeFound)) return { settled: 'the comment thread is gone already' };
    const { ticket, post } = maybeFound.value;
    if (ticket.roots.get(post.thread)?.resolvedAt !== null) return { settled: 'the comment thread was resolved already' };
    const source = this;
    const maybeMissing = yield* missingWhereForbidden(function* () {
      const { commentResolve } = yield* source.request('mutation ResolveThread($id:String!) { commentResolve(id:$id) { success } }', { id: post.thread }, Resolved);
      if (!commentResolve.success) return yield* Effect.fail(incomplete(service));
    }, {
      permission: "the write scope on this watch's Linear access token",
      grant: 'authorize its Linear OAuth application again with the write scope and save the new token in ~/.jive/comment-watch-linear-token on the machine this watch runs on',
    });
    return Option.isSome(maybeMissing) ? { missing: maybeMissing.value } : { settled: 'resolved the comment thread' };
  }

  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    return Option.flatMap(yield* this.comments.discussionNow(signal), ({ ticket, post }) =>
      (ticket.roots.get(post.thread)?.resolvedAt === null ? Option.some({ ref: signal.ref, opening: null }) : Option.none()));
  }

  *showReceived() { return { changed: 0, failed: [] }; }
  *removeNotices() { return { removed: 0, failed: [] }; }

  *states(discussions: ReadonlyArray<Discussion<LinearTicket>>): Effect.fn.Return<ReadonlyMap<string, DiscussionState>, SourceFailure> {
    const ids = [...new Set(discussions.flatMap(({ original, maybeDone }) => [original.thread, original.id, ...Option.toArray(maybeDone).map((done) => done.id)]))];
    const now = new Map<string, (typeof States)['Type']['comments']['nodes'][number]>();
    for (let at = 0; at < ids.length; at += COMMENTS_A_QUERY) {
      const { comments } = yield* this.request(`query WatchThreads($ids:[ID!]!) {
        comments(first:${COMMENTS_A_QUERY},filter:{id:{in:$ids}}) { nodes { id resolvedAt reactions { id emoji createdAt user { id } } } }
      }`, { ids: ids.slice(at, at + COMMENTS_A_QUERY) }, States);
      for (const node of comments.nodes) now.set(node.id, node);
    }
    const checksOn = (post: Comment): ReadonlyArray<Check> => (now.get(post.id)?.reactions ?? [])
      .filter((r) => r.emoji === SETTLES).map((r) => ({ person: r.user?.id ?? r.id, created: r.createdAt }));
    return new Map(discussions.map(({ id, original, maybeDone }) => [id, {
      closed: now.get(original.thread)?.resolvedAt !== null,
      resolved: typeof now.get(original.thread)?.resolvedAt === 'string',
      checks: Option.some({ emoji: '✅', original: checksOn(original), done: Option.match(maybeDone, { onNone: () => [], onSome: checksOn }) }),
    }]));
  }

  private *request<A>(query: string, variables: object, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SourceFailure> {
    const { body } = yield* this.api.send({ method: 'POST', url: 'https://api.linear.app/graphql', body: { query, variables }, retry: false }, GraphQL);
    if (body.errors?.some((e) => e.extensions?.type === 'forbidden')) {
      return yield* Effect.fail(new Refused({ service, status: 403, reason: 'Linear answered with an error of type forbidden', plain: "the signed-in account isn't allowed to" }));
    }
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

  *ticket(member: Member, membership: Membership): Effect.fn.Return<LinearTicket, SourceFailure> {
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
        const roots = new Map(rows.filter((c) => !c.parent && !c.externalThread && !c.syncedWith?.length).map((c) => [c.id, c]));
        const comments = rows.flatMap((row): Comment[] => {
          const root = roots.get(row.parent?.id ?? row.id);
          if (!root || row.externalThread || row.syncedWith?.length || row.documentContentId !== root.documentContentId ||
            (row.issueId !== member.id && !(row.issueId === null && row.documentContentId))) return [];
          return [{ ...comment(row, viewer.id), bot: !!row.botActor }];
        });
        const joinedAt = yield* this.latestMove(member.id, membership.project);
        return { ...(joinedAt === undefined ? {} : { joinedAt }), title: `${issue.identifier} ${issue.title}`, description: issue.description ?? '', comments,
          takesRequests: (c) => roots.get(c.thread)?.resolvedAt === null,
          issue: issue.id, viewer: viewer.id, shared: issue.sharedAccess.isShared, roots };
      }
      if (!endCursor || seen.has(endCursor)) return yield* Effect.fail(incomplete(service));
      seen.add(endCursor);
      after = endCursor;
    }
  }

  *images(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ticket: { shared, roots }, post } = yield* this.comments.current(event);
    const project = this;
    const assets = this.assets;
    if (!assets || shared || post.location || roots.get(post.thread)?.documentContentId) return yield* Effect.fail(unavailableImages('Linear images need an unshared issue and private Linear storage.'));
    return {
      *upload(image, receipt) {
        if (receipt.previous) {
          if (!receipt.previous.startsWith('pending:')) return receipt.previous;
          const remote = receipt.previous.slice('pending:'.length);
          const found = yield* Effect.result(Effect.gen(() => assets.verifyFile(remote, image.bytes)));
          if (found._tag === 'Success') return remote;
          if (found.failure._tag !== 'Refused' || found.failure.status !== 404) return yield* Effect.fail(found.failure);
        }
        const { fileUpload } = yield* project.request(
          'mutation ReplyImage($type:String!,$name:String!,$size:Int!){fileUpload(contentType:$type,filename:$name,size:$size){success uploadFile{uploadUrl assetUrl headers{key value}}}}',
          { type: image.mime, name: image.name, size: image.bytes.length },
          Schema.Struct({ fileUpload: Schema.Struct({ success: Schema.Boolean, uploadFile: Schema.Struct({
            assetUrl: Schema.String, uploadUrl: Schema.String, headers: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
          }) }) }));
        const { assetUrl, uploadUrl, headers } = fileUpload.uploadFile;
        const url = URL.parse(uploadUrl);
        if (!fileUpload.success || !/^https:\/\/uploads\.linear\.app\/[\w./%-]+$/.test(assetUrl) ||
          !url || url.protocol !== 'https:' || url.username || url.password || url.port ||
          !(url.hostname === 'storage.googleapis.com' || url.hostname.endsWith('.storage.googleapis.com') || url.hostname === 'uploads.linear.app') ||
          headers.some(h => !/^(?:content-type|x-goog-[\w-]+)$/i.test(h.key) || /acl/i.test(h.key) && h.value !== 'private')) {
          return yield* Effect.fail(unavailableImages('Linear returned an unsafe image upload destination.'));
        }
        yield* receipt.save('pending:' + assetUrl);
        yield* project.api.sendFile({ method: 'PUT', url: uploadUrl, bytes: image.bytes, mime: image.mime,
          headers: Object.fromEntries(headers.map(h => [h.key, h.value])) });
        return assetUrl;
      },
      reference: markdownImage,
      *verify(image) { yield* assets.verifyFile(image.remote, image.bytes); },
    };
  }

  *reply(event: Pick<SourceEvent, 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { ticket: { issue, viewer, roots }, post } = yield* this.comments.current(event);
    const document = roots.get(post.thread)!.documentContentId;
    const parent = document ? { documentContentId: document } : { issueId: issue };
    const { commentCreate } = yield* this.request(`mutation WatchReply($input:CommentCreateInput!) {
      commentCreate(input:$input) { success comment { ${postedFields} } }
    }`, { input: { ...parent, parentId: post.thread, body: text } }, Made);
    const made = commentCreate.comment;
    if (!commentCreate.success || made.parent?.id !== post.thread || made.user?.id !== viewer ||
      (document ? made.documentContentId !== document : made.issueId !== issue)) return yield* Effect.fail(incomplete(service));
    return comment(made, viewer);
  }
}
