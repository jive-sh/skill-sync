/**
 * SOURCES WHOSE HISTORY THE HOURLY SWEEP DOES NOT READ AGAIN: a source whose every listing already reads all it holds, or one
 * whose history this watch does not read back. Each takes the sweep's ask like any other, reads nothing for it and says why,
 * in its own words.
 */
import type { Effect } from 'effect';
import type { IRecentHistory, RecentHistory, SourceFailure } from './interface';

export const readsNoHistory = (why: string): IRecentHistory => ({
  *unansweredSince(): Effect.fn.Return<RecentHistory, SourceFailure> {
    return { skipped: why };
  },
});
