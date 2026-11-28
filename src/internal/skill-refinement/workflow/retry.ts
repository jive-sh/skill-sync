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

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The reset a usage-limit message states ("resets 6am (UTC)", "resets 3:30pm (UTC)", "resets Nov 27, 6am (UTC)"), as the
 * first such moment after `at` (unix seconds); none when the message states none it can read. Pure.
 */
const resetAfter = (input: { readonly message: string; readonly at: number }): number | null => {
  const m = /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i.exec(input.message);
  if (m === null) return null;
  const hour = (Number(m[3]) % 12) + (m[5]!.toLowerCase() === 'pm' ? 12 : 0);
  const minute = m[4] === undefined ? 0 : Number(m[4]);
  const from = new Date(input.at * 1000);
  if (m[1] !== undefined) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return null;
    const thisYear = Date.UTC(from.getUTCFullYear(), month, Number(m[2]), hour, minute) / 1000;
    return thisYear > input.at ? thisYear : Date.UTC(from.getUTCFullYear() + 1, month, Number(m[2]), hour, minute) / 1000;
  }
  const today = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), hour, minute) / 1000;
  return today > input.at ? today : today + DAY;
};

/**
 * When an item whose run ended with `outcome` runs again although its inputs have not changed: a usage limit at the reset
 * it states (an hour on when it states none), any other failure of Jev or of the generative model an hour on; none for any
 * other outcome, which waits for its inputs to change. Pure.
 */
export const retryAt = (outcome: Outcome): number | null => {
  if (!outcome.why.startsWith('failed: ')) return null;
  if (/hit your .*limit|usage limit|rate limit/i.test(outcome.why)) return resetAfter({ message: outcome.why, at: outcome.at }) ?? outcome.at + RETRY_AFTER_SECONDS;
  if (/\b(JevError|WriterError|OutsideServiceUnavailable)\b/.test(outcome.why)) return outcome.at + RETRY_AFTER_SECONDS;
  return null;
};

/**
 * The retry time an item's inputs hold at `now` (unix seconds): its newest outcome's, once that is a failure to retry and
 * `now` has passed its time; otherwise the one its inputs held when that outcome was recorded, so a retry that ends any
 * other way records, and keeps, the same inputs and waits for them to change. None for an item never retried. Outcomes
 * oldest first. Pure.
 */
export const retryInput = (input: { readonly outcomes: ReadonlyArray<Outcome>; readonly now: number }): number | null => {
  let recorded: number | null = null;
  let newest: Outcome | null = null;
  const heldAt = (t: number): number | null => {
    const due = newest === null ? null : retryAt(newest);
    return due !== null && due <= t ? due : recorded;
  };
  for (const outcome of input.outcomes) {
    recorded = heldAt(outcome.at);
    newest = outcome;
  }
  return heldAt(input.now);
};
