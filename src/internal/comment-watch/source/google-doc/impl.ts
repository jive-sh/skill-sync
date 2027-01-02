/** A Google Doc's tabs as a source of comments: their comments, and the replies to them. */
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { created } from '../../notice';
import { keyOf } from '../../key';
import { EYES_REPLY, isAgents, isEyes, isOrder, isReceipt } from '../../protocol';
import { approvals, readConversation, VERDICT_KIND, type Reading, type Said } from '../../verdicts';
import { settleSignals } from '../../settlement';
import { Recent } from '../../recent';
import type { GoogleDocSettings } from './settings';
import type { WatchStoreError } from '../../store/interface';
import type { NamedEntry, NamedPlace } from '../../watching';
import { DriveImages, DRIVE } from './images';
import type { TrackedImage } from '../../store/images';
import { unavailableImages, type ImageProvider } from '../../images';
import { HttpApi } from '../http-api';
import { defaultAwaitsListing, feedbackFields, NO_NEW_SINCE_OPTIONS, noClearReceived, Refused, ServiceUnavailable, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listed, type Listing, type NewSinceOptions, type NoticePlace, type ReminderEvent, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type ThreadPost, type ThreadSnapshot } from '../interface';
import { missingWhereForbidden } from '../forbidden';
import { untitled } from '../untitled';
import type { ISignIn } from '../sign-in';
import { coveringTabs, Doc, postsOf, tabIds, tabPaths, threadTabs, topLevelTabOf, type CommentThread, type Post } from './doc';

const ORIGIN = 'https://docs.googleapis.com';
const SERVICE = 'Google Docs';
const EMPTY_COMMENTS: ReadonlyArray<CommentThread> = [];
const EMPTY_RECORD: Readonly<Record<string, string>> = {};
const noneString = Option.getOrNull(Option.none<string>());
const nonePulls = Option.getOrNull(Option.none<NonNullable<NamedEntry['pulls']>>());
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const isNonEmpty = (value: string): boolean => value.length > 0;
const postContent = (post: Post): string => Option.getOrElse(Option.fromUndefinedOr(post.content), () => '');
const postAuthorName = (post: Post): string =>
  Option.fromUndefinedOr(post.author).pipe(
    Option.flatMap((author) => Option.fromUndefinedOr(author.displayName)),
    Option.getOrElse(() => 'someone anonymous'),
  );
const isPostMine = (post: Post): boolean =>
  Option.exists(Option.fromUndefinedOr(post.author), (author) => Option.contains(Option.fromUndefinedOr(author.me), true));
const docComments = (doc: Doc): ReadonlyArray<CommentThread> =>
  Option.getOrElse(Option.fromUndefinedOr(doc.comments), () => EMPTY_COMMENTS);
const quotaHeaders = (maybeQuotaProject: Option.Option<string>): Readonly<Record<string, string>> =>
  Option.match(maybeQuotaProject, {
    onNone: () => EMPTY_RECORD,
    onSome: (quotaProject) => ({ 'x-goog-user-project': quotaProject }),
  });

export const googleDocsApi = (input: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn; readonly quotaProject?: string }) =>
  new HttpApi({ service: SERVICE, origin: ORIGIN, scheme: 'Bearer', headers: quotaHeaders(Option.fromUndefinedOr(input.quotaProject)), ...input });

export function* readDoc(api: HttpApi, document: string): Effect.fn.Return<Doc, SourceFailure> {
  const query = new URLSearchParams({ includeTabsContent: 'true', commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED', suggestionsViewMode: 'SUGGESTIONS_INLINE' });
  // Ask for anchors and posts only. Include deeper children intact if Docs adds more levels.
  const tab = 'tabProperties(tabId,title),documentTab(commentAnchors)';
  const post = 'postId,createTime,content,deleted,author(displayName,me,anonymous)';
  query.set('fields', `title,commentsViewMode,tabs(${tab},childTabs(${tab},childTabs(${tab},childTabs))),` +
    `comments(commentId,anchorId,status,plainTextQuote,headPost(${post}),replies(${post}))`);
  const { body } = yield* api.get(`${ORIGIN}/v1/documents/${encodeURIComponent(document)}?${query.toString()}`, Doc);
  // An answer without comments would read as every comment being gone.
  if (body.commentsViewMode !== 'COMMENTS_VIEW_MODE_INCLUDED') return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'the Doc came back without its comments', plain: 'the Doc came back without its comments' }));
  return body;
}

