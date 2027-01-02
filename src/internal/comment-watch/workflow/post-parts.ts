import { Array as EffectArray, Effect, Option } from 'effect';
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
  const { id } = post;
  const maybeThereBefore = Option.fromNullOr(post.thereBefore);
  const maybeFiles = Option.fromUndefinedOr(input.files);
  const maybeFilesThread = Option.fromUndefinedOr(input.filesThread);
  const confirmed = [...(yield* store.confirmedParts(id))];
  const messagesOf = (thread: ReadonlyArray<ThreadPost>) => thread.flatMap((p) => p.mine ? Option.getOrElse(Option.fromUndefinedOr(p.parts), () => [p]) : []);
  const messages = messagesOf(posts);
  const matches = (message: ReplyPart, index: number) => {
    const normalize = (text: string) => Option.isSome(maybeFiles) ? text.trim().replace(/\r?\n+/g, '\n') : text.trim();
    const expectedText = Option.getOrElse(EffectArray.get(parts, index), () => '');
    if (normalize(message.text) !== normalize(expectedText)) return false;
    if (Option.isNone(maybeFiles)) return true;
    const files = Option.getOrElse(EffectArray.get(maybeFiles.value, index), () => []);
    const messageFiles = Option.getOrElse(Option.fromUndefinedOr(message.files), () => []);
    return files.length === messageFiles.length && files.every((file, i) => {
      const maybeVisible = EffectArray.get(messageFiles, i);
      if (Option.isNone(maybeVisible)) return false;
      const visible = maybeVisible.value;
      if (file.remote !== visible.remote || file.alt !== visible.alt) return false;
      const maybeAfter = Option.fromUndefinedOr(visible.after);
      return Option.isNone(maybeAfter) || post.text.split('\n').slice(0, file.after).filter(Boolean).length === maybeAfter.value;
    });
  };
  const prior = new Set(Option.getOrElse(maybeThereBefore, () => []));
  const maybeLast = EffectArray.last(confirmed);
  const maybeNext = EffectArray.get(parts, confirmed.length);
  if (Option.isSome(maybeThereBefore) && Option.isSome(maybeNext)) {
    const next = maybeNext.value;
    // A lost response can be recovered only from a new, unclaimed message after the confirmed prefix.
    const start = Option.match(maybeLast, {
      onNone: () => 0,
      onSome: (last) => Option.match(EffectArray.findFirstIndex(messages, (m) => m.post === last.post), {
        onNone: () => 0,
        onSome: (idx) => idx + 1,
      }),
    });
    const unclaimed: ReplyPart[] = [];
    for (const m of messages.slice(start)) {
      if (!prior.has(m.post) && !(yield* store.postedHere({ source: post.event.source, post: m.post }))) unclaimed.push(m);
    }
    const maybeFound = EffectArray.findFirst(unclaimed, (m) => matches(m, confirmed.length));
    if (Option.isSome(maybeFiles) && Option.isNone(maybeFound) && unclaimed.some((m) => m.text.trim() === next.trim())) {
      return yield* Effect.fail(unverified());
    }
    if (Option.isSome(maybeFound)) {
      yield* store.recordPart({ id, part: confirmed.length, receipt: maybeFound.value });
      confirmed.push(maybeFound.value);
    }
  }
  const sent = confirmed.length < parts.length;
  if (sent) {
    const expected = new Set(parts.map((part) => part.trim()));
    const before = Option.getOrElse(maybeThereBefore, () => messages.filter((m) => Option.isSome(maybeFiles) || expected.has(m.text.trim())).map((m) => m.post));
    yield* store.recordPosting({ id, thereBefore: before, at: now() });
    for (const content of parts.slice(confirmed.length)) {
      const maybePartFiles = Option.flatMap(maybeFiles, (allFiles) => EffectArray.get(allFiles, confirmed.length));
      const receipt = yield* (Option.isSome(maybePartFiles) ? prepared.send(content, maybePartFiles.value) : prepared.send(content));
      yield* store.recordPart({ id, part: confirmed.length, receipt });
      confirmed.push(receipt);
    }
  }
  if (Option.isSome(maybeFiles)) {
    if (Option.isNone(maybeFilesThread)) return yield* Effect.fail(unverified());
    const visible = messagesOf(yield* maybeFilesThread.value());
    let after = -1;
    for (const [index, receipt] of confirmed.entries()) {
      const maybeAt = EffectArray.findFirstIndex(visible, (m) => m.post === receipt.post);
      if (Option.isNone(maybeAt)) return yield* Effect.fail(unverified());
      const maybeMatched = EffectArray.get(visible, maybeAt.value);
      if (maybeAt.value <= after || Option.isNone(maybeMatched) || !matches(maybeMatched.value, index)) return yield* Effect.fail(unverified());
      after = maybeAt.value;
    }
  }
  // Every retry points at the original first message.
  const maybeFirst = EffectArray.head(confirmed);
  if (Option.isNone(maybeFirst)) return yield* Effect.fail(unverified());
  return { first: maybeFirst.value, sent };
}
