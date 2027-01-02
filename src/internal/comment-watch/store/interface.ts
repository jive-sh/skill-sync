/** WHAT THE WATCH KEEPS: what it has found, where each source's next listing starts, what was delivered, and each post with what became of it. */
import { Data, Option, type Effect } from 'effect';
import type { ICommentSource, Listed, Listing, SettleSignal, SourceEvent, SuggestedTitle, Target } from '../source/interface';
import type { SqliteImages } from './images';
import type { ImagePlacement } from '../images';
import type { WorkerReport } from '../worker';
import type { Assignment } from '../dispatch/experiment';
import type { Run } from './dispatch';
import type { Delivery } from '../t3';
import type { KeptPlace } from '../watching';

/**
 * How long after a post is tried the conversation is taken to show whether it landed. Its answer can be lost and the next
 * run start at once, before the service's reads have caught up with its writes: read then, it would say it did not.
 */
export const THREAD_SHOWS_A_POST_AFTER_SECONDS = 60;

export class WatchStoreError extends Data.TaggedError('WatchStoreError')<{ readonly reason: string; readonly imageRefusal: Option.Option<string> }> {}
/** Different words of a reply kind the comment already has: they are not posted, and `plain` says so to the agent, naming that reply. */
export class ReplyKindTaken extends Data.TaggedError('ReplyKindTaken')<{ readonly plain: string }> {}

/**
 * Why something found is or is not queued: it is for an agent; it was there before its place was watched; an agent wrote it;
 * it is a person's comment in a discussion already settled, which the watch answers itself and no agent sees.
 */
export type Found = 'queued' | 'before' | 'agent' | 'settled';

/** What was found, without the request text held separately until the reply lands. */
export type KnownEvent = Pick<SourceEvent, 'key' | 'kind' | 'post' | 'target' | 'ref' | 'url' | 'opening' | 'acknowledgementLine'> & { readonly source: string };

export type ReminderSources = ReadonlyArray<Pick<ICommentSource, 'id' | 'acceptsReminder'>>;

/**
 * A post an agent hands over: a reply in a conversation, the acknowledgement of an approved plan, or an update on an
 * approved plan's work (`progress.ts`), which answers nothing. Or one of the watch's own: a notice that a reply is late, or
 * the fixed reply to a comment in a discussion already settled.
 */
export type Purpose = 'reply' | 'acknowledgement' | 'progress' | 'delay' | 'settled';
/**
 * What an update on an approved plan's work is (`progress.ts`): a check-in its owning parent reported, the check-in for a
 * parent that gave no update in time, or a Blocked post.
 */
export type UpdateKind = 'check-in' | 'no update' | 'blocked';
export interface CommentRead {
  readonly key: string;
  readonly messageAt: number;
  readonly eyesAt: number;
}

/** How long a reply took, in seconds: Read, Waiting, Agentic and posting add up to Total. */
export interface ReplyDurations {
  /** From the comment to 👀, or from detecting a reaction or approval to the first dispatch. None if either time is missing. */
  readonly maybeRead: Option.Option<number>;
  /** Time no agent was working on it: after Read, up to each request to an agent. */
  readonly waiting: number;
  /** Every draft an agent wrote for it, those sent back included: the time leading up to each. */
  readonly agentic: number;
  /** From the reply's own draft to sending it: its style check and posting. */
  readonly posting: number;
  /** From the comment or the detection of a reaction or approval to sending the reply. */
  readonly total: number;
}

/**
 * What a reply's footer shows, frozen at its first send so a retry posts the same words. A reply first tried before 0.31.10
 * keeps its three lines. A reply first tried from 0.31.10 through 0.31.21 has durations but no saved footer assignment.
 * The model is the one its agent's words named; none for words handed over before 0.51.0, whose footer has no Model line.
 */
export type ReplyTiming =
  | { readonly maybeAssignment: Option.Option<Assignment>; readonly maybeModel: Option.Option<string>; readonly durations: ReplyDurations }
  | { readonly threeLines: { readonly maybeRead: Option.Option<number>; readonly maybeAgentic: Option.Option<number>; readonly maybeTotal: Option.Option<number> } };

/** One confirmed message of a split reply. Its words stay only in the held draft. */
export interface PartReceipt {
  readonly post: string;
  readonly url: string;
}

