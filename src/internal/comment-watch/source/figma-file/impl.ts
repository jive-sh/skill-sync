/**
 * A FIGMA FILE AS A SOURCE OF COMMENTS: each top-level comment and its replies is one thread, read whole on every listing, and
 * the agent answers with a reply in it. 👀 is the account's reaction on the comment, as on GitHub and Confluence. Figma's API
 * resolves no comment, so a thread a person marks done is only marked settled here; one a person resolves in Figma takes no
 * request.
 *
 * Whose post is whose: the person and the agents post from the one account the token is for. A post that tags the agent is for
 * it, whoever wrote it; one starting 🤖: is an agent's, never an order.
 */
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import { keyOf } from '../../key';
import { created } from '../../notice';
import { isAgents, isOrder, isReceipt } from '../../protocol';
import { latestDone, settleSignals } from '../../settlement';
import type { WatchStoreError } from '../../store/interface';
import { approvals, readConversation, VERDICT_KIND, type Reading, type Said } from '../../verdicts';
import type { NamedPlace } from '../../watching';
import type { HttpApi } from '../http-api';
import { defaultAcceptsReminder, defaultAwaitsListing, feedbackFields, NO_NEW_SINCE_OPTIONS, noClearReceived, Refused, SignInExpired, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listed, type Listing, type NewSinceOptions, type NoticePlace, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type ThreadPost, type ThreadSnapshot } from '../interface';
import { KEPT_OPEN } from '../kept-open';
import { untitled } from '../untitled';
import { Comment, Comments, Done, emojiOf, EYES_SHORTCODE, FileMeta, Me, threadsOf, type CommentThread } from './comments';
import { fileKeyOf, type FigmaFileSettings } from './settings';

export const SERVICE = 'Figma';
export const ORIGIN = 'https://api.figma.com';
/**
 * How Figma takes an OAuth app's access token, as `Bearer` (https://developers.figma.com/docs/rest-api/oauth-apps/#use-the-oauth-2-token),
 * and refuses one it no longer takes: with 403 (https://developers.figma.com/docs/rest-api/comments-endpoints/).
 */
export const FIGMA_TOKEN = { scheme: 'Bearer', refusesTokenWith: [403] } as const;

/** Any cursor says the file was read once: what was in it at its first read was there before it was watched. */
const READ_ONCE = 'read once';
const noneString = Option.getOrNull(Option.none<string>());
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));

interface LastRead {
  readonly me: string;
  readonly threads: ReadonlyArray<CommentThread>;
}

const Ref = Schema.fromJsonString(Schema.Struct({ comment: Schema.String }));

/** What a reading is in the file: the comment it is, or for a reaction, the plan and its verdict, the same however often it is given again. */
const eventOf = (reading: Reading<Comment>): string => (reading.kind === 'reaction verdict' ? `${reading.plan.id}/${reading.verdict}` : reading.post.id);

/** Who left a ✅ on a comment, by their Figma ids. */
const checkedBy = (comment: Comment): ReadonlyArray<string> => comment.reactions.filter((r) => emojiOf(r.emoji) === '✅').map((r) => r.user.id);

const expired = (reason: string) => new SignInExpired({ service: SERVICE, reason, plain: `${SERVICE} needs signing in again: run \`skill-sync figma-login\` on this computer` });

export class FigmaFileSource implements ICommentSource {
  readonly id: string;
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly replyFormat = 'plain';
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  readonly acceptsReminder = defaultAcceptsReminder;
  readonly awaitsListing = defaultAwaitsListing;
  readonly authorize = SOURCE_DEFAULTS.authorize;
  readonly clearReceived = noClearReceived;
  readonly images = SOURCE_DEFAULTS.images;
  readonly removeDeletedImage = SOURCE_DEFAULTS.removeDeletedImage;
  readonly prepareReply = SOURCE_DEFAULTS.prepareReply;
  private readonly file: string;
  private readonly api: HttpApi;
  /** The account the token is for, read once: Figma gives each user a "unique stable id". */
  private maybeMe = Option.none<string>();
  /** What the last listing read, and as whom. */
  private maybeLast = Option.none<LastRead>();

