/** A Google Doc's tabs as a source of comments: their comments, and the replies to them. */
import { Effect, Option, Result, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { keyOf } from '../../key';
import { EYES_REPLY, isAgents, isEyes, isOrder, isPlan, isReceipt, isYes } from '../../protocol';
import { Recent } from '../../recent';
import type { GoogleDocSettings } from '../../settings';
import type { NamedPlace } from '../../watching';
import { HttpApi } from '../http-api';
import { Refused, ServiceUnavailable, type ICommentSource, type Listed, type Listing, type Shown, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import type { ISignIn } from '../sign-in';
import { Doc, postsOf, tabIds, tabPaths, threadTabs, type CommentThread, type Post } from './doc';

const ORIGIN = 'https://docs.googleapis.com';
const SERVICE = 'Google Docs';

export const googleDocsApi = (input: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn; readonly quotaProject?: string }) =>
  new HttpApi({ service: SERVICE, origin: ORIGIN, headers: input.quotaProject === undefined ? {} : { 'x-goog-user-project': input.quotaProject }, ...input });

export function* readDoc(api: HttpApi, document: string): Effect.fn.Return<Doc, SourceFailure> {
  const query = new URLSearchParams({ includeTabsContent: 'true', commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED', suggestionsViewMode: 'SUGGESTIONS_INLINE' });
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
  /** The tabs already read once: what is on any other was there before. */
  tabs: Schema.Array(Schema.String),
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
  readonly maxPostBytes = Option.some(MAX_POST_BYTES);
  private readonly api: HttpApi;
  private readonly tabs: ReadonlyArray<string>;
  /** What the last listing read. */
  private last: { readonly doc: Doc; readonly tabOf: ReadonlyMap<string, string> } | null = null;
  /** The threads a 👀 was posted in, for as long as a read may not show it: what this process did, and nothing more. */
  private readonly justShown = new Recent(READS_SHOW_A_POST_AFTER_MS);
  /** Unix milliseconds. */
  private readonly now: () => number;

  constructor(private readonly set: GoogleDocSettings & { readonly tag: string }, deps: { readonly client: HttpClient.HttpClient; readonly signIn: ISignIn; readonly now?: () => number }) {
    this.now = deps.now ?? (() => Date.now());
    this.id = `google-doc:${set.document}`;
    this.tabs = set.tabs.map((t) => t.tab);
    this.settings = [{ id: set.document, kind: 'google-doc', name: null, link: this.url(undefined), missing: null, entries: this.tabs.map((id) => ({ id, name: null, link: this.url(id), missing: null, pulls: null })) }];
    this.api = googleDocsApi({ ...deps, ...set });
  }

  *newSince(cursor: Option.Option<string>): Effect.fn.Return<Listing, SourceFailure> {
    const doc = yield* this.read();
    const was = Option.isNone(cursor) ? { tabs: [], threads: {} } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const missing = this.tabs.filter((t) => !tabIds(doc).includes(t));
    const paths = tabPaths(doc);
    const title = (tab: string) => [doc.title ?? 'a Google Doc', paths.get(tab) ?? 'a subtab'].join(' › ');

    const tabOf = threadTabs({ doc, known: was.threads });
    const events: Listed[] = [];
    for (const thread of doc.comments ?? []) {
      const tab = tabOf.get(thread.commentId);
      if (tab === undefined || !this.tabs.includes(tab)) continue;
      const posts = postsOf(thread);
      for (const [i, post] of posts.entries()) {
        if (!this.isForTheAgent(post)) continue;
        const plan = this.planApprovedBy(posts, i);
        const id = `${thread.commentId}/${post.postId}`;
        events.push({ before: !was.tabs.includes(tab), event: {
          key: keyOf({ of: this.id, id }), post: id, kind: plan === undefined ? 'comment' : 'plan approved', title: title(tab), where: thread.plainTextQuote ?? null,
          text: (plan ?? post).content ?? '', ref: JSON.stringify({ commentId: thread.commentId } satisfies (typeof Ref)['Type']), url: this.url(tab),
          target: { kind: 'project', id: this.set.tabs.find((t) => t.tab === tab)!.project }, opening: null, acknowledgementLine: null,
          conversation: posts.slice(0, i + 1).filter((p) => !isReceipt(p.content ?? '')).map((p) => ({ author: isAgents(p.content ?? '') ? 'agent' : p.author?.displayName ?? 'someone anonymous', text: p.content ?? '' })),
        } });
      }
    }
    this.last = { doc, tabOf };
    const onNoTab = (doc.comments ?? []).filter((c) => !tabOf.has(c.commentId)).length;
    return {
      events,
      // A tab the Doc doesn't have was not read: what is on it when it is there is from before.
      cursor: JSON.stringify({ tabs: this.tabs.filter((tab) => !missing.includes(tab) || was.tabs.includes(tab)), threads: Object.fromEntries([...tabOf].filter(([, tab]) => this.tabs.includes(tab))) } satisfies (typeof Cursor)['Type']),
      watched: [{
        ...this.settings[0]!, name: doc.title ?? null,
        entries: this.tabs.map((id) => ({ id, name: paths.get(id) ?? null, link: this.url(id), missing: missing.includes(id) ? 'the Doc has no such subtab' : null, pulls: null })),
      }],
      notes: [
        ...(onNoTab === 0 ? [] : [`${onNoTab} comment${onNoTab === 1 ? ' is' : 's are'} on no tab`]),
        ...(missing.length === 0 ? [] : [`the Doc has no tab ${missing.join(', ')}`]),
      ],
    };
  }

  /**
   * Google's APIs have no reactions, so 👀 is a reply in the comment's thread, deleted once it is answered: an edit of it into
   * the answer would notify nobody.
   */
  *showReceived({ isQueued, isAnswered }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown> {
    if (this.last === null) return { changed: 0, failed: [] };
    const { doc, tabOf } = this.last;
    const failed: string[] = [];
    let changed = 0;
    const tried = (what: string, request: Parameters<GoogleDocSource['batch']>[0]) => Effect.map(Effect.result(Effect.gen(() => this.batch(request))), (done) => {
      if (Result.isFailure(done)) failed.push(`${what}: ${done.failure.reason}`); else changed += 1;
      return Result.isFailure(done) ? done.failure._tag : null;
    });

    for (const thread of doc.comments ?? []) {
      if (!this.tabs.includes(tabOf.get(thread.commentId) ?? '')) continue;
      const posts = postsOf(thread);
      const isMine = (p: Post) => p.author?.me === true;
      // A comment waits from when it is queued until a reply to it is recorded: one to a later comment answers no earlier one.
      const waiting = posts.flatMap((p, i) => {
        const key = keyOf({ of: this.id, id: `${thread.commentId}/${p.postId}` });
        return this.isForTheAgent(p) && isQueued(key) && !isAnswered(key) && !this.isApproval(posts, i) ? [i] : [];
      });
      const eyes = posts.flatMap((p, i) => (isMine(p) && isEyes(p.content ?? '') ? [i] : []));
      // The first after each comment that waits is the one that shows for it; any other is one too many, or is done.
      const needed = new Set(waiting.map((w) => eyes.find((e) => e > w)));
      for (const e of eyes.filter((i) => !needed.has(i) && posts[i] !== thread.headPost)) yield* tried('👀 could not be deleted', { requests: [{ deleteCommentReply: { commentId: thread.commentId, postId: posts[e]!.postId } }] });
      if (!needed.has(undefined) || this.justShown.isRecent({ item: thread.commentId, now: this.now() })) continue;
      this.justShown.mark({ item: thread.commentId, now: this.now() });
      const failure = yield* tried('👀 could not be posted', { requests: [{ addCommentReply: { commentId: thread.commentId, post: { content: EYES_REPLY } } }] });
      // It was not posted: nothing to wait for.
      if (failure === 'Refused' || failure === 'SignInExpired') this.justShown.forget(thread.commentId);
    }
    return { changed, failed };
  }

  /** Whether a post approves the plan above it. */
  private isApproval(posts: ReadonlyArray<Post>, i: number): boolean {
    return this.planApprovedBy(posts, i) !== undefined;
  }

  /**
   * Whether a post is for the agent: any of this account's, or anyone's that tags it. What an agent wrote, from this account
   * or another, never is.
   */
  private isForTheAgent(post: Post): boolean {
    const text = post.content ?? '';
    return post.author?.me === true ? !isAgents(text) : isOrder({ text, tag: this.set.tag });
  }

  /** Whether a post for the agent says "yes". */
  private saysYes(post: Post): boolean {
    return this.isForTheAgent(post) && isYes({ text: post.content ?? '', tag: this.set.tag });
  }

  /** The plan a "yes" for the agent approves: the last an agent said before it, past any receipt, and not approved before. */
  private planApprovedBy(posts: ReadonlyArray<Post>, i: number): Post | undefined {
    if (!this.saysYes(posts[i]!)) return undefined;
    const said = posts.slice(0, i).findLast((p) => p.author?.me === true && isAgents(p.content ?? '') && !isReceipt(p.content ?? ''));
    return said !== undefined && isPlan(said.content ?? '') && !posts.slice(posts.indexOf(said), i).some((p) => this.saysYes(p)) ? said : undefined;
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const doc = yield* this.read();
    const { commentId } = yield* this.refOf(event);
    const thread = (doc.comments ?? []).find((t) => t.commentId === commentId);
    if (thread === undefined) return yield* Effect.fail(new Refused({ service: SERVICE, reason: 'the comment is no longer in the Doc', status: null, plain: 'the comment is no longer in the Doc' }));
    return postsOf(thread).map((p) => this.threadPost({ thread, post: p }));
  }

  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { commentId } = yield* this.refOf(event);
    const replies = yield* this.batch({ requests: [{ addCommentReply: { commentId, post: { content: text } } }] });
    const post = replies?.[0]?.addCommentReply?.post.postId;
    if (post === undefined) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'the post was saved, and the answer does not name it', plain: 'Google saved the comment and did not name it' }));
    return { post: `${commentId}/${post}`, author: 'this account', text, url: this.url(undefined), mine: true };
  }

  *edit(_: Pick<SourceEvent, 'key' | 'ref'>, post: string, text: string): Effect.fn.Return<void, SourceFailure> {
    const [commentId, postId] = post.split('/');
    yield* this.batch({ requests: [{ updateCommentPost: { commentId, postId, content: text } }] });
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

  private threadPost(input: { readonly thread: CommentThread; readonly post: Post }): ThreadPost {
    return { post: `${input.thread.commentId}/${input.post.postId}`, author: input.post.author?.displayName ?? 'someone anonymous', text: input.post.content ?? '', url: this.url(undefined), mine: input.post.author?.me === true };
  }

  private url(tab: string | undefined): string {
    return `https://docs.google.com/document/d/${this.set.document}/edit${tab === undefined ? '' : `?tab=${tab}`}`;
  }
}
