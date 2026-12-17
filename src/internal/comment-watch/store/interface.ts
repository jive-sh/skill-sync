/** WHAT THE WATCH KEEPS: what it has found, where each source's next listing starts, what was delivered, and each post with what became of it. */
import { Data, type Effect, type Option } from 'effect';
import type { ICommentSource, Listed, Listing, SettleSignal, SourceEvent, SuggestedTitle, Target } from '../source/interface';
import type { WorkerReport } from '../worker';
import type { Run } from './dispatch';
import type { Delivery } from '../t3';
import type { KeptPlace } from '../watching';

/**
 * How long after a post is tried the conversation is taken to show whether it landed. Its answer can be lost and the next
 * run start at once, before the service's reads have caught up with its writes: read then, it would say it did not.
 */
export const THREAD_SHOWS_A_POST_AFTER_SECONDS = 60;

export class WatchStoreError extends Data.TaggedError('WatchStoreError')<{ readonly reason: string }> {}
/** Different words of a reply kind the comment already has: they are not posted, and `plain` says so to the agent, naming that reply. */
export class ReplyKindTaken extends Data.TaggedError('ReplyKindTaken')<{ readonly plain: string }> {}

/** Why something found is or is not queued: it is for an agent; it was there before its place was watched; an agent wrote it. */
export type Found = 'queued' | 'before' | 'agent';

/** What was found, without its words: those are held only until it is delivered. */
export type KnownEvent = Pick<SourceEvent, 'key' | 'kind' | 'post' | 'target' | 'ref' | 'url' | 'opening' | 'acknowledgementLine'> & { readonly source: string };

/**
 * A post made in a conversation: a reply an agent hands over, the acknowledgement of an approved plan, or the note that no agent
 * replied to a comment after every try (`tries.ts`). Only a reply answers a comment.
 */
export type Purpose = 'reply' | 'acknowledgement' | 'note';

/** A comment still open under the rule for handing it over again: its words, and how many tries it has had. */
export interface OpenComment {
  readonly event: SourceEvent;
  readonly tries: number;
}
export interface CommentRead {
  readonly key: string;
  readonly messageAt: number;
  readonly eyesAt: number;
}

/** How long a reply took, in seconds: Read, Waiting, Agentic and posting add up to Total. */
export interface ReplyDurations {
  /** From the comment to 👀 on it, or from reading an approval to starting its work; none where the comment's time or 👀 is unknown. */
  readonly maybeRead: Option.Option<number>;
  /** Time no agent was working on it: after Read, up to each request to an agent. */
  readonly waiting: number;
  /** Every draft an agent wrote for it, those sent back included: the time leading up to each. */
  readonly agentic: number;
  /** From the reply's own draft to sending it: its style check and posting. */
  readonly posting: number;
  /** From the comment, or the reading of an approval, to sending the reply. */
  readonly total: number;
}

/**
 * What a reply's footer shows, frozen at its first send so a retry posts the same words. A reply first tried before 0.31.10
 * keeps the three lines it was tried with, Read, Agentic and Total, each `unknown` where it was.
 */
export type ReplyTiming =
  | { readonly durations: ReplyDurations }
  | { readonly threeLines: { readonly maybeRead: Option.Option<number>; readonly maybeAgentic: Option.Option<number>; readonly maybeTotal: Option.Option<number> } };

/** One confirmed message of a split reply. Its words stay only in the held draft. */
export interface PartReceipt {
  readonly post: string;
  readonly url: string;
}

export interface Post {
  readonly id: string;
  readonly overlongTitleWords?: number;
  readonly event: KnownEvent;
  readonly purpose: Purpose;
  readonly text: string;
  /** Whether a try of it is so recent that its conversation may not show it yet. */
  readonly mayHaveJustLanded: boolean;
  /** The posts of the same words already there before its first try, so none of them is taken for it; none before a try. */
  readonly thereBefore: ReadonlyArray<string> | null;
  readonly posted: Option.Option<{ readonly post: string; readonly url: string }>;
  readonly refused: string | null;
  /** What Check style decided of it; none before it is checked. */
  readonly style: Style | null;
}

