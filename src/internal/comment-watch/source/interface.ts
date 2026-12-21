/**
 * A PLACE COMMENTS ARE LEFT, WHATEVER SYSTEM HOLDS IT: a Google Doc's tabs, a repository's pull requests. The workflow knows
 * only this; each kind of place is one implementation of it, in a folder of its own.
 */
import { Data, Option, Schema, type Effect } from 'effect';
import type { ImageProvider, UploadedImage } from '../images';
import type { TrackedImage } from '../store/images';
import type { Pickup } from '../notice';
import { explicitFeedbackOf } from '../protocol';
import type { WatchStoreError } from '../store/interface';
import type { NamedPlace } from '../watching';

/** Who answers: the one T3 thread of a pull request, or the command thread of a T3 project. */
export const Target = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('pull request'), url: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('project'), id: Schema.String, partition: Schema.optionalKey(Schema.String) }),
]);
export type Target = typeof Target.Type;

export const EventKind = Schema.Literals(['comment', 'review', 'line comment', 'reaction', 'plan approved', 'plan rejected']);
export type EventKind = typeof EventKind.Type;
/** Whether an event is something to answer, and not a verdict on a plan. */
export const isOrderKind = (kind: EventKind): boolean => kind !== 'plan approved' && kind !== 'plan rejected';

/**
 * The title of the conversation an event is in, where its medium gives conversations one: the source's own id for the
 * conversation, its title when the event was found, and whether the watch gives it that title by starting it with its reply.
 */
const ConversationTitle = Schema.Struct({ conversation: Schema.String, title: Schema.String, givenByWatch: Schema.Boolean });

/** A title suggested with a posted reply, as the workflow hands it to the source of that reply's conversation. */
export interface SuggestedTitle {
  /** The source the conversation is in. */
  readonly source: string;
  readonly ref: string;
  readonly target: Target;
  /** The reply it came with, or for a claim the start acknowledgement. */
  readonly post: string;
  /** It came with a worker's first running Claim, whose plan is what the conversation is about. */
  readonly claim: boolean;
  /** The conversation and a fingerprint of its title (`titleKey`) when the event was found; none where it had no title. */
  readonly maybeFound: Option.Option<{ readonly conversation: string; readonly titleKey: string }>;
  readonly suggestion: string;
}

/** What a suggestion is judged against: the conversation's title now, which may be absent, and what was said in it. */
export interface TitleContext {
  readonly current: Option.Option<string>;
  /** The bot's reply the suggestion came with, or for a claim the plan it starts. */
  readonly answer: string;
  readonly discussion: ReadonlyArray<string>;
}

/** What became of a suggestion a source was asked to apply: the conversation has it now, or the source declined, saying why. */
export type TitleApplied = { readonly applied: true } | { readonly declined: string };

/**
 * A CONVERSATION'S TITLE, AS THE WORKFLOW SEES IT ON EVERY SOURCE: it reads what a suggestion is judged against and asks for
 * the suggestion to be applied. Whether a title changes is each source's own behaviour, rechecked inside it.
 */
export interface IConversationTitles {
  /** The conversation's title now, the bot's answer and the discussion before it; none where this source won't change the title. */
  titleContext(suggested: SuggestedTitle): Effect.fn.Return<Option.Option<TitleContext>, SourceFailure>;
  /** Gives the conversation the suggested title after checking it again, or declines and says why. */
  applyTitle(suggested: SuggestedTitle): Effect.fn.Return<TitleApplied, SourceFailure>;
}

/** What was left for an agent, with everything its delivery says, so nothing is read again to make it. */
export const SourceEvent = Schema.Struct({
  /** Names this event and no other, on every machine (`keyOf`). */
  key: Schema.String,
  kind: EventKind,
  /** The post it is, or the reaction. */
  post: Schema.String,
  target: Target,
  /** What its source needs to read its conversation and to act in it, which nothing else reads. */
  ref: Schema.String,
  /** Where a person sees it. */
  url: Schema.String,
  /** What it is on: the pull request's title, the Doc and tab's. */
  title: Schema.String,
  /** Their words; for a verdict, the plan's. */
  text: Schema.String,
  /** The file and line, or the text the comment is on. */
  where: Schema.NullOr(Schema.String),
  /** A Discord proposal can explicitly refer back to this pending plan. */
  discordPlan: Schema.optionalKey(Schema.String),
  /** Absent where the conversation has no title. */
  conversationTitle: Schema.optionalKey(ConversationTitle),
  /** The conversation so far, where whoever answers cannot read it themselves. */
  conversation: Schema.NullOr(Schema.Array(Schema.Struct({ author: Schema.String, text: Schema.String }))),
  /** The link a reply opens with, where the place doesn't thread replies. */
  opening: Schema.NullOr(Schema.String),
  /** For a plan approved: the hidden line its acknowledgement ends with; none where the place can't hide one. */
  acknowledgementLine: Schema.NullOr(Schema.String),
  /** For a comment that gives feedback explicitly (`explicitFeedbackOf`), as its source read the tag: the feedback after the marker. */
  explicitFeedback: Schema.optionalKey(Schema.String),
  /** For a comment written while the agent's plan awaited a verdict: that plan's words, which the comment may ask to change. */
  pendingPlan: Schema.optionalKey(Schema.String),
});
export type SourceEvent = typeof SourceEvent.Type;