  constructor(private readonly set: FigmaFileSettings & { readonly tag: string }, deps: { readonly api: HttpApi }) {
    this.file = fileKeyOf(set.link);
    this.id = `figma:${this.file}`;
    this.api = deps.api;
    this.settings = [this.place(Option.none())];
  }

  /** Every thread of the file, and in each one no person resolved, each request for the agent and each verdict on its plan. */
  *newSince(cursor: Option.Option<string>, _options: NewSinceOptions = NO_NEW_SINCE_OPTIONS): Effect.fn.Return<Listing, SourceFailure | WatchStoreError> {
    const me = yield* this.me();
    const { file: { name } } = yield* this.get(`/v1/files/${encodeURIComponent(this.file)}/meta`, FileMeta);
    const threads = yield* this.threads();
    const before = Option.isNone(cursor);
    const events: Listed[] = [];
    const settles: SettleSignal[] = [];
    const snapshots: ThreadSnapshot[] = [];
    for (const thread of threads) {
      const conversation = thread.root.id;
      const ref = JSON.stringify({ comment: thread.root.id } satisfies (typeof Ref)['Type']);
      const said = this.said({ posts: thread.posts, me });
      const readings = readConversation({ posts: said, tag: this.set.tag });
      const approved = new Map(approvals(readings).map((r) => [r.plan, this.eventKey(r)] as const));
      // Nothing this watch does resolves a Figma comment, so settling one changes nothing there.
      snapshots.push({
        discussion: conversation, conversation, ref, closed: true,
        posts: thread.posts.map((post) => ({
          ...this.threadPost({ post, me }),
          approvalKey: mapGet(approved, post),
        })),
      });
      settles.push(...settleSignals({
        facts: {
          posts: said, tag: this.set.tag, original: thread.root, resolved: thread.resolved,
          checks: Option.some({ emoji: '✅', original: checkedBy(thread.root), done: Option.match(latestDone(said), { onNone: () => [], onSome: checkedBy }) }),
        },
        source: this.id, discussion: conversation, conversation, ref, target: { kind: 'project' }, url: this.set.link, idOf: (post) => post.id,
      }));
      // Nothing in a thread someone resolved is taken as a request.
      if (thread.resolved) continue;
      const common = {
        title: name, where: noneString, ref, target: { kind: 'project' as const }, url: this.set.link,
        opening: noneString, acknowledgementLine: noneString,
      };
      const upTo = (post: Comment) => this.conversation(thread.posts.slice(0, thread.posts.indexOf(post) + 1));
      for (const reading of readings) {
        if (reading.kind === 'reaction verdict') {
          events.push({ before, conversation, reopens: false, event: {
            ...common, key: this.eventKey(reading), post: eventOf(reading), kind: VERDICT_KIND[reading.verdict], text: reading.plan.message, conversation: upTo(reading.plan),
          } });
          continue;
        }
        const { post } = reading;
        const text = reading.kind === 'reply verdict' ? reading.plan.message : post.message;
        events.push({ before, conversation, reopens: false, event: {
          ...common, key: this.eventKey(reading), post: post.id, kind: reading.kind === 'reply verdict' ? VERDICT_KIND[reading.verdict] : 'comment',
          text, conversation: upTo(post),
          ...(reading.kind === 'comment' ? feedbackFields({ words: post.message, tag: this.set.tag, pendingPlan: Option.map(reading.pendingPlan, (pending) => pending.message) }) : {}),
        } });
      }
    }
    this.maybeLast = Option.some({ me, threads });
    return {
      events, settles, threads: snapshots, cursor: READ_ONCE, watched: [this.place(Option.some(name))],
      notes: [`${threads.length} comment thread${threads.length === 1 ? '' : 's'}`],
    };
  }

