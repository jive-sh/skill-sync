/** A Google Doc's tabs as a source of comments: their comments, and the replies to them. */
import { Effect, Option, Result, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { created, type Pickup } from '../../notice';
import { keyOf } from '../../key';
import { EYES_REPLY, isAgents, isEyes, isOrder, isReceipt } from '../../protocol';
import { approvals, readConversation, VERDICT_KIND, type Reading, type Said } from '../../verdicts';
import { settleSignals } from '../../settlement';
import { Recent } from '../../recent';
import type { GoogleDocSettings } from './settings';
import type { WatchStoreError } from '../../store/interface';
import type { NamedPlace } from '../../watching';
import { DriveImages, DRIVE } from './images';
import type { TrackedImage } from '../../store/images';
import { unavailableImages, type ImageProvider } from '../../images';
import { HttpApi } from '../http-api';
import { feedbackFields, Refused, ServiceUnavailable, type ICommentSource, type Listed, type Listing, type NoticePlace, type ReminderEvent, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type ThreadPost, type ThreadSnapshot } from '../interface';
import { missingWhereForbidden } from '../forbidden';
import { untitled } from '../untitled';
import type { ISignIn } from '../sign-in';
import { coveringTabs, Doc, postsOf, tabIds, tabPaths, threadTabs, topLevelTabOf, type CommentThread, type Post } from './doc';

const ORIGIN = 'https://docs.googleapis.com';
const SERVICE = 'Google Docs';

export const googleDocsApi = (input: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn; readonly quotaProject?: string }) =>
  new HttpApi({ service: SERVICE, origin: ORIGIN, scheme: 'Bearer', headers: input.quotaProject === undefined ? {} : { 'x-goog-user-project': input.quotaProject }, ...input });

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

const Posted = Schema.Struct({
  commentUpdateState: Schema.optionalKey(Schema.String),
  replies: Schema.optionalKey(Schema.Array(Schema.Struct({
    addCommentReply: Schema.optionalKey(Schema.Struct({ post: Schema.Struct({ postId: Schema.String }) })),
  }))),
});

export class GoogleDocSource implements ICommentSource {
  readonly id: string;
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly replyFormat = 'plain';
  readonly maxPostBytes = Option.some(MAX_POST_BYTES);
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  private readonly api: HttpApi;
  private readonly drive: DriveImages;
  /** The listed top-level tabs: each covers itself and every tab underneath it, as the Doc nests them when it is read. */
  private readonly tabs: ReadonlyArray<string>;
  /** What the last listing read: the Doc, each thread's tab, and the listed top-level tab each tab is under. */
  private last: { readonly focused: string | undefined; readonly doc: Doc; readonly tabOf: ReadonlyMap<string, string>; readonly covering: ReadonlyMap<string, string> } | null = null;
  /** The threads a 👀 was posted in, for as long as a read may not show it: what this process did, and nothing more. */
  private readonly justShown = new Recent(READS_SHOW_A_POST_AFTER_MS);
  /** Unix milliseconds. */
  private readonly now: () => number;