/**
 * What a comment says about feedback, the same on every source: the feedback it gives explicitly, as its words read with the
 * bot's own mention shown as the tag, and the words of the plan it answers while that plan is pending. Pure.
 */
export const feedbackFields = (input: { readonly words: string; readonly tag: string; readonly pendingPlan: Option.Option<string> }): Pick<SourceEvent, 'explicitFeedback' | 'pendingPlan'> => {
  const maybeFeedback = explicitFeedbackOf({ text: input.words, tag: input.tag });
  return {
    ...(Option.isSome(maybeFeedback) ? { explicitFeedback: maybeFeedback.value } : {}),
    ...(Option.isSome(input.pendingPlan) ? { pendingPlan: input.pendingPlan.value } : {}),
  };
};

/** An event as a listing gives it. */
export interface Listed {
  readonly event: SourceEvent;
  /** It was there before its place was first watched. */
  readonly before: boolean;
  /** The source's own id for the conversation the event is in: a discussion settles only once every event in it is answered. */
  readonly conversation: string;
}

/**
 * A person's signal, after the agent's **Done**, that a discussion is settled, as its source read it: a fresh ✅ (🎉 on
 * GitHub) on the discussion's first post or on that Done, or a post starting `clanker COMPLETE`. Whoever gave it, it counts.
 */
export interface SettleSignal {
  /** Names this signal and no other, on every machine, so it is taken once. */
  readonly key: string;
  /** The source's own id for the discussion and the Done the signal follows: it is settled once, whatever signals it gets. */
  readonly discussion: string;
  /** The conversation the discussion is in, as its events name it (`Listed.conversation`). */
  readonly conversation: string;
  /** What its source needs to settle the discussion, which nothing else reads. */
  readonly ref: string;
  readonly target: Target;
  /** Where a person sees the discussion. */
  readonly url: string;
  /** What the signal was, for the step's record: `✅ on the Done`, `clanker COMPLETE`. */
  readonly said: string;
  /** Why the discussion stayed open when the signal came; none where it could be settled. */
  readonly open: string | null;
}

/** A final outcome, or a confirmed change whose source reference must be saved before continuing. */
export type Settled = { readonly settled: string; readonly resumeWith?: string; readonly resumeAfterSeconds?: number } | { readonly open: string };

/**
 * A DISCUSSION'S SETTLEMENT, AS THE WORKFLOW SEES IT ON EVERY SOURCE: the source reads the signals in its listing and carries
 * out a settle. What settling changes (a thread closed, a comment resolved, nothing but the watch's record) is each source's
 * own behaviour, rechecked inside it.
 */
export interface IConversationSettlement {
  /** A destructive settlement affects the entire conversation, including discussions settled before this Done. */
  readonly settlesWholeConversation?: boolean;
  /** Settles the discussion a signal is for, after reading again whatever its change depends on; or says why it stays open. */
  settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure>;
}

/** What a source found. It may give an event again, and gives each until its place no longer holds it: the store takes each once. */
export interface Listing {
  /** Complete, ordered thread snapshots. An omitted thread says nothing about its state. */
  readonly observedThreads?: readonly ObservedThread[];
  readonly events: ReadonlyArray<Listed>;
  /** Each settle signal it read, given again on later listings like an event: the store takes each once. */
  readonly settles: ReadonlyArray<SettleSignal>;
  /** Where the next listing starts, which nothing but this source reads. */
  readonly cursor: string;
  /** Each place and each entry the settings name in it, by the names the service gives them now. */
  readonly watched: ReadonlyArray<NamedPlace>;
  /** What the listing cost, and what it could not place, in words, for the step's record. */
  readonly notes: ReadonlyArray<string>;
}

export interface ReplyPart {
  readonly files?: ReadonlyArray<{ readonly remote: string; readonly alt: string; readonly after?: number }>;
  readonly post: string;
  readonly text: string;
  readonly url: string;
}

export interface ObservedThread {
  readonly conversation: string;
  readonly posts: readonly ThreadPost[];
}

export interface ThreadPost extends ReplyPart {
  /** The decision that still applies to this exact plan, if confirmed by this read. */
  readonly approvalKey?: string;
  readonly author: string;
  /** Individually addressable messages, where the service splits a reply. */
  readonly parts?: ReadonlyArray<ReplyPart>;
  /** The account this machine is signed in as wrote it: a person's or their agent's. */
  readonly mine: boolean;
}

interface FailureFields {
  readonly service: string;
  /** What happened, for a record. */
  readonly reason: string;
  /** What happened, for the person who reads `skill-sync watching`. */
  readonly plain: string;
}