export interface Post {
  readonly id: string;
  readonly overlongTitleWords: Option.Option<number>;
  /** Whether its agent's words named no model in their last line, so Check style sends them back. */
  readonly missingModel: boolean;
  readonly event: KnownEvent;
  readonly purpose: Purpose;
  readonly text: string;
  /** Whether a try of it is so recent that its conversation may not show it yet. */
  readonly mayHaveJustLanded: boolean;
  /** The posts of the same words already there before its first try, so none of them is taken for it; none before a try. */
  readonly thereBefore: Option.Option<ReadonlyArray<string>>;
  readonly posted: Option.Option<{ readonly post: string; readonly url: string }>;
  readonly refused: Option.Option<string>;
  /** What Check style decided of it; none before it is checked. */
  readonly style: Option.Option<Style>;
  /** What it is where its words are the watch's own, which Check style never judges: the start message, or a check-in for a parent that gave no update. */
  readonly fixed: Option.Option<string>;
  /** Whether this is an agent reply or progress update eligible for a timing footer. */
  readonly timed: boolean;
}

/** What Check style decided of a reply: it may be posted, it goes back to drafting, or an older release refused it after two corrections. */
export type StyleVerdict = 'passes' | 'sent back' | 'not posted';
export interface Style {
  readonly verdict: StyleVerdict;
  /** Why it fails the style guide; none where it passes. */
  readonly reasons: ReadonlyArray<string>;
}

/** A draft Check style sent back, for the thread that drafted it to be told. */
export interface SentBack {
  readonly original: Option.Option<string>;
  readonly owner: Option.Option<string>;
  readonly post: string;
  readonly event: KnownEvent;
  /** The agent's words as posted, 🤖: and any opening included. */
  readonly draft: string;
  readonly reasons: ReadonlyArray<string>;
  /** The update on an approved plan's work it is, which its parent redrafts as a worker report's "progress" or "blocked"; none for a reply. */
  readonly update: Option.Option<Exclude<UpdateKind, 'no update'>>;
}

type Taken = Pick<ICommentSource, 'id' | 'settings'>;

/** A settle signal as the watch keeps it, with the source that gave it. */
export interface KeptSignal extends SettleSignal {
  readonly source: string;
  /** Its source has confirmed a change towards settling the discussion already (`ISettlements.advance`). */
  readonly begun: boolean;
}

/** What the watch says in a discussion about settling it: that it is being resolved, or which permission is missing. */
export type SettlementNotice = 'resolving' | 'missing permission';

/** A notice about settling a discussion: its last try, with the posts of the same words there before it, and what became of it. */
export interface KeptNotice {
  readonly maybeTried: Option.Option<{ readonly thereBefore: ReadonlyArray<string>; readonly at: number }>;
  readonly maybePosted: Option.Option<{ readonly post: string; readonly url: string }>;
  readonly maybeRefused: Option.Option<string>;
}

interface NoticeOf { readonly key: string; readonly notice: SettlementNotice }