  constructor(private readonly set: GoogleDocSettings & { readonly tag: string }, deps: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn; readonly now?: () => number }) {
    this.now = deps.now ?? (() => Date.now());
    this.id = `google-doc:${set.document}`;
    this.tabs = set.tabs.map((t) => t.tab);
    this.settings = [{ id: set.document, kind: 'google-doc', name: null, link: this.url(undefined), missing: null, entries: this.tabs.map((id) => ({ id, name: null, link: this.url(id), missing: null, pulls: null, coveredBy: null })) }];
    this.api = googleDocsApi({ ...deps, ...set });
    this.drive = new DriveImages(new HttpApi({ client: deps.client, signIn: deps.signIn, privateContent: true, service: 'Drive',
      origin: DRIVE, scheme: 'Bearer', headers: set.quotaProject ? { 'x-goog-user-project': set.quotaProject } : {} }), set.document);
  }

  /**
   * Every comment and reply for the agent that no agent has replied to yet, on every tab under a listed top-level tab, each
   * time: whether one is already queued is the store's to know, by its key. One there before the watch was is no different.
   */
  *newSince(cursor: Option.Option<string>, _unanswered?: unknown, _history?: unknown, pickup?: Pickup): Effect.fn.Return<Listing, SourceFailure | WatchStoreError> {
    const doc = yield* this.read();
    const was = Option.isNone(cursor) ? { threads: {} } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const present = tabIds(doc);
    const missing = this.tabs.filter((t) => !present.includes(t));
    // A listed tab under another is refused: the settings name top-level tabs, and every tab underneath one is watched.
    const notTopLevel = new Map(this.tabs.flatMap((tab) => {
      const top = topLevelTabOf({ doc, tab });
      return top === undefined || top === tab ? [] : [[tab, top] as const];
    }));
    const paths = tabPaths(doc);
    const title = (tab: string) => [doc.title ?? 'a Google Doc', paths.get(tab) ?? 'a subtab'].join(' › ');
    // Worked out from the Doc on every read, so a tab made or moved under a listed tab is watched from the read that finds it.
    // A tab gone from the Doc keeps the top-level tab it had, and a listed tab covers itself, so a thread known to be on it still is.
    const covering = new Map([
      ...Object.entries(was.covered ?? {}).filter(([tab, by]) => !present.includes(tab) && this.tabs.includes(by) && !notTopLevel.has(by)),
      ...missing.map((tab) => [tab, tab] as const),
      ...coveringTabs({ doc, listed: this.tabs }),
    ]);

    const tabOf = threadTabs({ doc, known: was.threads });
    const events: Listed[] = [];
    const settles: SettleSignal[] = [];
    const threads: ThreadSnapshot[] = [];
    for (const thread of doc.comments ?? []) {
      if (pickup && (pickup.notice.conversation !== thread.commentId || thread.status === 'RESOLVED')) continue;
      const tab = tabOf.get(thread.commentId);
      const listed = tab === undefined ? undefined : covering.get(tab);
      if (tab === undefined || listed === undefined) continue;
      const posts = postsOf(thread);
      const project = this.set.tabs.find((t) => t.tab === listed)!.project;
      const ref = JSON.stringify({ commentId: thread.commentId } satisfies (typeof Ref)['Type']);
      // A comment and its replies are one discussion. Google's APIs show programs no reactions on comments, so there are none to count.
      const said = this.said(posts);
      if (said.length > 0) settles.push(...settleSignals({
        facts: { posts: said, tag: this.set.tag, original: said[0]!.post, checks: Option.none() },
        source: this.id, discussion: thread.commentId, conversation: thread.commentId, ref, target: { kind: 'project', id: project },
        url: this.url(tab), idOf: ({ post }) => post.postId,
      }));
      const readings = this.readingsOf(posts);
      const approved = new Map(approvals(readings).flatMap((r) => (r.kind === 'reply verdict' ? [[r.plan.post, this.eventKey({ thread, post: r.post.post })] as const] : [])));
      threads.push({
        discussion: thread.commentId, conversation: thread.commentId, ref, closed: thread.status === 'RESOLVED',
        posts: posts.map((post) => {
          const approvalKey = approved.get(post);
          return { ...this.threadPost({ thread, post }), ...(approvalKey === undefined ? {} : { approvalKey }) };
        }),
      });
      for (const reading of readings) {
        // Google's APIs show no reactions on comments, so every verdict here is a reply.
        if (reading.kind === 'reaction verdict') continue;
        const { post, i } = reading.post;
        if (this.isReplied(posts, i)) continue;
        const plan = reading.kind === 'reply verdict' ? reading.plan.post : undefined;
        const id = `${thread.commentId}/${post.postId}`;
        const key = this.eventKey({ thread, post });
        // Tab coverage, resolution and earlier replies are visible only in the Docs comment listing.
        // Reuse the existing eyes reply before assembling context or routing a draft.
        if (pickup && !plan && (pickup.notice.post === post.postId || (post === thread.headPost && pickup.notice.post === thread.commentId)) &&
            (yield* pickup.eligible(key, id)) && !posts.slice(i + 1).some(p => p.author?.me && isEyes(p.content ?? '')) &&
            !this.justShown.isRecent({ item: thread.commentId, now: this.now() }) &&
            (pickup.claimReply === undefined || (yield* pickup.claimReply(thread.commentId, this.now(), READS_SHOW_A_POST_AFTER_MS)))) {
          this.justShown.mark({ item: thread.commentId, now: this.now() });
          const confirmed = pickup.requested(key, post.createTime ? created(post.createTime) : pickup.notice.createdAt ?? NaN);
          const result = yield* Effect.result(Effect.gen(() => this.batch({ requests: [{ addCommentReply: { commentId: thread.commentId, post: { content: EYES_REPLY } } }] })));
          if (Result.isSuccess(result)) yield* confirmed();
          else if (result.failure._tag !== 'ServiceUnavailable') {
            this.justShown.forget(thread.commentId);
            if (pickup.releaseReply) yield* pickup.releaseReply(thread.commentId);
          }
        }
        events.push({ before: false, conversation: thread.commentId, event: {
          key, post: id, kind: reading.kind === 'reply verdict' ? VERDICT_KIND[reading.verdict] : 'comment', title: title(tab), where: thread.plainTextQuote ?? null,
          text: (plan ?? post).content ?? '', ref, url: this.url(tab),
          target: { kind: 'project', id: project }, opening: null, acknowledgementLine: null,
          conversation: posts.slice(0, i + 1).filter((p) => !isReceipt(p.content ?? '')).map((p) => ({ author: isAgents(p.content ?? '') ? 'agent' : p.author?.displayName ?? 'someone anonymous', text: p.content ?? '' })),
          ...(reading.kind === 'comment' ? feedbackFields({ words: post.content ?? '', tag: this.set.tag, pendingPlan: Option.map(reading.pendingPlan, (pending) => pending.post.content ?? '') }) : {}),
        } });
      }
    }
    this.last = { doc, tabOf, covering, focused: pickup?.notice.conversation };
    const onNoTab = (doc.comments ?? []).filter((c) => !tabOf.has(c.commentId)).length;
    const refusal = (tab: string): string | null => {
      if (missing.includes(tab)) return 'the Doc has no such subtab';
      const top = notTopLevel.get(tab);
      return top === undefined ? null : `it is not a top-level tab: list the top-level tab it is under, ${paths.get(top) ?? 'a tab'}, and every tab underneath that is watched`;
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
        ...this.settings[0]!, name: doc.title ?? null,
        // Each listed tab, then each tab underneath it.
        entries: this.tabs.flatMap((id) => [
          { id, name: paths.get(id) ?? null, link: this.url(id), missing: refusal(id), pulls: null, coveredBy: null },
          ...[...covering].filter(([tab, by]) => by === id && tab !== id && present.includes(tab)).map(([tab]) => ({ id: tab, name: paths.get(tab) ?? null, link: this.url(tab), missing: null, pulls: null, coveredBy: id })),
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
   * person can edit out the tag or move the discussion to a different project's tab after the original delivery. */
  acceptsReminder(event: ReminderEvent): boolean {
    const ref = Schema.decodeUnknownOption(Ref)(event.ref);
    if (this.last === null || Option.isNone(ref) || event.target.kind !== 'project') return false;
    const { doc, tabOf, covering } = this.last;
    const { commentId } = ref.value;
    const tab = tabOf.get(commentId);
    if (tab === undefined || !tabIds(doc).includes(tab)) return false;
    const listed = covering.get(tab);
    if (this.set.tabs.find((t) => t.tab === listed)?.project !== event.target.id) return false;
    const thread = doc.comments?.find((t) => t.commentId === commentId);
    if (!thread || thread.status === 'RESOLVED' || event.key !== keyOf({ of: this.id, id: event.post })) return false;
    const posts = postsOf(thread);
    return this.readingsOf(posts).some((reading) => {
      if (reading.kind === 'reaction verdict' || `${commentId}/${reading.post.post.postId}` !== event.post) return false;
      if (event.legacyComment && this.isReplied(posts, reading.post.i)) return false;
      return event.kind === (reading.kind === 'reply verdict' ? VERDICT_KIND[reading.verdict] : 'comment');
    });
  }

  /** Whether an agent of this account has replied after a post: anything it wrote in the thread after it, but a 👀 or a "...". */
  private isReplied(posts: ReadonlyArray<Post>, i: number): boolean {
    return posts.slice(i + 1).some((p) => p.author?.me === true && isAgents(p.content ?? '') && !isReceipt(p.content ?? ''));
  }

  /**
   * Google's APIs have no reactions, so 👀 is a reply in the comment's thread, deleted once it is answered: an edit of it into
   * the answer would notify nobody.
   */
  *showReceived({ desired, requested, claimReply, releaseReply }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, WatchStoreError> {
    if (this.last === null) return { changed: 0, failed: [] };
    const { doc, tabOf, covering } = this.last;
    const failed: string[] = [];
    let changed = 0;
    const tried = (what: string, request: Parameters<GoogleDocSource['batch']>[0]) => Effect.map(Effect.result(Effect.gen(() => this.batch(request))), (done) => {
      if (Result.isFailure(done)) failed.push(`${what}: ${done.failure.reason}`); else changed += 1;
      return Result.isFailure(done) ? done.failure._tag : null;
    });

    for (const thread of doc.comments ?? []) {
      if (this.last.focused !== undefined && (thread.commentId !== this.last.focused || thread.status === 'RESOLVED')) continue;
      if (!covering.has(tabOf.get(thread.commentId) ?? '')) continue;
      const posts = postsOf(thread);
      const isMine = (p: Post) => p.author?.me === true;
      const eyes = posts.flatMap((p, i) => (isMine(p) && isEyes(p.content ?? '') ? [i] : []));
      const needed = new Map<number, 'show' | 'clear' | 'ignore'>();
      // One reply can acknowledge several posts. Keep it until every tracked post
      // it covers is answered, and leave receipts for untracked posts alone.
      const waiting: Array<{ readonly key: string; readonly post: Post }> = [];
      for (const reading of this.readingsOf(posts)) {
        if (reading.kind !== 'comment') continue;
        const { i, post } = reading.post;
        const key = this.eventKey({ thread, post });
        const state = yield* desired(key);
        const receipt = eyes.find((e) => e > i);
        if (receipt === undefined) {
          if (state === 'show') waiting.push({ key, post });
          continue;
        }
        const prior = needed.get(receipt);
        if (!prior || (prior !== 'show' && state !== 'ignore')) needed.set(receipt, state);
      }
      for (const e of eyes.filter((i) => (!needed.has(i) || needed.get(i) === 'clear') && posts[i] !== thread.headPost)) yield* tried('👀 could not be deleted', { requests: [{ deleteCommentReply: { commentId: thread.commentId, postId: posts[e]!.postId } }] });
      if (!waiting.length || this.justShown.isRecent({ item: thread.commentId, now: this.now() }) ||
          (claimReply !== undefined && !(yield* claimReply(thread.commentId, this.now(), READS_SHOW_A_POST_AFTER_MS)))) continue;
      this.justShown.mark({ item: thread.commentId, now: this.now() });
      const confirm = requested();
      const failure = yield* tried('👀 could not be posted', { requests: [{ addCommentReply: { commentId: thread.commentId, post: { content: EYES_REPLY } } }] });
      if (failure === null) {
        for (const { key, post } of waiting) yield* confirm(key, created(post.createTime));
      }
      // It was not posted: nothing to wait for.
      if (failure === 'Refused' || failure === 'SignInExpired') {
        this.justShown.forget(thread.commentId);
        if (releaseReply) yield* releaseReply(thread.commentId);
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
      const text = post.content ?? '';
      const role = post.author?.me === true && isAgents(text) ? 'agent' : isOrder({ text, tag: this.set.tag }) ? 'order' : 'other';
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
    return Option.flatMap(yield* this.findThread(signal), (thread) => (thread.status === 'RESOLVED' ? Option.none() : Option.some({ ref: signal.ref, opening: null })));
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const thread = yield* this.commentThread(event);
    return postsOf(thread).map((p) => this.threadPost({ thread, post: p }));
  }

  /** Google posts nothing of its own when a comment is answered. */
  *removeNotices(): Effect.fn.Return<Removed, SourceFailure> {
    return { removed: 0, failed: [] };
  }

  *images(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { commentId } = yield* this.refOf(event);
    const thread = (yield* this.read()).comments?.find(c => c.commentId === commentId);
    if (!thread || thread.headPost.deleted || thread.status === 'RESOLVED') return yield* Effect.fail(unavailableImages('The Docs thread is no longer open.'));
    return this.drive.provider(commentId);
  }

  *removeDeletedImage(image: TrackedImage): Effect.fn.Return<boolean, SourceFailure> {
    const { commentId } = yield* this.refOf(image);
    if (this.last?.doc.comments?.some(c => c.commentId === commentId && !c.headPost.deleted)) return false;
    return yield* this.drive.removeDeleted(commentId, image);
  }

  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { commentId } = yield* this.refOf(event);
    const replies = yield* this.batch({ requests: [{ addCommentReply: { commentId, post: { content: text } } }] });
    const post = replies?.[0]?.addCommentReply?.post.postId;
    if (post === undefined) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'the post was saved, and the answer does not name it', plain: 'Google saved the comment and did not name it' }));
    return { post: `${commentId}/${post}`, author: 'this account', text, url: this.url(undefined), mine: true };
  }

  /** The comment an event or signal is on, as the Doc has it now; none where it is no longer in the Doc. */
  private *findThread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<Option.Option<CommentThread>, SourceFailure> {
    const doc = yield* this.read();
    const { commentId } = yield* this.refOf(event);
    return Option.fromNullishOr((doc.comments ?? []).find((t) => t.commentId === commentId));
  }

  private *commentThread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<CommentThread, SourceFailure> {
    const maybeThread = yield* this.findThread(event);
    if (Option.isNone(maybeThread)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: 'the comment is no longer in the Doc', status: null, plain: 'the comment is no longer in the Doc' }));
    return maybeThread.value;
  }

  private *read(): Effect.fn.Return<Doc, SourceFailure> {
    return yield* readDoc(this.api, this.set.document);
  }

  /** Makes the request, and its replies where Google says it saved them. Anything else leaves it unknown whether it did. */
  private *batch(request: { readonly requests: ReadonlyArray<object> }): Effect.fn.Return<(typeof Posted.Type)['replies'], SourceFailure> {
    const { body } = yield* this.api.send({ method: 'POST', url: `${ORIGIN}/v1/documents/${encodeURIComponent(this.set.document)}:batchUpdate`, body: request }, Posted);
    if (body.commentUpdateState !== 'ALL_SAVED') return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: `the comment was not saved: ${body.commentUpdateState ?? 'no state given'}`, plain: 'Google did not save the comment' }));
    return body.replies;
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<typeof Ref.Type> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  /** The key of the event a post of a thread is. */
  private eventKey({ thread, post }: { readonly thread: CommentThread; readonly post: Post }): string {
    return keyOf({ of: this.id, id: `${thread.commentId}/${post.postId}` });
  }

  private threadPost(input: { readonly thread: CommentThread; readonly post: Post }): ThreadPost {
    return { post: `${input.thread.commentId}/${input.post.postId}`, author: input.post.author?.displayName ?? 'someone anonymous', text: input.post.content ?? '', url: this.url(undefined), mine: input.post.author?.me === true };
  }

  private url(tab: string | undefined): string {
    return `https://docs.google.com/document/d/${this.set.document}/edit${tab === undefined ? '' : `?tab=${tab}`}`;
  }
}
