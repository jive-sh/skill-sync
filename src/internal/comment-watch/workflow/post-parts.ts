import type { Effect } from 'effect';
import type { PreparedReply, SourceFailure, ThreadPost } from '../source/interface';
import type { ICommentStore, PartReceipt, Post, WatchStoreError } from '../store/interface';

/** Each send waits for its receipt to be saved, so only the next part can have landed without a receipt. */
export function* postParts(input: {
  readonly store: ICommentStore;
  readonly post: Post;
  readonly posts: ReadonlyArray<ThreadPost>;
  readonly prepared: PreparedReply;
  readonly parts: ReadonlyArray<string>;
  readonly now: () => number;
}): Effect.fn.Return<{ readonly first: PartReceipt; readonly sent: boolean }, WatchStoreError | SourceFailure> {
  const { store, post, posts, prepared, parts, now } = input;
  const { id, thereBefore } = post;
  const confirmed = [...(yield* store.confirmedParts(id))];
  const messages = posts.flatMap((p) => p.mine ? p.parts ?? [] : []);
  const prior = new Set(thereBefore ?? []);
  const last = confirmed.at(-1);
  const next = parts[confirmed.length];
  if (thereBefore !== null && next !== undefined) {
    // A lost response can be recovered only from a new, unclaimed message after the confirmed prefix.
    const start = last === undefined ? 0 : messages.findIndex((m) => m.post === last.post) + 1;
    const found = messages.slice(start).find((m) => m.text.trim() === next.trim() && !prior.has(m.post) &&
      !store.postedHere({ source: post.event.source, post: m.post }));
    if (found !== undefined) {
      yield* store.recordPart({ id, part: confirmed.length, receipt: found });
      confirmed.push(found);
    }
  }
  const sent = confirmed.length < parts.length;
  if (sent) {
    const expected = new Set(parts.map((part) => part.trim()));
    const before = thereBefore ?? messages.filter((m) => expected.has(m.text.trim())).map((m) => m.post);
    yield* store.recordPosting({ id, thereBefore: before, at: now() });
    for (const content of parts.slice(confirmed.length)) {
      const receipt = yield* prepared.send(content);
      yield* store.recordPart({ id, part: confirmed.length, receipt });
      confirmed.push(receipt);
    }
  }
  // Only multipart replies reach this step. Every retry points at the original first message.
  return { first: confirmed[0]!, sent };
}