/** The longest post the Docs API takes: "May not exceed 2048 UTF-8 code units" (`Post.content`). */
const MAX_POST_BYTES = 2048;

/** How long after a post a read may still not show it. */
const READS_SHOW_A_POST_AFTER_MS = 60_000;

const Cursor = Schema.fromJsonString(Schema.Struct({
  /** The top-level tab each tab read was under, for a tab that is gone from the Doc a while. */
  covered: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The tab each thread was last on, for a thread whose text, and anchor with it, is deleted. */
  threads: Schema.Record(Schema.String, Schema.String),
}));

const Ref = Schema.fromJsonString(Schema.Struct({ commentId: Schema.String }));

const PostedReply = Schema.Struct({
  addCommentReply: Schema.optionalKey(Schema.Struct({ post: Schema.Struct({ postId: Schema.String }) })),
});

const Posted = Schema.Struct({
  commentUpdateState: Schema.optionalKey(Schema.String),
  replies: Schema.optionalKey(Schema.Array(PostedReply)),
});

interface LastRead {
  readonly focused: Option.Option<string>;
  readonly doc: Doc;
  readonly tabOf: ReadonlyMap<string, string>;
  readonly covering: ReadonlyMap<string, string>;
}

export class GoogleDocSource implements ICommentSource {
  readonly id: string;
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly replyFormat = 'plain';
  readonly maxPostBytes = Option.some(MAX_POST_BYTES);
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  readonly awaitsListing = defaultAwaitsListing;
  readonly authorize = SOURCE_DEFAULTS.authorize;
  readonly clearReceived = noClearReceived;
  readonly prepareReply = SOURCE_DEFAULTS.prepareReply;
  readonly images = Option.some((event: Pick<SourceEvent, 'ref'>) => this.resolveImages(event));
  readonly removeDeletedImage = Option.some((image: TrackedImage) => this.removeDeleted(image));
  private readonly place: NamedPlace;
  private readonly api: HttpApi;
  private readonly drive: DriveImages;
  /** The listed top-level tabs: each covers itself and every tab underneath it, as the Doc nests them when it is read. */
  private readonly tabs: ReadonlyArray<string>;
  /** What the last listing read: the Doc, each thread's tab, and the listed top-level tab each tab is under. */
  private last: Option.Option<LastRead> = Option.none();
  /** The threads a 👀 was posted in, for as long as a read may not show it: what this process did, and nothing more. */
  private readonly justShown = new Recent(READS_SHOW_A_POST_AFTER_MS);
  /** Unix milliseconds. */
  private readonly now: () => number;

