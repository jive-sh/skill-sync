/** WHAT THE WATCH KEEPS: what it has found, where each source's next listing starts, what was delivered, and each post with what became of it. */
import { Data, type Effect, type Option } from 'effect';
import type { ICommentSource, Listed, Listing, SourceEvent, Target } from '../source/interface';
import type { Delivery } from '../t3';
import type { KeptPlace } from '../watching';

/**
 * How long after a post is tried the conversation is taken to show whether it landed. Its answer can be lost and the next
 * run start at once, before the service's reads have caught up with its writes: read then, it would say it did not.
 */
export const THREAD_SHOWS_A_POST_AFTER_SECONDS = 60;

export class WatchStoreError extends Data.TaggedError('WatchStoreError')<{ readonly reason: string }> {}

/** Why something found is or is not queued: it is for an agent; it was there before its place was watched; an agent wrote it. */
export type Found = 'queued' | 'before' | 'agent';

/** What was found, without its words: those are held only until it is delivered. */
export type KnownEvent = Pick<SourceEvent, 'key' | 'kind' | 'post' | 'target' | 'ref' | 'url' | 'opening' | 'acknowledgementLine'> & { readonly source: string };

/** A post an agent hands over: a reply in a conversation, the acknowledgement of an approved plan, or an edit of that. */
export type Purpose = 'reply' | 'acknowledgement' | 'edit';
export interface Post {
  readonly id: string;
  readonly event: KnownEvent;
  readonly purpose: Purpose;
  readonly text: string;
  /** Whether a try of it is so recent that its conversation may not show it yet. */
  readonly mayHaveJustLanded: boolean;
  /** The posts of the same words already there before its first try, so none of them is taken for it; none before a try. */
  readonly thereBefore: ReadonlyArray<string> | null;
  readonly posted: Option.Option<{ readonly post: string; readonly url: string }>;
  readonly refused: string | null;
}

type Taken = Pick<ICommentSource, 'id' | 'settings'>;

export interface ICommentStore {
  cursorOf(source: string): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /**
   * Takes a listing: each event not found before is kept with why it is or is not queued, and the cursor moves, all at once
   * or not at all. Gives the events it queued.
   */
  take(input: { readonly source: string; readonly listing: Listing; readonly classify: (listed: Listed) => Found; readonly at: number }): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A source's listing failed: `why` for a record, `plain` for a person. Gives whether it had been working until now. */
  listingFailed(input: { readonly source: Taken; readonly why: string; readonly plain: string; readonly at: number }): Effect.fn.Return<boolean, WatchStoreError>;
  /** A source's places as its reads have found them; every entry its settings name is in one. */
  watched(source: Taken): Effect.fn.Return<ReadonlyArray<KeptPlace>, WatchStoreError>;
  event(key: string): Effect.fn.Return<Option.Option<KnownEvent>, WatchStoreError>;

  /** The targets with something to deliver, oldest first, each by a key of its own; as `undelivered` has it. */
  toDeliver(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A target's queued events in no delivery yet, oldest first, with the source each is from. An approval whose acknowledgement was refused is in none. */
  undelivered(target: string): Effect.fn.Return<ReadonlyArray<{ readonly source: string; readonly event: SourceEvent }>, WatchStoreError>;
  /** Puts events in one delivery, which is theirs from then on, whole or not at all. */
  prepare(input: { readonly target: Target; readonly events: ReadonlyArray<string>; readonly message: string; readonly at: number }): Effect.fn.Return<Delivery, WatchStoreError>;
  /** A target's delivery that was prepared and has not been told, however often it was tried. */
  untold(target: string): Effect.fn.Return<Option.Option<Delivery>, WatchStoreError>;
  recordTold(input: { readonly id: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;

  /** Keeps a post to be made. The same again changes nothing and gives the same id. */
  addPost(input: { readonly key: string; readonly purpose: Purpose; readonly text: string; readonly at: number }): Effect.fn.Return<string, WatchStoreError>;
  post(input: { readonly id: string; readonly now: number }): Effect.fn.Return<Post, WatchStoreError>;
  /** The replies and edits to make now, oldest first: not made or refused, and not tried so lately that it may have landed. */
  toPost(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError>;
  /** A post is about to be made: recorded before it is, so a run cut off there is known to have tried. */
  recordPosting(input: { readonly id: string; readonly thereBefore: ReadonlyArray<string>; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  /** It was not made: the service answered that it would not. */
  recordNotPosted(id: string): Effect.fn.Return<void, WatchStoreError>;
  recordPosted(input: { readonly id: string; readonly post: string; readonly url: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError>;
  /** It never will be made: the service, or the protocol, won't have it. */
  recordRefused(input: { readonly id: string; readonly why: string }): Effect.fn.Return<void, WatchStoreError>;
  /** The acknowledgement of an approved plan, once it is posted. */
  acknowledgementOf(key: string): Effect.fn.Return<Option.Option<string>, WatchStoreError>;
  /** Whether a post of a source is one this machine made, whatever its text says now. */
  postedHere(input: { readonly source: string; readonly post: string }): boolean;
  /** Whether an event is one to answer. */
  isQueued(key: string): boolean;
  /** Whether a reply to an event, or the edit of its acknowledgement, has been posted. */
  isAnswered(key: string): boolean;
  /** Whether the newest of what was queued in an event's conversation is a rejected plan: they have said nothing since. */
  standsRejected(key: string): boolean;
}
