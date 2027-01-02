/**
 * How long the daemon waits before its next request to the skill-sync service after the service refused one for its load
 * or its own fault (HTTP 429 or 5xx).
 *
 * The service runs on Cloudflare's Workers Free plan: 100,000 requests a day and 5 million D1 rows read a day, both reset
 * at 00:00 UTC, and every request the Worker answers, a failing one included, counts. A refusal for either limit therefore
 * lasts until midnight, and asking again at the normal pace only uses the allowance up sooner: on 24 December the daemons'
 * requests failing for the D1 limit used up the request allowance too. So the first wait is short, for a
 * passing fault, and doubles with each refusal in a row up to `LONGEST_WAIT_MS`; the first answer that is not such a
 * refusal ends it.
 */
import { Option } from "effect";

/** As long as the daemon waits between polls while its connection is down, so one passing fault costs no more than that. */
export const FIRST_WAIT_MS = 30_000;
/**
 * At most 48 attempts a day per machine (each one request, since the wait stops the rest of the cycle), against about 1,150
 * from the 5-minute poll, and a sync at most 30 minutes after the allowance resets.
 */
export const LONGEST_WAIT_MS = 30 * 60_000;
/** Both limits reset within a day, so a `Retry-After` beyond that is not one this waits out. */
const LONGEST_RETRY_AFTER_MS = 24 * 60 * 60_000;

/** True for a status that means the service could not answer for its load or its own fault: the daemon waits before asking again. */
export const isServiceOverloaded = (status: number): boolean => status === 429 || status >= 500;

/**
 * The milliseconds a `Retry-After` header asks to wait from `now`, as seconds or an HTTP date (RFC 9110 §10.2.3); none
 * when there is none, it cannot be read, or it is longer than a day. Pure.
 */
export const retryAfterMsOption = (input: { readonly header: string | null; readonly now: number }): Option.Option<number> =>
  Option.flatMap(Option.fromNullOr(input.header), (header) => {
    const text = header.trim();
    const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - input.now;
    return Number.isFinite(ms) && ms <= LONGEST_RETRY_AFTER_MS ? Option.some(Math.max(0, ms)) : Option.none();
  });

/**
 * The milliseconds a `Retry-After` header asks to wait from `now`, as seconds or an HTTP date (RFC 9110 §10.2.3); undefined
 * when there is none, it cannot be read, or it is longer than a day. Pure.
 */
export const retryAfterMs = (input: { readonly header: string | null; readonly now: number }): number | undefined =>
  Option.getOrUndefined(retryAfterMsOption(input));

/** The wait one refusal started. */
export interface Wait {
  readonly refusalsInARow: number;
  readonly waitMs: number;
  /** When the next request may go, in milliseconds since the epoch. */
  readonly until: number;
}

/** Each machine's one record of the service's refusals in a row, kept for the daemon's life and shared by every request it sends. */
export class ServiceBackoff {
  private refusalsInARow = 0;
  private until = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  /** Milliseconds before the next request may go; 0 when one may go now. */
  waitMs(): number {
    return Math.max(0, this.until - this.clock());
  }

  /** When the next request may go, in milliseconds since the epoch, while a wait holds requests; none when one may go now. */
  waitEndsAt(): Option.Option<number> {
    return this.waitMs() > 0 ? Option.some(this.until) : Option.none();
  }

  /** The service refused a request for its load or its fault: the next one waits the longer of the doubled wait and its `Retry-After`. */
  refused(input: { readonly retryAfter: string | null }): Wait {
    const now = this.clock();
    this.refusalsInARow += 1;
    const doubled = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (this.refusalsInARow - 1));
    const maybeAsked = retryAfterMsOption({ header: input.retryAfter, now });
    const waitMs = Option.match(maybeAsked, {
      onNone: () => doubled,
      onSome: (asked) => Math.max(doubled, asked),
    });
    this.until = now + waitMs;
    return { refusalsInARow: this.refusalsInARow, waitMs, until: this.until };
  }

  /** The service answered otherwise: it is up again, so the next request goes at once and a later refusal waits the first wait. */
  answered(): void {
    this.refusalsInARow = 0;
    this.until = 0;
  }
}

/** A wait in the words a log line reads: seconds under two minutes, else minutes, rounded up. Pure. */
export const describeWait = (ms: number): string =>
  ms < 120_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.ceil(ms / 60_000)} min`;