/** What Check style decided of a reply: it may be posted, it goes back to drafting, or, sent back too often, it is not posted. */
export type StyleVerdict = 'passes' | 'sent back' | 'not posted';
export interface Style {
  readonly verdict: StyleVerdict;
  /** Why it fails the style guide; none where it passes. */
  readonly reasons: ReadonlyArray<string>;
}

/** A draft Check style sent back, for the thread that drafted it to be told. */
export interface SentBack {
  readonly owner?: string;
  readonly post: string;
  readonly event: KnownEvent;
  /** The agent's words as posted, 🤖: and any opening included. */
  readonly draft: string;
  readonly reasons: ReadonlyArray<string>;
}

type Taken = Pick<ICommentSource, 'id' | 'settings'>;

/** A settle signal as the watch keeps it: with the source that gave it. */
export interface KeptSignal extends SettleSignal {
  readonly source: string;
}

export interface ISettlements {
  /** The signals not yet acted on, oldest first, by key. */
  pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A signal not yet acted on; none once it is. */
  get(key: string): Effect.fn.Return<Option.Option<KeptSignal>, WatchStoreError>;
  /** What settled the signal's discussion already; none while it is not settled. */
  settledBy(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /** Why the watch's own records keep the discussion open: an event in its conversation that wants a reply and has none; none where every one has one. */
  unfinished(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /** Ends a signal with what became of it, once; one that settled its discussion is the one signal that ever does. */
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

export interface ICommentStore {
  readonly dispatch: {
    original(delivery: string): Effect.fn.Return<Option.Option<Run>, WatchStoreError>;
  };
  readonly titles: IThreadTitles;
  readonly settlements: ISettlements;
  readonly feedback: IFeedback;
  cursorOf(source: string): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /**
   * Takes a listing: each event not found before is kept with why it is or is not queued, and the cursor moves, all at once
   * or not at all. Gives the events it queued.
   */
  take(input: { readonly source: string; readonly listing: Listing; readonly classify: (listed: Listed) => Found; readonly at: number }): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** Takes what the hourly sweep found: each event not found before is kept as `take` keeps it, with no cursor moved. Gives the events it queued. */
  takeMissed(input: { readonly source: string; readonly events: ReadonlyArray<Listed>; readonly classify: (listed: Listed) => Found; readonly at: number }): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  recordRead(read: CommentRead): Effect.fn.Return<void, WatchStoreError>;
  /** A source's listing failed: `why` for a record, `plain` for a person. Gives whether it had been working until now. */
  listingFailed(input: { readonly source: Taken; readonly why: string; readonly plain: string; readonly at: number }): Effect.fn.Return<boolean, WatchStoreError>;
  /** A source's places as its reads have found them; every entry its settings name is in one. */
  watched(source: Taken): Effect.fn.Return<ReadonlyArray<KeptPlace>, WatchStoreError>;
  event(key: string): Effect.fn.Return<Option.Option<KnownEvent>, WatchStoreError>;

  /** The targets with something to deliver, oldest first, each by a key of its own; as `undelivered` and `sentBack` have it. */
  toDeliver(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A target's queued events in no delivery yet, oldest first, with the source each is from. An approval whose acknowledgement was refused is in none. */
  undelivered(target: string, delivery?: string): Effect.fn.Return<ReadonlyArray<{ readonly source: string; readonly event: SourceEvent }>, WatchStoreError>;
  /** A target's drafts sent back and in no delivery yet, oldest first. */
  sentBack(target: string, delivery?: string): Effect.fn.Return<ReadonlyArray<SentBack>, WatchStoreError>;
  /** Original events behind a prepared delivery, including redrafts and worker recovery. */
  deliveryEvents(id: string): Effect.fn.Return<ReadonlyArray<KnownEvent & { withdrawn: boolean }>, WatchStoreError>;
  withdraw(input: { id: string; keys: ReadonlyArray<string>; whole: boolean; at: number }): Effect.fn.Return<void, WatchStoreError>;
  /** Puts events and sent-back drafts in one delivery, which is theirs from then on, whole or not at all. */
  prepare(input: { readonly queue?: string; readonly target: Target; readonly events: ReadonlyArray<string>; readonly sentBack: ReadonlyArray<string>; readonly message: string; readonly at: number }): Effect.fn.Return<Delivery, WatchStoreError>;
  /** A target's delivery that was prepared and has not been told, however often it was tried. */
  untold(target: string): Effect.fn.Return<Option.Option<Delivery>, WatchStoreError>;
  recordDispatch(input: { readonly id: string; readonly at: number; readonly exclusive?: boolean }): Effect.fn.Return<void, WatchStoreError>;
  /**
   * A delivery was told. Each comment it handed over the first time that the rule for trying again covers (`tries.ts`) has its
   * first try, and its words are kept until a reply to it is posted or its note is queued; every other word in it goes.
   */
  recordTold(input: { readonly id: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;

  /**
   * The comments to hand over again or to note at `now`, oldest first: open, with the newest request for a draft told at least
   * `TRY_UNANSWERED_AFTER_SECONDS` ago and no draft since.
   */
  toHandOverAgain(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A comment's words and tries while it is open; none once a reply to it is posted, its note is queued or it is withdrawn. */
  openComment(key: string): Effect.fn.Return<Option.Option<OpenComment>, WatchStoreError>;
  /**
   * Prepares a comment's next try, a delivery of its own that is told like any other, where the comment is still due at `at`:
   * the delivery's id, the same for the same try again; none where it is due no longer.
   */
  handOverAgain(input: { readonly key: string; readonly try: number; readonly message: string; readonly at: number }): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /** Keeps the note that no agent replied, as a post to be made, where the comment is still due at `at`, and lets its words go. */
  noteNoReply(input: { readonly key: string; readonly text: string; readonly at: number }): Effect.fn.Return<Option.Option<string>, WatchStoreError>;

  /**
   * Fence worker callbacks and save their post or recovery delivery in the same transaction. An approval gets one
   * completion reply: the same verified words again give it, and other words are refused, naming it.
   */
  reportWorker(input: { readonly key: string; readonly report: WorkerReport; readonly tag: string; readonly at: number }):
    Effect.fn.Return<{ readonly id: string } | { readonly refused: string } | { readonly waiting: string }, WatchStoreError>;
  /**
   * Keeps a post to be made. The same words again change nothing and give the same id. A comment keeps one reply of each
   * kind, an answer, a plan and an addendum (a reaction, one reply of any kind), from whichever agent hands it over first:
   * different words of a kind it already has fail with `ReplyKindTaken`.
   */
  addPost(input: { readonly key: string; readonly purpose: Exclude<Purpose, 'note'>; readonly text: string; readonly at: number; readonly threadTitle?: string }): Effect.fn.Return<string, WatchStoreError | ReplyKindTaken>;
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
  /** How many drafts of replies to an event Check style has sent back. */
  sentBackCount(key: string): Effect.fn.Return<number, WatchStoreError>;
  /** It never will be made: the service, or the protocol, won't have it. */
  recordRefused(input: { readonly id: string; readonly why: string }): Effect.fn.Return<void, WatchStoreError>;
  /** Whether a post of a source is one this machine made, whatever its text says now. */
  postedHere(input: { readonly source: string; readonly post: string }): boolean;
  /** Whether an event is one to answer. */
  isQueued(key: string): boolean;
  /** Whether an event was found before, queued or not. */
  isKnown(key: string): boolean;
  /** Whether a reply to an event has been posted. */
  isAnswered(key: string): boolean;
  /** Queued comments with no posted reply, including those already delivered. */
  unansweredComments(source: string): ReadonlyArray<Pick<SourceEvent, 'ref'>>;
  /** Whether the newest of what was queued in an event's conversation is a rejected plan: they have said nothing since. */
  standsRejected(key: string): boolean;
}