  /**
   * Shows 👀, the account's reaction, on each queued comment until a reply to it is recorded, and takes it off once one is. A
   * 👀 on a comment never queued here is left alone: the person may have left it.
   */
  *showReceived({ desired, requested }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, WatchStoreError> {
    if (Option.isNone(this.maybeLast)) return { changed: 0, failed: [] };
    const { me, threads } = this.maybeLast.value;
    const failed: string[] = [];
    let changed = 0;
    for (const thread of threads.filter((t) => !t.resolved)) {
      for (const reading of readConversation({ posts: this.said({ posts: thread.posts, me }), tag: this.set.tag })) {
        if (reading.kind !== 'comment') continue;
        const { post } = reading;
        const key = this.eventKey(reading);
        const state = yield* desired(key);
        if (state === 'ignore') continue;
        const wanted = state === 'show';
        if (wanted === post.reactions.some((r) => r.user.id === me && emojiOf(r.emoji) === '👀')) continue;
        const maybeConfirm = wanted ? Option.some(requested()) : Option.none();
        const done = yield* Effect.result(Effect.gen(() => this.react({ comment: post.id, reacted: wanted })));
        if (Result.isFailure(done)) failed.push(`👀 could not be ${wanted ? 'added' : 'taken off'}: ${done.failure.reason}`);
        else {
          changed += 1;
          if (Option.isSome(maybeConfirm)) yield* maybeConfirm.value(key, created(post.created_at));
        }
      }
    }
    return { changed, failed };
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const me = yield* this.me();
    const maybeThread = yield* this.findThread(event);
    if (Option.isNone(maybeThread)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: 'the comment is no longer in the file', status: Option.none(), plain: 'the comment is no longer in the file' }));
    return maybeThread.value.posts.map((post) => this.threadPost({ post, me }));
  }

  /** A reply to the thread's top-level comment: Figma takes replies to no other. */
  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { comment } = yield* this.refOf(event);
    const made = yield* this.signedIn(() => this.api.send({ method: 'POST', url: `${ORIGIN}/v1/files/${encodeURIComponent(this.file)}/comments`, body: { message: text, comment_id: comment } }, Comment));
    return { ...THREAD_POST_DEFAULTS, post: made.body.id, author: 'this account', text, url: this.set.link, mine: true };
  }

  /**
   * Figma's API has no way to resolve a comment, so the watch records the thread settled and it stays open in Figma. Read again
   * first: one resolved or gone already is said to be.
   */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const maybeThread = yield* this.findThread(signal);
    if (Option.isNone(maybeThread)) return { settled: 'the comment is gone already' };
    if (maybeThread.value.resolved) return { settled: 'the comment was resolved already' };
    return { settled: `${KEPT_OPEN}: Figma's API has no way to resolve a comment` };
  }

  /** The comment's own thread, but where a person resolved it, since a reply may open it again, or it is gone. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    return Option.flatMap(yield* this.findThread(signal), (thread) => (thread.resolved ? Option.none() : Option.some({ ref: signal.ref, opening: Option.none() })));
  }

  /** Figma posts nothing of its own when a comment is answered. */
  *removeNotices(): Effect.fn.Return<Removed, SourceFailure> {
    return { removed: 0, failed: [] };
  }

  /**
   * Who wrote each post of a thread, for `verdicts.ts`, with the reactions that may decide a plan: only the account's own, by
   * its Figma id, as on pull requests and Confluence pages, since an approval sets an agent to work.
   */
  private said(input: { readonly posts: ReadonlyArray<Comment>; readonly me: string }): ReadonlyArray<Said<Comment>> {
    return input.posts.map((post) => ({
      post, text: post.message,
      role: post.user.id === input.me && isAgents(post.message) ? 'agent' : isOrder({ text: post.message, tag: this.set.tag }) ? 'order' : 'other',
      reactions: post.reactions.filter((r) => r.user.id === input.me).map((r) => ({ emoji: emojiOf(r.emoji), byBot: false })),
    }));
  }

  private conversation(posts: ReadonlyArray<Comment>): ReadonlyArray<{ readonly author: string; readonly text: string }> {
    return posts.filter((p) => !isReceipt(p.message)).map((p) => ({ author: isAgents(p.message) ? 'agent' : p.user.handle, text: p.message }));
  }

  private threadPost({ post, me }: { readonly post: Comment; readonly me: string }): ThreadPost {
    const mine = post.user.id === me;
    return { ...THREAD_POST_DEFAULTS, post: post.id, author: mine ? 'this account' : post.user.handle, text: post.message, url: this.set.link, mine };
  }

  /** The key of the event a reading of the file's comments is. */
  private eventKey(reading: Reading<Comment>): string {
    return keyOf({ of: this.id, id: eventOf(reading) });
  }

  /** Adds or takes off the account's 👀 on a comment. */
  private *react(input: { readonly comment: string; readonly reacted: boolean }): Effect.fn.Return<void, SourceFailure> {
    const url = `${ORIGIN}/v1/files/${encodeURIComponent(this.file)}/comments/${encodeURIComponent(input.comment)}/reactions`;
    if (input.reacted) yield* this.signedIn(() => this.api.send({ method: 'POST', url, body: { emoji: EYES_SHORTCODE } }, Done));
    else yield* this.signedIn(() => this.api.act({ method: 'DELETE', url: `${url}?emoji=${encodeURIComponent(EYES_SHORTCODE)}` }));
  }

  /** The thread an event or signal is in, as the file has it now; none where its top-level comment is gone. */
  private *findThread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<Option.Option<CommentThread>, SourceFailure> {
    const { comment } = yield* this.refOf(event);
    return EffectArray.findFirst(yield* this.threads(), (t) => t.root.id === comment);
  }

  private *threads(): Effect.fn.Return<ReadonlyArray<CommentThread>, SourceFailure> {
    return threadsOf((yield* this.get(`/v1/files/${encodeURIComponent(this.file)}/comments`, Comments)).comments);
  }

  private *get<A>(path: string, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SourceFailure> {
    return (yield* this.signedIn(() => this.api.get(`${ORIGIN}${path}`, schema))).body;
  }

  /** The account the token is for. Figma answers a token it does not take with 403. */
  private *me(): Effect.fn.Return<string, SourceFailure> {
    if (Option.isSome(this.maybeMe)) return this.maybeMe.value;
    const read = yield* Effect.result(Effect.gen(() => this.api.get(`${ORIGIN}/v1/me`, Me)));
    if (Result.isFailure(read)) return yield* Effect.fail(read.failure._tag === 'Refused' && Option.contains(read.failure.status, 403) ? expired(read.failure.reason) : read.failure);
    this.maybeMe = Option.some(read.success.body.id);
    return read.success.body.id;
  }

  /**
   * Makes a call. Figma answers 403 to a token "invalid or expired" as well as to a file this account may not reach
   * (https://developers.figma.com/docs/rest-api/comments-endpoints/): where `GET /v1/me` is refused too, it is the token.
   */
  private *signedIn<A>(call: () => Effect.fn.Return<A, SourceFailure>): Effect.fn.Return<A, SourceFailure> {
    const made = yield* Effect.result(Effect.gen(call));
    if (Result.isSuccess(made)) return made.success;
    if (made.failure._tag !== 'Refused' || !Option.contains(made.failure.status, 403)) return yield* Effect.fail(made.failure);
    const me = yield* Effect.result(Effect.gen(() => this.api.get(`${ORIGIN}/v1/me`, Me)));
    if (Result.isFailure(me) && me.failure._tag === 'Refused' && Option.contains(me.failure.status, 403)) return yield* Effect.fail(expired(made.failure.reason));
    return yield* Effect.fail(made.failure);
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<(typeof Ref)['Type']> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  private place(maybeName: Option.Option<string>): NamedPlace {
    return { id: this.file, kind: 'figma', name: Option.getOrNull(maybeName), link: this.set.link, missing: noneString, entries: [] };
  }
}