  constructor(private readonly set: GoogleDocSettings & { readonly tag: string }, deps: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn; readonly now?: () => number }) {
    this.now = Option.getOrElse(Option.fromUndefinedOr(deps.now), () => () => Date.now());
    this.id = `google-doc:${set.document}`;
    this.tabs = set.tabs;
    this.place = {
      id: set.document,
      kind: 'google-doc',
      name: noneString,
      link: this.url(Option.none()),
      missing: noneString,
      entries: this.tabs.map((id) => ({ id, name: noneString, link: this.url(Option.some(id)), missing: noneString, pulls: nonePulls, coveredBy: noneString })),
    };
    this.settings = [this.place];
    this.api = googleDocsApi({ ...deps, ...set });
    this.drive = new DriveImages(new HttpApi({
      client: deps.client,
      signIn: deps.signIn,
      privateContent: true,
      service: 'Drive',
      origin: DRIVE,
      scheme: 'Bearer',
      headers: quotaHeaders(Option.filter(Option.fromUndefinedOr(set.quotaProject), isNonEmpty)),
    }), set.document);
  }

  /**
   * Every comment and reply for the agent that no agent has replied to yet, on every tab under a listed top-level tab, each
   * time: whether one is already queued is the store's to know, by its key. One there before the watch was is no different.
   */
  *newSince(cursor: Option.Option<string>, options: NewSinceOptions = NO_NEW_SINCE_OPTIONS): Effect.fn.Return<Listing, SourceFailure | WatchStoreError> {
    const doc = yield* this.read();
    const maybePickup = options.pickup;
    const was: typeof Cursor.Type = Option.isNone(cursor) ? { threads: {} } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const present = tabIds(doc);
    const missing = this.tabs.filter((t) => !present.includes(t));
    // A listed tab under another is refused: the settings name top-level tabs, and every tab underneath one is watched.
    const notTopLevel = new Map(this.tabs.flatMap((tab) =>
      Option.match(Option.filter(topLevelTabOf({ doc, tab }), (top) => top !== tab), {
        onNone: () => [],
        onSome: (top) => [[tab, top] as const],
      }),
    ));
    const paths = tabPaths(doc);
    const docTitle = Option.getOrElse(Option.fromUndefinedOr(doc.title), () => 'a Google Doc');
    const title = (tab: string) => [docTitle, Option.getOrElse(mapGet(paths, tab), () => 'a subtab')].join(' › ');
    // Worked out from the Doc on every read, so a tab made or moved under a listed tab is watched from the read that finds it.
    // A tab gone from the Doc keeps the top-level tab it had, and a listed tab covers itself, so a thread known to be on it still is.
    const coveredWas = Option.getOrElse(Option.fromUndefinedOr(was.covered), () => EMPTY_RECORD);
    const covering = new Map([
      ...Object.entries(coveredWas).filter(([tab, by]) => !present.includes(tab) && this.tabs.includes(by) && !notTopLevel.has(by)),
      ...missing.map((tab) => [tab, tab] as const),
      ...coveringTabs({ doc, listed: this.tabs }),
    ]);

    const tabOf = threadTabs({ doc, known: was.threads });
    const events: Listed[] = [];
    const settles: SettleSignal[] = [];
    const threads: ThreadSnapshot[] = [];
    for (const thread of docComments(doc)) {
      if (Option.exists(maybePickup, (active) => active.notice.conversation !== thread.commentId || thread.status === 'RESOLVED')) continue;
      const maybeTab = mapGet(tabOf, thread.commentId).pipe(Option.filter((tab) => covering.has(tab)));
      if (Option.isNone(maybeTab)) continue;
      const tab = maybeTab.value;
      const posts = postsOf(thread);
      const ref = JSON.stringify({ commentId: thread.commentId } satisfies (typeof Ref)['Type']);
      // A comment and its replies are one discussion. Google's APIs show programs no reactions on comments, so there are none to
      // count. Resolving it with the editor's ✓ settles it.
      const said = this.said(posts);
      const maybeOriginal = EffectArray.head(said);
      if (Option.isSome(maybeOriginal)) settles.push(...settleSignals({
        facts: { posts: said, tag: this.set.tag, original: maybeOriginal.value.post, checks: Option.none(), resolved: thread.status === 'RESOLVED' },
        source: this.id, discussion: thread.commentId, conversation: thread.commentId, ref, target: { kind: 'project' },
        url: this.url(Option.some(tab)), idOf: ({ post }) => post.postId,
      }));
      const readings = this.readingsOf(posts);
      const approved = new Map(approvals(readings).flatMap((r) => (r.kind === 'reply verdict' ? [[r.plan.post, this.eventKey({ thread, post: r.post.post })] as const] : [])));
      threads.push({
        discussion: thread.commentId, conversation: thread.commentId, ref, closed: thread.status === 'RESOLVED',
        posts: posts.map((post) => ({
          ...this.threadPost({ thread, post }),
          approvalKey: mapGet(approved, post),
        })),
      });
      for (const reading of readings) {
        // Google's APIs show no reactions on comments, so every verdict here is a reply.
        if (reading.kind === 'reaction verdict') continue;
        const { post, i } = reading.post;
        if (this.isReplied(posts, i)) continue;
        const maybePlan = reading.kind === 'reply verdict' ? Option.some(reading.plan.post) : Option.none<Post>();
        const id = `${thread.commentId}/${post.postId}`;
        const key = this.eventKey({ thread, post });
        // Tab coverage, resolution and earlier replies are visible only in the Docs comment listing.
        // Reuse the existing eyes reply before assembling context or routing a draft.
        if (Option.isSome(maybePickup) && Option.isNone(maybePlan)) {
          const activePickup = maybePickup.value;
          const matchesNotice = activePickup.notice.post === post.postId || (post === thread.headPost && activePickup.notice.post === thread.commentId);
          const hasEyesAfter = posts.slice(i + 1).some((p) => isPostMine(p) && isEyes(postContent(p)));
          const maybeClaimReply = Option.fromUndefinedOr(activePickup.claimReply);
          if (matchesNotice && (yield* activePickup.eligible(key, id)) && !hasEyesAfter &&
              !this.justShown.isRecent({ item: thread.commentId, now: this.now() }) &&
              (Option.isNone(maybeClaimReply) || (yield* maybeClaimReply.value(thread.commentId, this.now(), READS_SHOW_A_POST_AFTER_MS)))) {
            this.justShown.mark({ item: thread.commentId, now: this.now() });
            const messageAt = Option.match(Option.filter(Option.fromUndefinedOr(post.createTime), isNonEmpty), {
              onNone: () => Option.getOrElse(Option.fromUndefinedOr(activePickup.notice.createdAt), () => Number.NaN),
              onSome: created,
            });
            const confirmed = activePickup.requested(key, messageAt);
            const result = yield* Effect.result(Effect.gen(() => this.batch({ requests: [{ addCommentReply: { commentId: thread.commentId, post: { content: EYES_REPLY } } }] })));
            if (Result.isSuccess(result)) yield* confirmed();
            else if (result.failure._tag !== 'ServiceUnavailable') {
              this.justShown.forget(thread.commentId);
              const maybeReleaseReply = Option.fromUndefinedOr(activePickup.releaseReply);
              if (Option.isSome(maybeReleaseReply)) yield* maybeReleaseReply.value(thread.commentId);
            }
          }
        }
        const sourcePost = Option.getOrElse(maybePlan, () => post);
        events.push({ before: false, conversation: thread.commentId, reopens: false, event: {
          key, post: id, kind: reading.kind === 'reply verdict' ? VERDICT_KIND[reading.verdict] : 'comment', title: title(tab),
          where: Option.getOrNull(Option.fromUndefinedOr(thread.plainTextQuote)),
          text: postContent(sourcePost), ref, url: this.url(Option.some(tab)),
          target: { kind: 'project' }, opening: noneString, acknowledgementLine: noneString,
          conversation: posts.slice(0, i + 1).filter((p) => !isReceipt(postContent(p))).map((p) => ({
            author: isAgents(postContent(p)) ? 'agent' : postAuthorName(p),
            text: postContent(p),
          })),
          ...(reading.kind === 'comment' ? feedbackFields({ words: postContent(post), tag: this.set.tag, pendingPlan: Option.map(reading.pendingPlan, (pending) => postContent(pending.post)) }) : {}),
        } });
      }
    }
    this.last = Option.some({ doc, tabOf, covering, focused: Option.map(maybePickup, (active) => active.notice.conversation) });
    const onNoTab = docComments(doc).filter((c) => !tabOf.has(c.commentId)).length;
    const refusal = (tab: string): Option.Option<string> => {
      if (missing.includes(tab)) return Option.some('the Doc has no such subtab');
      return Option.map(mapGet(notTopLevel, tab), (top) =>
        `it is not a top-level tab: list the top-level tab it is under, ${Option.getOrElse(mapGet(paths, top), () => 'a tab')}, and every tab underneath that is watched`,
      );
    };
    return {
      events,
      settles,
      threads,
      cursor: JSON.stringify({
        covered: Object.fromEntries(covering),
        threads: Object.fromEntries([...tabOf].filter(([, tab]) => covering.has(tab))),
      } satisfies (typeof Cursor)['Type']),
      watched: [{
        ...this.place, name: Option.getOrNull(Option.fromUndefinedOr(doc.title)),
        // Each listed tab, then each tab underneath it.
        entries: this.tabs.flatMap((id) => [
          { id, name: Option.getOrNull(mapGet(paths, id)), link: this.url(Option.some(id)), missing: Option.getOrNull(refusal(id)), pulls: nonePulls, coveredBy: noneString },
          ...[...covering].filter(([tab, by]) => by === id && tab !== id && present.includes(tab)).map(([tab]) => ({
            id: tab, name: Option.getOrNull(mapGet(paths, tab)), link: this.url(Option.some(tab)), missing: noneString, pulls: nonePulls, coveredBy: id,
          })),
        ]),
      }],
      notes: [
        ...(onNoTab === 0 ? [] : [`${onNoTab} comment${onNoTab === 1 ? ' is' : 's are'} on no tab`]),
        ...(missing.length === 0 ? [] : [`the Doc has no tab ${missing.join(', ')}`]),
        ...(notTopLevel.size === 0 ? [] : [`not top-level, so not watched: ${[...notTopLevel.keys()].join(', ')}`]),
      ],
    };
  }

  /** Only an open discussion in the last successful read can need a reminder. Recheck the exact addressed post, since a
   * person can edit out the tag or move the discussion to a tab that isn't watched after the original delivery. */
  acceptsReminder(event: ReminderEvent): boolean {
    const ref = Schema.decodeUnknownOption(Ref)(event.ref);
    if (Option.isNone(this.last) || Option.isNone(ref) || event.target.kind !== 'project') return false;
    const { doc, tabOf, covering } = this.last.value;
    const { commentId } = ref.value;
    const maybeTab = mapGet(tabOf, commentId).pipe(Option.filter((tab) => tabIds(doc).includes(tab) && covering.has(tab)));
    if (Option.isNone(maybeTab)) return false;
    const maybeThread = EffectArray.findFirst(docComments(doc), (t) => t.commentId === commentId);
    if (Option.isNone(maybeThread) || maybeThread.value.status === 'RESOLVED' || event.key !== keyOf({ of: this.id, id: event.post })) return false;
    const posts = postsOf(maybeThread.value);
    return this.readingsOf(posts).some((reading) => {
      if (reading.kind === 'reaction verdict' || `${commentId}/${reading.post.post.postId}` !== event.post) return false;
      if (event.legacyComment && this.isReplied(posts, reading.post.i)) return false;
      return event.kind === (reading.kind === 'reply verdict' ? VERDICT_KIND[reading.verdict] : 'comment');
    });
  }

  /** Whether an agent of this account has replied after a post: anything it wrote in the thread after it, but a 👀 or a "...". */
  private isReplied(posts: ReadonlyArray<Post>, i: number): boolean {
    return posts.slice(i + 1).some((p) => isPostMine(p) && isAgents(postContent(p)) && !isReceipt(postContent(p)));
  }

  /**
   * Google's APIs have no reactions, so 👀 is a reply in the comment's thread, deleted once it is answered: an edit of it into
   * the answer would notify nobody.
   */
  *showReceived({ desired, requested, claimReply, releaseReply }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, WatchStoreError> {
    if (Option.isNone(this.last)) return { changed: 0, failed: [] };
    const { doc, tabOf, covering, focused } = this.last.value;
    const maybeClaimReply = Option.fromUndefinedOr(claimReply);
    const maybeReleaseReply = Option.fromUndefinedOr(releaseReply);
    const failed: string[] = [];
    let changed = 0;
    const tried = (what: string, request: Parameters<GoogleDocSource['batch']>[0]) => Effect.map(Effect.result(Effect.gen(() => this.batch(request))), (done): Option.Option<SourceFailure['_tag']> => {
      if (Result.isFailure(done)) {
        failed.push(`${what}: ${done.failure.reason}`);
        return Option.some(done.failure._tag);
      }
      changed += 1;
      return Option.none();
    });

    for (const thread of docComments(doc)) {
      if (Option.exists(focused, (conversation) => thread.commentId !== conversation || thread.status === 'RESOLVED')) continue;
      if (!Option.exists(mapGet(tabOf, thread.commentId), (tab) => covering.has(tab))) continue;
      const posts = postsOf(thread);
      const eyes = posts.flatMap((p, i) => (isPostMine(p) && isEyes(postContent(p)) ? [i] : []));
      const needed = new Map<number, 'show' | 'clear' | 'ignore'>();
      // One reply can acknowledge several posts. Keep it until every tracked post
      // it covers is answered, and leave receipts for untracked posts alone.
      const waiting: Array<{ readonly key: string; readonly post: Post }> = [];
      for (const reading of this.readingsOf(posts)) {
        if (reading.kind !== 'comment') continue;
        const { i, post } = reading.post;
        const key = this.eventKey({ thread, post });
        const state = yield* desired(key);
        const maybeReceipt = EffectArray.findFirst(eyes, (e) => e > i);
        if (Option.isNone(maybeReceipt)) {
          if (state === 'show') waiting.push({ key, post });
          continue;
        }
        const receipt = maybeReceipt.value;
        const maybePrior = mapGet(needed, receipt);
        if (Option.isNone(maybePrior) || (maybePrior.value !== 'show' && state !== 'ignore')) needed.set(receipt, state);
      }
      for (const e of eyes) {
        const maybePost = EffectArray.get(posts, e);
        if (Option.isNone(maybePost) || maybePost.value === thread.headPost) continue;
        const maybeNeed = mapGet(needed, e);
        if (Option.isNone(maybeNeed) || maybeNeed.value === 'clear') {
          yield* tried('👀 could not be deleted', { requests: [{ deleteCommentReply: { commentId: thread.commentId, postId: maybePost.value.postId } }] });
        }
      }
      // A reply would open a resolved comment again.
      if (!waiting.length || thread.status === 'RESOLVED' || this.justShown.isRecent({ item: thread.commentId, now: this.now() }) ||
          (Option.isSome(maybeClaimReply) && !(yield* maybeClaimReply.value(thread.commentId, this.now(), READS_SHOW_A_POST_AFTER_MS)))) continue;
      this.justShown.mark({ item: thread.commentId, now: this.now() });
      const confirm = requested();
      const maybeFailure = yield* tried('👀 could not be posted', { requests: [{ addCommentReply: { commentId: thread.commentId, post: { content: EYES_REPLY } } }] });
      if (Option.isNone(maybeFailure)) {
        for (const { key, post } of waiting) {
          yield* confirm(key, Option.match(Option.fromUndefinedOr(post.createTime), { onNone: () => Number.NaN, onSome: created }));
        }
      }
      // It was not posted: nothing to wait for.
      if (Option.exists(maybeFailure, (tag) => tag === 'Refused' || tag === 'SignInExpired')) {
        this.justShown.forget(thread.commentId);
        if (Option.isSome(maybeReleaseReply)) yield* maybeReleaseReply.value(thread.commentId);
      }
    }
    return { changed, failed };
  }

  /**
   * What each post of a thread asks (`verdicts.ts`). This account's posts are the person's but for what an agent wrote; a post
   * is for the agent only where it tags it, the person's own included. What an agent wrote from another account is no one's.
   */
  private readingsOf(posts: ReadonlyArray<Post>): ReadonlyArray<Reading<{ readonly post: Post; readonly i: number }>> {
    return readConversation({ tag: this.set.tag, posts: this.said(posts) });
  }

  /** Who wrote each post of a thread, as `readingsOf` says. */
  private said(posts: ReadonlyArray<Post>): ReadonlyArray<Said<{ readonly post: Post; readonly i: number }>> {
    return posts.map((post, i) => {
      const text = postContent(post);
      const role = isPostMine(post) && isAgents(text) ? 'agent' : isOrder({ text, tag: this.set.tag }) ? 'order' : 'other';
      return { post: { post, i }, role, text, reactions: [] };
    });
  }

  /**
   * Resolves the comment a COMPLETE was given in, the way the Docs editor does: a reply that only resolves it. Read again
   * first: one resolved or gone already is left as it is. A reply reopens a resolved comment, so the next listing shows it
   * open and the workflow calls this again.
   */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const { commentId } = yield* this.refOf(signal);
    const maybeThread = yield* this.findThread(signal);
    if (Option.isNone(maybeThread)) return { settled: 'the comment is gone already' };
    if (maybeThread.value.status === 'RESOLVED') return { settled: 'the comment was resolved already' };
    const maybeMissing = yield* missingWhereForbidden(() => this.batch({ requests: [{ addCommentReply: { commentId, post: { commentAction: 'RESOLVE' } } }] }), {
      permission: 'Editor access to this Doc for the account posting this', grant: 'have the Doc’s owner click Share and set that account to Editor',
    });
    return Option.isSome(maybeMissing) ? { missing: maybeMissing.value } : { settled: 'resolved the comment' };
  }

  /** The comment's own thread, but where it is resolved, since a reply would reopen it, or gone. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    return Option.flatMap(yield* this.findThread(signal), (thread) => (thread.status === 'RESOLVED' ? Option.none() : Option.some({ ref: signal.ref, opening: Option.none() })));
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const thread = yield* this.commentThread(event);
    return postsOf(thread).map((p) => this.threadPost({ thread, post: p }));
  }

  /** Google posts nothing of its own when a comment is answered. */
  *removeNotices(): Effect.fn.Return<Removed, SourceFailure> {
    return { removed: 0, failed: [] };
  }

  private *resolveImages(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { commentId } = yield* this.refOf(event);
    const maybeThread = EffectArray.findFirst(docComments(yield* this.read()), (c) => c.commentId === commentId);
    if (Option.isNone(maybeThread) || maybeThread.value.headPost.deleted === true || maybeThread.value.status === 'RESOLVED') {
      return yield* Effect.fail(unavailableImages('The Docs thread is no longer open.'));
    }
    return this.drive.provider(commentId);
  }

  private *removeDeleted(image: TrackedImage): Effect.fn.Return<boolean, SourceFailure> {
    const { commentId } = yield* this.refOf(image);
    const stillPresent = Option.exists(this.last, ({ doc }) =>
      docComments(doc).some((c) => c.commentId === commentId && c.headPost.deleted !== true),
    );
    if (stillPresent) return false;
    return yield* this.drive.removeDeleted(commentId, image);
  }

  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { commentId } = yield* this.refOf(event);
    const maybeReplies = yield* this.batch({ requests: [{ addCommentReply: { commentId, post: { content: text } } }] });
    const maybePostId = Option.flatMap(maybeReplies, (replies) => EffectArray.head(replies)).pipe(
      Option.flatMap((replyItem) => Option.fromUndefinedOr(replyItem.addCommentReply)),
      Option.map((added) => added.post.postId),
    );
    if (Option.isNone(maybePostId)) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'the post was saved, and the answer does not name it', plain: 'Google saved the comment and did not name it' }));
    return { ...THREAD_POST_DEFAULTS, post: `${commentId}/${maybePostId.value}`, author: 'this account', text, url: this.url(Option.none()), mine: true };
  }

  /** The comment an event or signal is on, as the Doc has it now; none where it is no longer in the Doc. */
  private *findThread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<Option.Option<CommentThread>, SourceFailure> {
    const doc = yield* this.read();
    const { commentId } = yield* this.refOf(event);
    return EffectArray.findFirst(docComments(doc), (t) => t.commentId === commentId);
  }

  private *commentThread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<CommentThread, SourceFailure> {
    const maybeThread = yield* this.findThread(event);
    if (Option.isNone(maybeThread)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: 'the comment is no longer in the Doc', status: Option.none(), plain: 'the comment is no longer in the Doc' }));
    return maybeThread.value;
  }

  private *read(): Effect.fn.Return<Doc, SourceFailure> {
    return yield* readDoc(this.api, this.set.document);
  }

  /** Makes the request, and its replies where Google says it saved them. Anything else leaves it unknown whether it did. */
  private *batch(request: { readonly requests: ReadonlyArray<object> }): Effect.fn.Return<Option.Option<ReadonlyArray<typeof PostedReply.Type>>, SourceFailure> {
    const { body } = yield* this.api.send({ method: 'POST', url: `${ORIGIN}/v1/documents/${encodeURIComponent(this.set.document)}:batchUpdate`, body: request }, Posted);
    if (body.commentUpdateState !== 'ALL_SAVED') {
      const state = Option.getOrElse(Option.fromUndefinedOr(body.commentUpdateState), () => 'no state given');
      return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: `the comment was not saved: ${state}`, plain: 'Google did not save the comment' }));
    }
    return Option.fromUndefinedOr(body.replies);
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<typeof Ref.Type> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  /** The key of the event a post of a thread is. */
  private eventKey({ thread, post }: { readonly thread: CommentThread; readonly post: Post }): string {
    return keyOf({ of: this.id, id: `${thread.commentId}/${post.postId}` });
  }

  private threadPost(input: { readonly thread: CommentThread; readonly post: Post }): ThreadPost {
    return {
      ...THREAD_POST_DEFAULTS,
      post: `${input.thread.commentId}/${input.post.postId}`,
      author: postAuthorName(input.post),
      text: postContent(input.post),
      url: this.url(Option.none()),
      mine: isPostMine(input.post),
    };
  }

  private url(tab: Option.Option<string>): string {
    return `https://docs.google.com/document/d/${this.set.document}/edit${Option.match(tab, { onNone: () => '', onSome: (tabId) => `?tab=${tabId}` })}`;
  }
}
