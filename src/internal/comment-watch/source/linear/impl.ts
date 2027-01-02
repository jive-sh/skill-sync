/**
 * A Linear project's issues, as one source. Each top-level comment with its replies is one discussion, as Linear resolves
 * them: settling one resolves its comment thread. A resolved thread takes no requests.
 */
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { markdownImage, unavailableImages, type ImageProvider } from '../../images';
import { missingWhereForbidden } from '../forbidden';
import type { HttpApi } from '../http-api';
import { defaultAwaitsListing, NO_NEW_SINCE_OPTIONS, noClearReceived, Refused, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listing, type NewSinceOptions, type NoticePlace, type ReminderEvent, type SettleSignal, type Settled, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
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
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const isUnresolved = (root: Option.Option<typeof Thread.Type>): boolean =>
  Option.exists(root, (thread) => Option.isNone(Option.fromNullOr(thread.resolvedAt)));
const hasSyncedTargets = (thread: typeof Thread.Type): boolean =>
  Option.exists(Option.fromNullOr(thread.syncedWith), (synced) => synced.length > 0);
const comment = (c: typeof Posted.Type, viewer: string): Comment => {
  const maybeUser = Option.fromNullOr(c.user);
  return {
    ...THREAD_POST_DEFAULTS,
    id: c.id,
    post: c.id,
    author: Option.match(maybeUser, { onNone: () => 'Linear', onSome: (user) => user.displayName }),
    mine: Option.exists(maybeUser, (user) => user.id === viewer),
    url: c.url,
    kind: 'comment',
    text: c.body,
    created: c.createdAt,
    thread: Option.match(Option.fromNullOr(c.parent), { onNone: () => c.id, onSome: (parent) => parent.id }),
    audience: 'issue',
  };
};

/** ✅, by the name Linear gives it. */
const SETTLES = 'white_check_mark';
/** Comments one query asks about. */
const COMMENTS_A_QUERY = 100;
const States = Schema.Struct({ comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({
  id: Schema.String, resolvedAt: Schema.NullOr(Schema.String),
  reactions: Schema.Array(Schema.Struct({ id: Schema.String, emoji: Schema.String, createdAt: Schema.String, user: Schema.NullOr(Schema.Struct({ id: Schema.String })) })),
})) }) });
const Resolved = Schema.Struct({ commentResolve: Schema.Struct({ success: Schema.Boolean }) });
const GraphQLError = Schema.Struct({ extensions: Schema.optionalKey(Schema.Struct({ type: Schema.optionalKey(Schema.String) })) });
const EMPTY_ERRORS: ReadonlyArray<typeof GraphQLError.Type> = [];
const GraphQL = Schema.Struct({
  errors: Schema.optionalKey(Schema.Array(GraphQLError)),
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
  readonly awaitsListing = defaultAwaitsListing;
  readonly clearReceived = noClearReceived;
  readonly removeDeletedImage = SOURCE_DEFAULTS.removeDeletedImage;
  readonly prepareReply = SOURCE_DEFAULTS.prepareReply;
  readonly authorize = Option.some((event: Pick<SourceEvent, 'ref' | 'target'>) => this.comments.authorize(event));
  readonly images = Option.some((event: Pick<SourceEvent, 'ref'>) => this.resolveImages(event));
  private readonly link: URL;
  private readonly api: HttpApi;
  private readonly maybeAssets: Option.Option<HttpApi>;
  private readonly comments: TicketComments<LinearTicket>;

  constructor(input: { readonly watch: TicketSettings; readonly tag: string; readonly api: HttpApi; readonly assets?: HttpApi }) {
    const { watch, tag, api, assets } = input;
    this.link = new URL(watch.link);
    this.api = api;
    this.maybeAssets = Option.fromUndefinedOr(assets);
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

  /** Resolves the comment thread. Read again first: one resolved or gone already is left as it is. */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const maybeFound = yield* this.comments.discussionNow(signal);
    if (Option.isNone(maybeFound)) return { settled: 'the comment thread is gone already' };
    const { ticket, post } = maybeFound.value;
    if (!isUnresolved(mapGet(ticket.roots, post.thread))) return { settled: 'the comment thread was resolved already' };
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
      (isUnresolved(mapGet(ticket.roots, post.thread)) ? Option.some({ ref: signal.ref, opening: Option.none() }) : Option.none()));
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
    const checksOn = (post: Comment): ReadonlyArray<Check> =>
      Option.match(mapGet(now, post.id), {
        onNone: () => [],
        onSome: (node) => node.reactions
          .filter((r) => r.emoji === SETTLES)
          .map((r) => ({
            person: Option.match(Option.fromNullOr(r.user), { onNone: () => r.id, onSome: (user) => user.id }),
            created: r.createdAt,
          })),
      });
    return new Map(discussions.map(({ id, original, maybeDone }) => {
      const maybeThread = mapGet(now, original.thread);
      const unresolved = Option.exists(maybeThread, (node) => Option.isNone(Option.fromNullOr(node.resolvedAt)));
      const resolved = Option.exists(maybeThread, (node) => Option.isSome(Option.fromNullOr(node.resolvedAt)));
      return [id, {
        closed: !unresolved,
        resolved,
        checks: Option.some({ emoji: '✅', original: checksOn(original), done: Option.match(maybeDone, { onNone: () => [], onSome: checksOn }) }),
      }];
    }));
  }

  private *request<A>(query: string, variables: object, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SourceFailure> {
    const { body } = yield* this.api.send({ method: 'POST', url: 'https://api.linear.app/graphql', body: { query, variables }, retry: false }, GraphQL);
    const errors = Option.getOrElse(Option.fromUndefinedOr(body.errors), () => EMPTY_ERRORS);
    if (errors.some((e) => Option.exists(Option.fromUndefinedOr(e.extensions), (ext) => Option.contains(Option.fromUndefinedOr(ext.type), 'forbidden')))) {
      return yield* Effect.fail(new Refused({ service, status: Option.some(403), reason: 'Linear answered with an error of type forbidden', plain: "the signed-in account isn't allowed to" }));
    }
    if (errors.length > 0) return yield* Effect.fail(incomplete(service));
    return yield* Effect.mapError(Schema.decodeUnknownEffect(schema)(body.data), () => incomplete(service));
  }

  *members(): Effect.fn.Return<Membership, SourceFailure> {
    const segments = this.link.pathname.split('/');
    const maybeWorkspace = EffectArray.get(segments, 1);
    const maybeId = EffectArray.get(segments, 3);
    if (Option.isNone(maybeWorkspace) || Option.isNone(maybeId)) return yield* Effect.fail(denied(service));
    const workspace = maybeWorkspace.value;
    const id = maybeId.value;
    const members: Member[] = [];
    const seen = new Set<string>();
    let maybeAfter = Option.none<string>();
    let account = '';
    for (;;) {
      const page: typeof Members.Type = yield* this.request(`query WatchProject($id:String!, $after:String) {
        ${identity} project(id:$id) { id name slugId issues(first:50,after:$after) {
          pageInfo { hasNextPage endCursor } nodes { ${issueFields} comments(first:1) { nodes { createdAt } } }
        } }
      }`, { id, after: Option.getOrNull(maybeAfter) }, Members);
      const { organization, viewer, project } = page;
      const current = JSON.stringify([organization.id, viewer.id, project.id]);
      if (organization.urlKey.toLowerCase() !== workspace || project.slugId.toLowerCase() !== id || (account && account !== current)) return yield* Effect.fail(denied(service));
      account = current;
      for (const issue of project.issues.nodes) {
        const changed = Option.match(EffectArray.head(issue.comments.nodes), {
          onNone: () => issue.createdAt,
          onSome: (first) => first.createdAt,
        });
        members.push({ id: issue.id, item: issue.id, scope: scope(issue), created: issue.createdAt, changed });
      }
      const { hasNextPage, endCursor } = project.issues.pageInfo;
      if (!hasNextPage) return { members, project: project.id, viewer: viewer.id, name: project.name };
      const maybeNext = Option.fromNullOr(endCursor).pipe(Option.filter((value) => value.length > 0));
      if (Option.isNone(maybeNext) || seen.has(maybeNext.value)) return yield* Effect.fail(incomplete(service));
      seen.add(maybeNext.value);
      maybeAfter = maybeNext;
    }
  }

  private *latestMove(id: string, project: string): Effect.fn.Return<Option.Option<number>, SourceFailure> {
    const seen = new Set<string>();
    let maybeAfter = Option.none<string>();
    for (;;) {
      const page: typeof Moves.Type = yield* this.request(`query ProjectMoves($id:String!, $after:String) {
        issue(id:$id) { history(first:100,after:$after) { pageInfo { hasNextPage endCursor } nodes { createdAt toProjectId } } }
      }`, { id, after: Option.getOrNull(maybeAfter) }, Moves);
      const { nodes, pageInfo } = page.issue.history;
      const maybeMove = EffectArray.findFirst(nodes, (entry) => Option.contains(Option.fromNullOr(entry.toProjectId), project));
      if (Option.isSome(maybeMove)) return Option.some(Date.parse(maybeMove.value.createdAt));
      if (!pageInfo.hasNextPage) return Option.none();
      const maybeNext = Option.fromNullOr(pageInfo.endCursor).pipe(Option.filter((value) => value.length > 0));
      if (Option.isNone(maybeNext) || seen.has(maybeNext.value)) return yield* Effect.fail(incomplete(service));
      seen.add(maybeNext.value);
      maybeAfter = maybeNext;
    }
  }

  *ticket(member: Member, membership: Membership): Effect.fn.Return<LinearTicket, SourceFailure> {
    const rows: Array<typeof Thread.Type> = [];
    const seen = new Set<string>();
    let maybeAfter = Option.none<string>();
    for (;;) {
      const page: typeof Details.Type = yield* this.request(`query WatchIssue($id:String!, $after:String) {
        ${identity} issue(id:$id) { ${issueFields} identifier title description project { id }
          comments(first:100,after:$after) { pageInfo { hasNextPage endCursor }
            nodes { ${postedFields} resolvedAt botActor { __typename } externalThread { isConnected } syncedWith { id } }
          }
        }
      }`, { id: member.id, after: Option.getOrNull(maybeAfter) }, Details);
      const { issue, viewer } = page;
      if (issue.id !== member.id || viewer.id !== membership.viewer || !Option.exists(Option.fromNullOr(issue.project), (project) => project.id === membership.project) || scope(issue) !== member.scope) return yield* Effect.fail(denied(service));
      rows.push(...issue.comments.nodes);
      const { hasNextPage, endCursor } = issue.comments.pageInfo;
      if (!hasNextPage) {
        // An external sync can forward a reply beyond the Linear issue. Never fall back to an unthreaded comment.
        const roots = new Map(rows
          .filter((c) => Option.isNone(Option.fromNullOr(c.parent)) && Option.isNone(Option.fromNullOr(c.externalThread)) && !hasSyncedTargets(c))
          .map((c) => [c.id, c] as const));
        const comments = rows.flatMap((row): Comment[] => {
          const rootId = Option.match(Option.fromNullOr(row.parent), { onNone: () => row.id, onSome: (parent) => parent.id });
          const maybeRoot = mapGet(roots, rootId);
          if (Option.isNone(maybeRoot)) return [];
          const root = maybeRoot.value;
          const maybeDoc = Option.fromNullOr(row.documentContentId);
          const maybeRootDoc = Option.fromNullOr(root.documentContentId);
          const sameDoc = Option.match(maybeDoc, {
            onNone: () => Option.isNone(maybeRootDoc),
            onSome: (docId) => Option.contains(maybeRootDoc, docId),
          });
          const maybeIssueId = Option.fromNullOr(row.issueId);
          if (Option.isSome(Option.fromNullOr(row.externalThread)) || hasSyncedTargets(row) || !sameDoc ||
            (!Option.contains(maybeIssueId, member.id) && !(Option.isNone(maybeIssueId) && Option.exists(maybeDoc, (docId) => docId.length > 0)))) return [];
          return [{ ...comment(row, viewer.id), bot: Option.exists(Option.fromNullishOr(row.botActor), Boolean) }];
        });
        const maybeJoinedAt = yield* this.latestMove(member.id, membership.project);
        return {
          ...Option.match(maybeJoinedAt, { onNone: () => ({}), onSome: (joinedAt) => ({ joinedAt }) }),
          title: `${issue.identifier} ${issue.title}`,
          description: Option.getOrElse(Option.fromNullOr(issue.description), () => ''),
          comments,
          takesRequests: (c) => isUnresolved(mapGet(roots, c.thread)),
          issue: issue.id,
          viewer: viewer.id,
          shared: issue.sharedAccess.isShared,
          roots,
        };
      }
      const maybeNext = Option.fromNullOr(endCursor).pipe(Option.filter((value) => value.length > 0));
      if (Option.isNone(maybeNext) || seen.has(maybeNext.value)) return yield* Effect.fail(incomplete(service));
      seen.add(maybeNext.value);
      maybeAfter = maybeNext;
    }
  }

  private *resolveImages(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ticket: { shared, roots }, post } = yield* this.comments.current(event);
    const project = this;
    const maybeAssets = this.maybeAssets;
    if (Option.isNone(maybeAssets) || shared || post.location ||
      Option.exists(mapGet(roots, post.thread), (root) => Option.exists(Option.fromNullOr(root.documentContentId), (docId) => docId.length > 0))) {
      return yield* Effect.fail(unavailableImages('Linear images need an unshared issue and private Linear storage.'));
    }
    const assets = maybeAssets.value;
    return {
      *upload(image, receipt) {
        const maybePrevious = Option.filter(receipt.previous, (value) => value.length > 0);
        if (Option.isSome(maybePrevious)) {
          if (!maybePrevious.value.startsWith('pending:')) return maybePrevious.value;
          const remote = maybePrevious.value.slice('pending:'.length);
          const found = yield* Effect.result(Effect.gen(() => assets.verifyFile(remote, image.bytes)));
          if (found._tag === 'Success') return remote;
          if (found.failure._tag !== 'Refused' || !Option.contains(found.failure.status, 404)) return yield* Effect.fail(found.failure);
        }
        const { fileUpload } = yield* project.request(
          'mutation ReplyImage($type:String!,$name:String!,$size:Int!){fileUpload(contentType:$type,filename:$name,size:$size){success uploadFile{uploadUrl assetUrl headers{key value}}}}',
          { type: image.mime, name: image.name, size: image.bytes.length },
          Schema.Struct({ fileUpload: Schema.Struct({ success: Schema.Boolean, uploadFile: Schema.Struct({
            assetUrl: Schema.String, uploadUrl: Schema.String, headers: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
          }) }) }));
        const { assetUrl, uploadUrl, headers } = fileUpload.uploadFile;
        const maybeUrl = Option.fromNullOr(URL.parse(uploadUrl));
        const validDestination = Option.exists(maybeUrl, (url) =>
          url.protocol === 'https:' && !url.username && !url.password && !url.port &&
          (url.hostname === 'storage.googleapis.com' || url.hostname.endsWith('.storage.googleapis.com') || url.hostname === 'uploads.linear.app'),
        );
        if (!fileUpload.success || !/^https:\/\/uploads\.linear\.app\/[\w./%-]+$/.test(assetUrl) ||
          !validDestination ||
          headers.some((h) => !/^(?:content-type|x-goog-[\w-]+)$/i.test(h.key) || (/acl/i.test(h.key) && h.value !== 'private'))) {
          return yield* Effect.fail(unavailableImages('Linear returned an unsafe image upload destination.'));
        }
        yield* receipt.save('pending:' + assetUrl);
        yield* project.api.sendFile({ method: 'PUT', url: uploadUrl, bytes: image.bytes, mime: image.mime,
          headers: Object.fromEntries(headers.map((h) => [h.key, h.value])) });
        return assetUrl;
      },
      reference: Option.some(markdownImage),
      *verify(image) { yield* assets.verifyFile(image.remote, image.bytes); },
    };
  }

  *reply(event: Pick<SourceEvent, 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { ticket: { issue, viewer, roots }, post } = yield* this.comments.current(event);
    const maybeRoot = mapGet(roots, post.thread);
    if (Option.isNone(maybeRoot)) return yield* Effect.fail(denied(service));
    const maybeDocument = Option.fromNullOr(maybeRoot.value.documentContentId).pipe(Option.filter((docId) => docId.length > 0));
    const parent = Option.match(maybeDocument, {
      onNone: () => ({ issueId: issue }),
      onSome: (documentContentId) => ({ documentContentId }),
    });
    const { commentCreate } = yield* this.request(`mutation WatchReply($input:CommentCreateInput!) {
      commentCreate(input:$input) { success comment { ${postedFields} } }
    }`, { input: { ...parent, parentId: post.thread, body: text } }, Made);
    const made = commentCreate.comment;
    const matchesParent = Option.match(maybeDocument, {
      onNone: () => Option.contains(Option.fromNullOr(made.issueId), issue),
      onSome: (documentContentId) => Option.contains(Option.fromNullOr(made.documentContentId), documentContentId),
    });
    if (!commentCreate.success ||
      !Option.exists(Option.fromNullOr(made.parent), (p) => p.id === post.thread) ||
      !Option.exists(Option.fromNullOr(made.user), (u) => u.id === viewer) ||
      !matchesParent) return yield* Effect.fail(incomplete(service));
    return comment(made, viewer);
  }
}
