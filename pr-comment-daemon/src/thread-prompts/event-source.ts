/**
 * Something that happens outside T3 and should wake a T3 thread: a comment on a PR, a run finishing in
 * another thread. Each kind of event is one `EventSource`; `promptOnEvents` polls it and delivers what it
 * finds, so adding a kind of event never touches the delivery code.
 */
import { Data, type Duration, type Effect } from "effect"

/** Who an event should wake. */
export type Target = Data.TaggedEnum<{
  /** Whichever T3 thread has this PR linked; the router thread looks it up. */
  PrOwner: { readonly prUrl: string }
  /** One known thread. */
  Thread: { readonly threadId: string }
}>
export const Target = Data.taggedEnum<Target>()

/** One event, as its source reports it. `id` is stable across polls, so each event is delivered once. */
export interface SourceEvent<Detail> {
  readonly id: string
  readonly target: Target
  readonly detail: Detail
}

export interface EventSource<Detail> {
  /** Names this source's watch start and delivery records, e.g. "pr-comments". */
  readonly name: string
  readonly pollEvery: Duration.Input
  /** Every event that happened at or after `since` (ISO 8601), including ones already delivered. */
  events(since: string): Effect.fn.Return<ReadonlyArray<SourceEvent<Detail>>, string>
  /**
   * Called after every poll with the new events, before they are delivered: the source marks them received where
   * they happened, and clears the marks of events that have been answered since. Returns the events to deliver now,
   * which may carry what marking them produced; one it leaves out stays new and is offered again on the next poll.
   */
  markReceived(newEvents: ReadonlyArray<SourceEvent<Detail>>): Effect.fn.Return<ReadonlyArray<SourceEvent<Detail>>>
  /** The message one target receives for a batch of its new events, oldest first. */
  render(events: ReadonlyArray<SourceEvent<Detail>>): string
}