/** The signed-in account's access ran out, so nothing can be read or posted until it is signed in again. */
export class SignInExpired extends Data.TaggedError('SignInExpired')<FailureFields> {}
/** The service could not do it now and may later: no answer, a limit reached, a fault of its own. Whether a post landed is not known. */
export class ServiceUnavailable extends Data.TaggedError('ServiceUnavailable')<FailureFields> {}
/** The service answered and will not do it: not there, not allowed, not valid. Nothing was posted. */
export class Refused extends Data.TaggedError('Refused')<FailureFields & { readonly status: number | null }> {}
export type SourceFailure = SignInExpired | ServiceUnavailable | Refused;

type Where = Pick<SourceEvent, 'key' | 'ref'>;

/** What changed of the 👀 shown, and why each that did not could not. */
export interface Shown { readonly changed: number; readonly failed: ReadonlyArray<string> }

export interface Receipts extends Pick<Pickup, 'claimReply' | 'releaseReply'> {
  /** Leave a receipt on an untracked message alone. */
  readonly desired: (key: string) => 'show' | 'clear' | 'ignore';
  /** Call once before an add. On success confirm each message that add acknowledged. */
  readonly requested: () => (key: string, messageAt: number) => Effect.fn.Return<void, WatchStoreError>;
}

export interface PreparedReply {
  parts(reply: { readonly text: string; readonly footer: string }): ReadonlyArray<string>;
  send(content: string, files?: ReadonlyArray<UploadedImage>): Effect.fn.Return<ThreadPost, SourceFailure>;
}

/** How many of the service's own notices were removed, and why each that was not could not be. */
export interface Removed { readonly removed: number; readonly failed: ReadonlyArray<string> }

/** The window for incremental sources that can revisit history. Other sources keep their normal listing. Times are Unix seconds. */
export interface HistoryWindow {
  readonly now: number;
  readonly since: number;
  readonly dueBefore: number;
  readonly known: (key: string) => boolean;
  /** Latest verified completion posted in this thread by the same watch. */
  readonly verifiedDone?: (scope: { readonly thread: string; readonly project: string; readonly watchId: string | undefined }) => Option.Option<string>;
}

export type ReminderEvent = Pick<SourceEvent, 'ref' | 'target' | 'key' | 'post' | 'kind'> & {
  /** The original comment predates dispatch tracking and has no rejected draft to correct. */
  readonly legacyComment?: boolean;
};

/** Each source is also the conversations it holds, their titles (`IConversationTitles`) and settlement (`IConversationSettlement`) included. */
export interface ICommentSource extends IConversationTitles, IConversationSettlement {
  /** Check an old delivery against the current watch before asking about it again. */
  acceptsReminder?(event: ReminderEvent): boolean;
  /** Revalidate a stored event against the current watch before handing off work. */
  authorize?(event: Pick<SourceEvent, 'ref' | 'target' | 'kind'>): Effect.fn.Return<void, SourceFailure>;
  /** Names it in the store and in records: the same for as long as the settings name any of its places. */
  readonly id: string;
  /** Its places and their entries as the settings alone name them, for what no read has come to. */
  readonly settings: ReadonlyArray<NamedPlace>;
  /** A source that reads only new messages can also revisit unanswered comments for 👀 after a restart. */
  newSince(cursor: Option.Option<string>, unanswered?: () => ReadonlyArray<Pick<SourceEvent, 'ref'>>, history?: HistoryWindow, pickup?: Pickup): Effect.fn.Return<Listing, SourceFailure>;
  /** Reconcile the listing with Find's desired receipts. Failed changes are retried on the next listing. */
  showReceived(input: Receipts): Effect.fn.Return<Shown, WatchStoreError>;
  /** Remove only this bot's receipt from the exact request. Find reconciles a failed removal. */
  clearReceived?(event: Where): Effect.fn.Return<void, SourceFailure>;
  /** Every post of an event's conversation, oldest first, however long it is: Post looks here for a reply already made. */
  thread(event: Where): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure>;
  /** Resolve the destination's upload and verification rules after rechecking the original discussion. */
  images?(event: Where): Effect.fn.Return<ImageProvider, SourceFailure>;
  /** True only for an upload the provider positively identified and removed with its deleted thread. */
  removeDeletedImage?(image: TrackedImage): Effect.fn.Return<boolean, SourceFailure>;
  reply(event: Where, text: string, images?: ReadonlyArray<UploadedImage>): Effect.fn.Return<ThreadPost, SourceFailure>;
  /** Resolve a destination that needs setup or multiple messages before sending a reply. */
  prepareReply?(event: Where): Effect.fn.Return<PreparedReply, SourceFailure>;
  /**
   * Removes what the service posted on its own about the replies in an event's conversation: on Discord, its notice in the
   * channel that the bot started a thread. Nothing where the service posts none. Removing what is gone already is no failure.
   */
  removeNotices(event: Where): Effect.fn.Return<Removed, SourceFailure>;
  /** Rendering supported by this destination for generated text. Defaults to Markdown. */
  readonly replyFormat?: 'plain' | 'markdown';
  /** The most bytes of UTF-8 a post may hold here; none where the service states no limit. */
  readonly maxPostBytes: Option.Option<number>;
}
