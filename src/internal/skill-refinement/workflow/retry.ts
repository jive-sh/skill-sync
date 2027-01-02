import { Array as EffectArray, Option, String as EffectString } from 'effect';
import { isUsageLimit, resetAfter } from '../../writer/limit';

/**
 * WHEN AN ITEM THAT FAILED ON A SERVICE OUTSIDE IT RUNS AGAIN. A run that ends without an install waits until its inputs
 * change (`taskInputs`), but a Claude usage limit resetting, or Jev answering again, changes none of them: on 2026-11-25 an
 * item that hit the weekly limit at 02:30 UTC was still waiting on 2026-11-26, and four that Jev refused with "Unknown
 * model" at 00:18 UTC never ran again once Jev was back. Such a failure has a time to retry at: the reset time the limit
 * message states, or an hour later for any other failure of Jev or of the generative model. Once it has passed, that
 * time is one of the item's inputs, so the item runs again; it stays one after the retry, so a retry that ends any other
 * way waits as usual.
 */

/** What an outcome note gives the rule: its text and when it was written. */
export interface Outcome {
  /** The outcome as the platform recorded it: `failed: <error>`, `no candidate wins: …`, `installed in …`. */
  readonly why: string;
  /** Unix seconds. */
  readonly at: number;
}

/** How long after a failure of Jev or of the generative model, other than a usage limit with a stated reset, an item runs again. */
export const RETRY_AFTER_SECONDS = 60 * 60;

/**
 * When an item whose run ended with `outcome` runs again although its inputs have not changed: a usage limit at the reset
 * it states (an hour on when it states none), any other failure of Jev or of the generative model an hour on; none for any
 * other outcome, which waits for its inputs to change. Pure.
 */
export const retryAt = (outcome: Outcome): Option.Option<number> => {
  if (!outcome.why.startsWith('failed: ')) return Option.none();
  if (isUsageLimit(outcome.why)) return Option.some(Option.getOrElse(resetAfter({ message: outcome.why, at: outcome.at }), () => outcome.at + RETRY_AFTER_SECONDS));
  if (/\b(JevError|WriterError|OutsideServiceUnavailable)\b/.test(outcome.why)) return Option.some(outcome.at + RETRY_AFTER_SECONDS);
  return Option.none();
};

/**
 * The retry time an item's inputs hold at `now` (unix seconds): its newest outcome's, once that is a failure to retry and
 * `now` has passed its time; otherwise the one its inputs held when that outcome was recorded, so a retry that ends any
 * other way records, and keeps, the same inputs and waits for them to change. None for an item never retried. Outcomes
 * oldest first. Pure.
 */
export const retryInput = (input: { readonly outcomes: ReadonlyArray<Outcome>; readonly now: number; readonly unlocked?: ReadonlyArray<number> }): Option.Option<number> => {
  const maybeUnlocked = Option.fromUndefinedOr(input.unlocked);
  let recorded: Option.Option<number> = Option.none();
  let maybeNewest: Option.Option<Outcome> = Option.none();
  const heldAt = (t: number): Option.Option<number> => Option.match(maybeNewest, {
    onNone: () => recorded,
    onSome: (newest) => {
      const maybeDue = retryAt(newest);
      return Option.exists(maybeDue, (due) => due <= t || Option.exists(maybeUnlocked, (times) => times.includes(newest.at)))
        ? maybeDue
        : recorded;
    },
  });
  for (const outcome of input.outcomes) {
    recorded = heldAt(outcome.at);
    maybeNewest = Option.some(outcome);
  }
  return heldAt(input.now);
};

/**
 * Until when an item whose run ended with `outcome` needs a writer back: the retry time of a failure no writer could
 * take (a usage limit, or every writer unavailable); 0 for any other outcome. Pure.
 */
export const writerHeldUntil = (outcome: Outcome): number => {
  if (!isUsageLimit(outcome.why) && !outcome.why.includes('writers unavailable')) return 0;
  return Option.getOrElse(retryAt(outcome), () => 0);
};

/**
 * Whether an item a usage limit stopped can run before that limit resets: a subscription other than the one its outcome
 * names as the service that refused (`writer` where every subscription did) may be tried now. `writers` are the names of
 * the subscriptions that may.
 */
export const canRetryWithAlternate = (outcome: Outcome, maybeWriters: Option.Option<ReadonlyArray<string>>): boolean => {
  if (Option.isNone(maybeWriters) || !isUsageLimit(outcome.why)) return false;
  const maybeService = EffectString.match(outcome.why, /\bservice[=:]\s*["']?([^\s"',]+)/).pipe(
    Option.flatMap((match) => EffectArray.get(match, 1)),
  );
  return Option.exists(maybeService, (service) => maybeWriters.value.some((writer) => writer !== service));
};
