import type { Effect } from 'effect';
import type { CommentNotice } from './notice-schema';
import { commandOf } from './protocol';
import { verdictOfText } from './verdicts';
import type { ICommentSource } from './source/interface';
import type { WatchStoreError } from './store/interface';

export { CommentNotice } from './notice-schema';

export const watches = (source: ICommentSource, event: CommentNotice) => {
  if (event.platform === 'confluence') return source.id === 'confluence:' + event.tenant &&
    source.settings.some(p => p.entries.some(e => e.id === event.resource));
  if (event.platform === 'google-doc') return source.id === 'google-doc:' + event.resource;
  if (event.platform !== source.id) return false;
  return source.settings.some(p => p.id === (event.platform === 'github' ? event.resource.toLowerCase() : event.resource));
};

/** A notice is a hint. Only a source can validate a message with its own provider and watch cursor. */
export interface Pickup {
  readonly notice: CommentNotice;
  readonly eligible: (key: string, post: string) => Effect.fn.Return<boolean, WatchStoreError>;
  readonly claimReply?: (thread: string, atMs: number, windowMs: number) => Effect.fn.Return<boolean, WatchStoreError>;
  readonly releaseReply?: (thread: string) => Effect.fn.Return<void, WatchStoreError>;
  /** Capture the request time immediately. Commit it only when the provider confirms the receipt. */
  readonly requested: (key: string, messageAt: number) => () => Effect.fn.Return<void, WatchStoreError>;
}

/** Commands and votes must reach the source's full plan and settlement checks first. */
export const ordinaryRequest = (words: { text: string; tag: string }) => commandOf(words) === null && verdictOfText(words) === null;

export const created = (value?: string | null) => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) / 1000 : NaN;
