/**
 * HANDING A COMMENT OVER AGAIN, the one rule for every source. A comment the watch handed over stays open until a reply to it
 * is posted. A try that has had no draft for `STALL_SECONDS` after it was told counts as stalled, and a minute later the
 * comment is handed over again, through Deliver comments like any delivery, up to `TIMES_HANDED_OVER_AGAIN` times. When the
 * last try goes the same way, a short note in its conversation says that no agent replied. All pure.
 *
 * The watch cannot see an agent's run end, only whether a draft came, so a run that failed and one still going look the same
 * until the stall time has passed.
 */
import { STALL_SECONDS } from './dispatch/metrics';

/** How long after a try counts as stalled its comment is handed over again. */
export const HAND_OVER_AGAIN_AFTER_SECONDS = 60;
/** How many times a comment is handed over again after its first handover. */
export const TIMES_HANDED_OVER_AGAIN = 3;
/** Every try a comment gets: its first handover and each one after it. */
export const TRIES = 1 + TIMES_HANDED_OVER_AGAIN;
/** How long after a try was told, with no draft since, its comment is handed over again or noted. */
export const TRY_UNANSWERED_AFTER_SECONDS = STALL_SECONDS + HAND_OVER_AGAIN_AFTER_SECONDS;

/** What the note says once the last try has gone unanswered too. */
export const NO_REPLY_NOTE = `No agent replied to this after ${TRIES} tries, so it is still unanswered. Ask again to retry.`;
