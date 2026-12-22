import { Effect } from 'effect';
import type { UploadedImage } from '../images';
import { ServiceUnavailable, type PreparedReply, type SourceFailure, type ThreadPost, type ReplyPart } from '../source/interface';
import type { ICommentStore, PartReceipt, Post, WatchStoreError } from '../store/interface';

const unverified = () => new ServiceUnavailable({ service: 'Reply images', reason: 'Waiting for the reply and all its images to be visible in order.', plain: 'The reply images are not confirmed yet.' });

/** Each send waits for its receipt to be saved, so only the next part can have landed without a receipt. */
export function* postParts(input: {
  readonly store: ICommentStore;
  readonly post: Post;
  readonly posts: ReadonlyArray<ThreadPost>;
  readonly prepared: PreparedReply;
  readonly parts: ReadonlyArray<string>;
  readonly filesThread?: () => Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure>;
  readonly files?: ReadonlyArray<ReadonlyArray<UploadedImage>>;
  readonly now: () => number;
}): Effect.fn.Return<{ readonly first: PartReceipt; readonly sent: boolean }, WatchStoreError | SourceFailure> {
  const { store, post, posts, prepared, parts, now } = input;
  const { id, thereBefore } = post;
  const confirmed = [...(yield* store.confirmedParts(id))];
  const messagesOf = (thread: ReadonlyArray<ThreadPost>) => thread.flatMap(p => p.mine ? p.parts ?? [p] : []);
  const messages = messagesOf(posts);
  const matches = (message: ReplyPart, index: number) => {
    const normalize = (text: string) => input.files ? text.trim().replace(/\r?\n+/g, '\n') : text.trim();
    if (normalize(message.text) !== normalize(parts[index] ?? '')) return false;
    if (!input.files) return true;
    const files = input.files[index] ?? [];
    return files.length === (message.files?.length ?? 0) && files.every((file, i) => {
      const visible = message.files?.[i];
      if (!visible || file.remote !== visible.remote || file.alt !== visible.alt) return false;
      return visible.after === undefined || post.text.split('\n').slice(0, file.after).filter(Boolean).length === visible.after;
    });
  };
  const prior = new Set(thereBefore ?? []);
  const last = confirmed.at(-1);
  const next = parts[confirmed.length];
  if (thereBefore !== null && next !== undefined) {
    // A lost response can be recovered only from a new, unclaimed message after the confirmed prefix.
    const start = last === undefined ? 0 : messages.findIndex((m) => m.post === last.post) + 1;
    const unclaimed: ReplyPart[] = [];
    for (const m of messages.slice(start)) {
      if (!prior.has(m.post) && !(yield* store.postedHere({ source: post.event.source, post: m.post }))) unclaimed.push(m);
    }
    const found = unclaimed.find((m) => matches(m, confirmed.length));
    if (input.files && !found && unclaimed.some((m) => m.text.trim() === next.trim())) {
      return yield* Effect.fail(unverified());
    }
    if (found !== undefined) {
      yield* store.recordPart({ id, part: confirmed.length, receipt: found });
      confirmed.push(found);
    }
  }
  const sent = confirmed.length < parts.length;
  if (sent) {
    const expected = new Set(parts.map((part) => part.trim()));
    const before = thereBefore ?? messages.filter((m) => input.files || expected.has(m.text.trim())).map((m) => m.post);
    yield* store.recordPosting({ id, thereBefore: before, at: now() });
    for (const content of parts.slice(confirmed.length)) {
      const receipt = yield* prepared.send(content, input.files?.[confirmed.length]);
      yield* store.recordPart({ id, part: confirmed.length, receipt });
      confirmed.push(receipt);
    }
  }
  if (input.files) {
    const visible = messagesOf(yield* input.filesThread!());
    let after = -1;
    for (const [index, receipt] of confirmed.entries()) {
      const at = visible.findIndex(m => m.post === receipt.post);
      if (at <= after || !matches(visible[at]!, index)) return yield* Effect.fail(unverified());
      after = at;
    }
  }
  // Every retry points at the original first message.
  return { first: confirmed[0]!, sent };
}