export interface ISettlements {
  /** What became so far of a notice about a signal. That its discussion is being resolved is said once until a request opens it again (`reopen`), whatever signals it gets and however often it is settled. */
  noticeOf(input: NoticeOf): Effect.fn.Return<KeptNotice, WatchStoreError>;
  /** Kept before a notice is sent, so one whose answer is lost is found again instead of posted twice. */
  recordNoticeTried(input: NoticeOf & { readonly thereBefore: ReadonlyArray<string>; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  /** The last try of a notice certainly posted nothing. */
  recordNoticeNotPosted(input: NoticeOf): Effect.fn.Return<void, WatchStoreError>;
  recordNoticePosted(input: NoticeOf & { readonly post: string; readonly url: string }): Effect.fn.Return<void, WatchStoreError>;
  /** The service will not take a notice: it is never tried again. */
  recordNoticeRefused(input: NoticeOf & { readonly why: string }): Effect.fn.Return<void, WatchStoreError>;
  /**
   * What became of an earlier signal of the discussion that was left open for a missing permission after this one was found:
   * its notice answers both. None for a signal found since, which tries again.
   */
  leftOpenWith(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /** Unfinished signals, oldest first. Providing the watch clock excludes signals still waiting. */
  pending(now: Option.Option<number>): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** Recheck the due time on replay, even when a previous run picked this key before the wait began. */
  get(key: string, now: Option.Option<number>): Effect.fn.Return<Option.Option<KeptSignal>, WatchStoreError>;
  /** The outcome of the signal that settled the discussion, excluding this signal's own pending work; none where none did. */
  settledBy(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /**
   * Whether a source's discussion is settled: a person's signal settled it, or was taken and is not acted on yet, since a
   * signal always wins. Runs inside the transaction that takes a listing, after its signals are taken.
   */
  isSettled(input: { readonly source: string; readonly discussion: string }): Effect.fn.Return<boolean, WatchStoreError>;
  /** Whether the discussion of the event found as `key` is settled, as `isSettled` says. */
  isInSettledDiscussion(key: string): Effect.fn.Return<boolean, WatchStoreError>;
  /**
   * Whether a person's resolve (`resolveSignalKey`) settles the discussion of the event found as `key`, read with the event or
   * after it: the person resolved it with the event's comment in front of them, and a reply there would open it again.
   */
  isResolvedSince(key: string): Effect.fn.Return<boolean, WatchStoreError>;
  /** Whether the discussion of the event found as `key` has a signal to settle it that is not acted on yet. */
  isSettling(key: string): Effect.fn.Return<boolean, WatchStoreError>;
  /**
   * Queues the signal that settled a discussion again, with what its source needs to settle it as a listing shows it now, since
   * its place still has it open. Whether it was queued now: not where the discussion is not settled, or is being settled.
   */
  settleStillOpen(input: { readonly source: string; readonly discussion: string; readonly ref: string }): Effect.fn.Return<boolean, WatchStoreError>;
  /**
   * Opens a settled discussion again for the request found as `request`: every signal that settles it, one not acted on yet
   * included, settles it no more, and only a new one does. Runs inside the transaction that takes a listing.
   */
  reopen(input: { readonly source: string; readonly discussion: string; readonly request: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  /** Keeps a confirmed change towards settling, which reserves the discussion for this signal even while its next write waits. */
  advance(input: { readonly signal: KeptSignal; readonly ref: string; readonly outcome: string; readonly resumeAt: Option.Option<number> }): Effect.fn.Return<boolean, WatchStoreError>;
  /** Ends a signal with what became of it. One that settled its discussion is the one signal that does, and stays so whatever a later try of it does, until a request opens the discussion again. */
  finish(input: { readonly key: string; readonly outcome: string; readonly settled: boolean; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
}

export interface IThreadTitles {
  pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  get(id: string): Effect.fn.Return<Option.Option<SuggestedTitle>, WatchStoreError>;
  /** Ends a suggestion with what became of it. One applied is the conversation's title the watch gave it from then on. */
  finish(input: { id: string; outcome: string; applied: boolean; at: number }): Effect.fn.Return<void, WatchStoreError>;
}

/** What a comment gave skill refinement: feedback it gave explicitly, or words that answer the agent's pending plan. */
export type FeedbackGiven =
  | { readonly kind: 'explicit'; readonly feedback: string }
  | {
    readonly kind: 'plan refinement';
    readonly comment: string;
    readonly plan: string;
    /** What Find lesson found in the comment: nothing yet, no reusable lesson, or the lesson. */
    readonly lesson: { readonly state: 'not looked for' } | { readonly state: 'none' } | { readonly state: 'found'; readonly text: string };
  };

/** A source comment whose feedback is not handed over yet, with when it was found (unix seconds), which names its intake item. */
export interface FeedbackToHandOver {
  readonly key: string;
  readonly foundAt: number;
  readonly given: FeedbackGiven;
}

export interface IFeedback {
  pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  get(key: string): Effect.fn.Return<Option.Option<FeedbackToHandOver>, WatchStoreError>;
  /** Records what Find lesson found, once: a later call for the same comment changes nothing. */
  recordLesson(input: { readonly key: string; readonly lesson: Option.Option<string> }): Effect.fn.Return<void, WatchStoreError>;
  /** Ends a comment's hand-over: the intake item it went in as, or none, and why. */
  finish(input: { readonly key: string; readonly item: Option.Option<string>; readonly outcome: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
}

/**
 * What is due for an approved plan's hourly check-in (`progress.ts`): asking its owning parent for a progress report of its
 * attempt, or, where that report did not come in time, the check-in that says the parent gave no update.
 */
export interface ProgressDue {
  readonly due: 'ask' | 'fall back';
  readonly attempt: number;
}

export interface IProgressUpdates {
  /**
   * The approved plans due their hourly check-in now, by approval key, the one due longest first: a plan whose worker has been
   * claimed and still runs or waits, an hour after its Claim or its last update; or one whose request had no report in time.
   */
  pending(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** What is due for one plan now; none where nothing is. */
  due(input: { readonly key: string; readonly now: number }): Effect.fn.Return<Option.Option<ProgressDue>, WatchStoreError>;
  /** No update is asked for an attempt from now on: its place is no longer watched. Once; a later call changes nothing. */
  stop(input: { readonly key: string; readonly attempt: number; readonly now: number }): Effect.fn.Return<void, WatchStoreError>;
  /** Asks for updates again on the plan's latest attempt, whose place is watched again. Whether they were stopped. */
  resume(key: string): Effect.fn.Return<boolean, WatchStoreError>;
}

export interface TakePickup {
  readonly id: Option.Option<string>;
  readonly key: Option.Option<string>;
  readonly platform: string;
  readonly fallback: boolean;
}

export const ADD_POST_DEFAULTS = {
  threadTitle: Option.none<string>(),
  images: Option.none<ReadonlyArray<ImagePlacement>>(),
  statedModel: Option.none<Option.Option<string>>(),
} as const;

export interface ICommentStore {
  /** What was handed over for each request in a conversation the source just listed that an agent is to answer. */
  threadRequests(source: string, conversation: string): Effect.fn.Return<readonly ThreadRequest[], WatchStoreError>;
  /** Whether nothing the watch keeps would get the request its answer: no worker, draft, reminder or earlier report request. */
  lacksReportRequest(request: ThreadRequest): Effect.fn.Return<boolean, WatchStoreError>;
  /** Has the request's owner asked for the missing report, once. Whether it was queued now. */
  requestReport(request: ThreadRequest, text: string, at: number): Effect.fn.Return<boolean, WatchStoreError>;
  /** Puts an approval whose handoff was withdrawn before it was sent back among what is to deliver. Whether it was now. */
  deliverAgain(request: ThreadRequest, text: string): Effect.fn.Return<boolean, WatchStoreError>;
  readonly images: SqliteImages;
  readonly dispatch: {
    /** The persisted conversation route. Default worker decisions have no drafting assignment. */
    assignmentFor(key: string): Effect.fn.Return<Option.Option<Assignment>, WatchStoreError>;
    original(delivery: string): Effect.fn.Return<Option.Option<Run>, WatchStoreError>;
    refuseDraft(input: { readonly delivery: string; readonly key: string; readonly reason: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  };
  readonly titles: IThreadTitles;
  readonly settlements: ISettlements;
  readonly feedback: IFeedback;
  readonly progress: IProgressUpdates;
  /** Each unanswered delivery stays eligible until the watch receives an actionable response. */
  remindersDue(now: number, sources: ReminderSources): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  remind(input: { readonly key: string; readonly now: number; readonly tag: Option.Option<string>; readonly sources: ReminderSources }): Effect.fn.Return<Option.Option<{ readonly delivery: string; readonly target: string }>, WatchStoreError>;
  cancelObsoleteReminder(input: { readonly id: string; readonly now: number; readonly sources: ReminderSources }): Effect.fn.Return<boolean, WatchStoreError>;
  /** Recheck silence and current source eligibility immediately before posting the one-time notice. */
  delayNotice(key: string, sources: ReminderSources): Effect.fn.Return<'post' | 'wait' | 'obsolete', WatchStoreError>;
  cursorOf(source: string): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /**
   * Takes a listing: each event not found before is kept with why it is or is not queued, and the cursor moves, all at once
   * or not at all. Gives the events it queued.
   */
  take(input: { readonly source: string; readonly listing: Listing; readonly pickup: Option.Option<TakePickup>; readonly classify: (listed: Listed) => Effect.fn.Return<Found, WatchStoreError>; readonly tag: Option.Option<string>; readonly at: number }): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  processed(id: string): Effect.fn.Return<boolean, WatchStoreError>;
  known(key: string): Effect.fn.Return<boolean, WatchStoreError>;
  claimReceipt(input: { source: string; thread: string; at: number; windowMs: number }): Effect.fn.Return<boolean, WatchStoreError>;
  releaseReceipt(source: string, thread: string): Effect.fn.Return<void, WatchStoreError>;
  earlyRead(read: CommentRead): Effect.fn.Return<void, WatchStoreError>;
  recordRead(read: CommentRead): Effect.fn.Return<void, WatchStoreError>;
  /** A source's listing failed: `why` for a record, `plain` for a person. Gives whether it had been working until now. */
  listingFailed(input: { readonly source: Taken; readonly why: string; readonly plain: string; readonly at: number }): Effect.fn.Return<boolean, WatchStoreError>;
  /** A source's places as its reads have found them; every entry its settings name is in one. */
  watched(source: Taken): Effect.fn.Return<ReadonlyArray<KeptPlace>, WatchStoreError>;
  event(key: string): Effect.fn.Return<Option.Option<KnownEvent>, WatchStoreError>;

  /** The targets with something to deliver, oldest first, each by a key of its own; as `undelivered` and `sentBack` have it. */
  toDeliver(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A target's queued events in no delivery yet, oldest first, with the source each is from. An approval whose acknowledgement was refused is in none. */
  undelivered(target: string, delivery: Option.Option<string>): Effect.fn.Return<ReadonlyArray<{ readonly source: string; readonly event: SourceEvent }>, WatchStoreError>;
  /**
   * A queued comment or approval whose discussion was settled after it was found, in `delivery` (none where it is in none):
   * the watch answers it with its fixed reply as if it had been found then. Once: whether it was answered so now.
   */
  answerSettled(input: { readonly event: Pick<SourceEvent, 'key' | 'opening'>; readonly delivery: Option.Option<string>; readonly tag: string; readonly at: number }): Effect.fn.Return<boolean, WatchStoreError>;
  /** A target's drafts sent back and in no delivery yet, oldest first. */
  sentBack(target: string, delivery: Option.Option<string>): Effect.fn.Return<ReadonlyArray<SentBack>, WatchStoreError>;
  /** Original events behind a prepared delivery, including redrafts and worker recovery. */
  deliveryEvents(id: string): Effect.fn.Return<ReadonlyArray<KnownEvent & { withdrawn: boolean }>, WatchStoreError>;
  withdraw(input: { id: string; keys: ReadonlyArray<string>; whole: boolean; at: number }): Effect.fn.Return<void, WatchStoreError>;
  /** Puts events and sent-back drafts in one delivery, which is theirs from then on, whole or not at all. */
  prepare(input: { readonly queue: Option.Option<string>; readonly target: Target; readonly events: ReadonlyArray<string>; readonly sentBack: ReadonlyArray<string>; readonly message: string; readonly at: number }): Effect.fn.Return<Delivery, WatchStoreError>;
  /** A target's delivery that was prepared and has not been told, however often it was tried. */
  untold(target: string): Effect.fn.Return<Option.Option<Delivery>, WatchStoreError>;
  recordDispatch(input: { readonly id: string; readonly at: number; readonly exclusive: boolean }): Effect.fn.Return<void, WatchStoreError>;
  recordTold(input: { readonly id: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;

  /**
   * Fence worker callbacks and save their post or recovery delivery in the same transaction. An approval gets one
   * completion reply: the same verified words again give it, and other words are refused, naming it. A worker turn that
   * ends with no Done, such as one a Blocked post ends, leaves the attempt open: a later turn in the same child reopens it.
   */
  reportWorker(input: { readonly key: string; readonly report: WorkerReport; readonly tag: string; readonly at: number }):
    Effect.fn.Return<{ readonly id: string } | { readonly refused: string } | { readonly waiting: string }, WatchStoreError>;
  /**
   * Asks an approved plan's owning parent for the hour's progress report, where it is due: keeps the request and queues its
   * delivery for the plan's target, whose key it gives, together or not at all. None where nothing is due any more.
   */
  askForProgress(input: { readonly key: string; readonly now: number }): Effect.fn.Return<Option.Option<{ readonly delivery: string; readonly target: string }>, WatchStoreError>;
  /**
   * Keeps the check-in that says the parent gave no update, as the hour's check-in of a plan whose request had no report in time, and closes the request,
   * together. None where a report, or the end of the work, closed it first.
   */
  fallBackProgress(input: { readonly key: string; readonly tag: string; readonly now: number }): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /**
   * Keeps a post to be made. The same words again change nothing and give the same id. A comment keeps one reply of each
   * kind, an answer, a plan and an addendum (a reaction, one reply of any kind), from whichever agent hands it over first:
   * different words of a kind it already has fail with `ReplyKindTaken`.
   */
  addPost(input: {
    readonly key: string; readonly purpose: 'reply' | 'acknowledgement'; readonly text: string; readonly at: number;
    readonly threadTitle: Option.Option<string>;
    readonly images: Option.Option<ReadonlyArray<ImagePlacement>>;
    /** Outer none where model naming does not apply; inner none where an agent's words named no model; inner some for the named model. */
    readonly statedModel: Option.Option<Option.Option<string>>;
  }): Effect.fn.Return<string, WatchStoreError | ReplyKindTaken>;
  post(input: { readonly id: string; readonly now: number }): Effect.fn.Return<Post, WatchStoreError>;
  /** Freeze the timestamps on the first send. Retries use the same values, even if 👀 has since appeared. */
  replyTiming(input: { readonly id: string; readonly at: number }): Effect.fn.Return<Option.Option<ReplyTiming>, WatchStoreError>;
  confirmedParts(id: string): Effect.fn.Return<ReadonlyArray<PartReceipt>, WatchStoreError>;
  recordPart(input: { readonly id: string; readonly part: number; readonly receipt: PartReceipt }): Effect.fn.Return<void, WatchStoreError>;
  /** The replies to make now, oldest first: not made or refused, and not tried so lately that it may have landed. */
  toPost(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A post is about to be made: recorded before it is, so a run cut off there is known to have tried. */
  recordPosting(input: { readonly id: string; readonly thereBefore: ReadonlyArray<string>; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  /** It was not made: the service answered that it would not. */
  recordNotPosted(id: string): Effect.fn.Return<void, WatchStoreError>;
  recordPosted(input: { readonly id: string; readonly post: string; readonly url: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  /**
   * Records what Check style decided of a reply, once. One sent back leaves the posts to make and waits to be delivered;
   * one not posted is refused with why.
   */
  recordStyle(input: { readonly id: string; readonly style: Style; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  /**
   * How many drafts Check style has sent back of what the post `id` is a draft of: every draft of its event's replies, or of
   * one update, the hour's check-in or the Blocked post of the worker turn that ended, so each update has its own sends back.
   */
  sentBackCount(id: string): Effect.fn.Return<number, WatchStoreError>;
  /** It never will be made: the service, or the protocol, won't have it. */
  recordRefused(input: { readonly id: string; readonly why: string }): Effect.fn.Return<void, WatchStoreError>;
  /** Whether a post of a source is one this machine made, whatever its text says now. */
  postedHere(input: { readonly source: string; readonly post: string }): Effect.fn.Return<boolean, WatchStoreError>;
  /** Whether an event is one to answer. */
  isQueued(key: string): Effect.fn.Return<boolean, WatchStoreError>;
  /** Whether an event is a comment in a discussion already settled, which the watch answered itself. */
  isOnSettledThread(key: string): Effect.fn.Return<boolean, WatchStoreError>;
  /** Whether a reply to an event has been posted. */
  isAnswered(key: string): Effect.fn.Return<boolean, WatchStoreError>;
  /** Queued comments with no posted reply, including those already delivered. */
  unansweredComments(source: string): Effect.fn.Return<ReadonlyArray<Pick<SourceEvent, 'ref'>>, WatchStoreError>;
  /** Whether the newest of what was queued in an event's conversation is a rejected plan: they have said nothing since. */
  standsRejected(key: string): Effect.fn.Return<boolean, WatchStoreError>;
}

export interface ThreadRequest {
  readonly conversation: string;
  readonly event: KnownEvent;
  readonly delivery: string;
  readonly assignment: Assignment;
  /** Its delivery reached the agent; it was withdrawn after it did; or it was withdrawn before it was ever sent. */
  readonly handedOver: 'told' | 'withdrawn' | 'never sent';
  /** A reply to it is kept, whatever became of that reply. */
  readonly replied: boolean;
  /** For an approval: its start message is kept, posted or not. */
  readonly startMessageKept: boolean;
  /** For an approval: no check-in is asked for its latest attempt any more (`IProgressUpdates.stop`). */
  readonly checkInsStopped: boolean;
}
