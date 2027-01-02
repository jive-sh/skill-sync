/**
 * POSTING ONCE, whatever is lost on the way. Neither service takes a key that would make a post idempotent, so the
 * conversation is the record of what landed: before a post is made, the posts there with the same words are noted, and one
 * that was not there then is it. A try whose answer was lost is not looked for until the conversation is sure to show it.
 *
 * An acknowledgement that ends with a hidden line is known by that line instead, without any record here.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, pipe, Schema } from 'effect';
import { holdsAcknowledgementLine, sameWords, TIMING_RECEIPT } from '../protocol';
import { authorizeHarnessResult } from '../replies';
import { isOrderKind, ServiceUnavailable, type ICommentSource, type PreparedReply, type Refused, type SignInExpired, type ThreadPost } from '../source/interface';
import type { ICommentStore, WatchStoreError } from '../store/interface';
import { positioned, unavailableImages, unsupported, type ImageProvider, type UploadedImage } from '../images';
import { postParts } from './post-parts';
import { timingFooter } from './reply-timing';

export const Made = Schema.Struct({ outcome: Schema.Literals(['posted', 'already there', 'refused', 'held']), post: Schema.String, url: Schema.String, why: Schema.String });
export type Made = typeof Made.Type;

const held = (why: string): Made => ({ outcome: 'held', post: '', url: '', why });

/** Makes a post, or finds it made. */
export const postOnce = (deps: { readonly sources: ReadonlyArray<ICommentSource>; readonly store: ICommentStore; readonly now: () => number }) => (id: string): Effect.Effect<Made, OutsideServiceUnavailable | WatchStoreError> => {
  const { store, now } = deps;
  const refused = (why: string) => Effect.gen(function* (): Effect.fn.Return<Made, OutsideServiceUnavailable | WatchStoreError> {
    // A refusal after a confirmed send must not release the reply for an unrelated draft.
    if (yield* store.images.hasDeliveredPart(id)) {
      return yield* Effect.fail(new OutsideServiceUnavailable({ service: 'Reply images', reason: 'Part of the reply was posted. ' + why }));
    }
    yield* store.recordRefused({ id, why });
    return { outcome: 'refused', post: '', url: '', why };
  });

  const make = Effect.gen(function* (): Effect.fn.Return<Made, OutsideServiceUnavailable | SignInExpired | ServiceUnavailable | Refused | WatchStoreError> {
    const post = yield* store.post({ id, now: now() });
    if (Option.isSome(post.posted)) return { outcome: 'already there', ...post.posted.value, why: 'it was recorded as posted' };
    const maybeRefused = Option.fromNullOr(post.refused);
    if (Option.isSome(maybeRefused)) return { outcome: 'refused', post: '', url: '', why: maybeRefused.value };
    const maybeSource = EffectArray.findFirst(deps.sources, (s) => s.id === post.event.source);
    if (Option.isNone(maybeSource)) return yield* refused(`this machine no longer watches ${post.event.url}`);
    const source = maybeSource.value;
    const bytes = Buffer.byteLength(post.text);
    if (Option.isSome(source.maxPostBytes) && bytes > source.maxPostBytes.value) return yield* refused(`it is ${bytes} bytes as posted, and no more than ${source.maxPostBytes.value} can be`);

    if (post.mayHaveJustLanded) return held('it was tried a moment ago, and its conversation may not show it yet');
    if (post.purpose === 'settled' && (yield* store.settlements.isResolvedSince(post.event.key))) {
      return yield* refused('a person resolved its discussion with this comment in it, and a reply there would open it again');
    }
    // The discussion is settled first, so a reply made meanwhile can't hold that up (a Discord thread is deleted only as a
    // person left it). Where that reply reopens it, the next poll has it settled again.
    if (post.purpose === 'settled' && (yield* store.settlements.isSettling(post.event.key))) return held('its discussion is being settled first');
    const maybeHidden = post.purpose === 'acknowledgement' ? Option.fromNullOr(post.event.acknowledgementLine) : Option.none<string>();
    const maybeThereBefore = Option.fromNullOr(post.thereBefore);
    const images = yield* store.images.load(id, post.event.key);
    const approval = !isOrderKind(post.event.kind) && (source.id === 'slack' ||
      (post.purpose === 'reply' && Option.exists(Option.fromUndefinedOr(yield* store.dispatch.assignmentFor(post.event.key)), (assignment) => assignment.startsWith('slack:'))));
    // Style review and preparation can outlive approval. Re-run the check only for new sends, after receipt recovery.
    const authorizeSend = approval ? authorizeHarnessResult(source, post.event) : Effect.void;
    const guarded = (reply: PreparedReply): PreparedReply => !approval ? reply : ({
      parts: (input) => reply.parts(input),
      *send(content, files) {
        yield* authorizeSend;
        return yield* reply.send(content, files);
      },
    });
    const maybeAuthorize = Option.fromUndefinedOr(source.authorize);
    if (images.length > 0 && !approval && Option.isSome(maybeAuthorize)) yield* maybeAuthorize.value.call(source, post.event);
    const posts = yield* source.thread(post.event);
    const maybeImagesProvider = Option.fromUndefinedOr(source.images);
    const maybeProvider: Option.Option<ImageProvider> = images.length > 0 && Option.isSome(maybeImagesProvider)
      ? Option.some(yield* maybeImagesProvider.value.call(source, post.event))
      : Option.none();
    if (images.length > 0 && Option.isNone(maybeProvider)) return yield* refused(unsupported);
    const maybePrepareReply = Option.fromUndefinedOr(source.prepareReply);
    const maybePrepared: Option.Option<PreparedReply> = post.timed && Option.isSome(maybePrepareReply)
      ? Option.some(yield* maybePrepareReply.value.call(source, post.event))
      : Option.none();
    // Freeze the footer once for every destination, including retries after a lost response.
    const maybeTiming = post.timed ? yield* store.replyTiming({ id, at: now() }) : Option.none();
    const replyFormat = Option.getOrElse(Option.fromUndefinedOr(source.replyFormat), () => 'markdown' as const);
    const footer = Option.match(maybeTiming, { onNone: () => '', onSome: (timing) => `\n\n${timingFooter(timing, replyFormat)}` });
    const tooLarge = (text: string) => Option.isSome(source.maxPostBytes) && Buffer.byteLength(text) > source.maxPostBytes.value;
    const delivery: PreparedReply = Option.getOrElse(maybePrepared, (): PreparedReply => ({
      // Keep an accepted body intact. A separate receipt uses the same durable multipart send as a long Discord reply.
      parts: ({ text, footer }) => footer !== '' && tooLarge(text + footer) ? [text, TIMING_RECEIPT + footer.trimStart()] : [text + footer],
      send: (text, files) => source.reply(post.event, text, files),
    }));
    if (Option.isSome(maybeProvider)) {
      const provider = maybeProvider.value;
      const uploaded: UploadedImage[] = [];
      for (const [slot, image] of images.entries()) {
        const receipt = yield* store.images.receipt(id, slot, image);
        const maybePrevious = Option.fromNullOr(receipt.previous);
        // recordPosting follows every completed upload. Recover the message with those receipts before checking a resend.
        if (approval && Option.isSome(maybeThereBefore) && Option.isSome(maybePrevious)) {
          uploaded.push({ ...image, remote: maybePrevious.value });
          continue;
        }
        yield* authorizeSend;
        const remote = yield* provider.upload(image, receipt);
        if (!Option.contains(maybePrevious, remote)) yield* receipt.save(remote);
        uploaded.push({ ...image, remote });
      }
      const ordered = positioned(post.text, uploaded);
      const parts: string[] = [];
      const files: UploadedImage[][] = [];
      if (Option.isSome(maybePrepared)) {
        const prepared = maybePrepared.value;
        // Discord shows attachments below their message, so finish each paragraph before starting the next.
        for (const item of ordered) {
          if (typeof item !== 'string') {
            const maybeLastFiles = EffectArray.last(files);
            if (Option.isSome(maybeLastFiles)) maybeLastFiles.value.push(item);
          } else {
            for (const part of prepared.parts({ text: item, footer: '' })) {
              parts.push(part);
              files.push([]);
            }
          }
        }
        if (footer !== '') {
          const maybeTailText = EffectArray.last(parts);
          if (Option.isSome(maybeTailText)) {
            const tail = prepared.parts({ text: maybeTailText.value, footer });
            parts.splice(parts.length - 1, 1, ...tail);
            if (tail.length > 1) files.push([]);
          }
        }
      } else {
        const maybeReference = Option.fromUndefinedOr(provider.reference);
        const text = Option.match(maybeReference, {
          onNone: () => post.text,
          onSome: (reference) => ordered.map((item) => typeof item === 'string' ? item : reference.call(provider, item)).join('\n'),
        });
        parts.push(...delivery.parts({ text, footer }));
        if (parts.some(tooLarge)) {
          return yield* Effect.fail(unavailableImages('The reply with its image links exceeds the destination limit.'));
        }
        files.push(Option.isSome(maybeReference) ? [] : uploaded);
        if (parts.length > 1) files.push([]);
      }
      const maybeFirstPart = EffectArray.head(parts);
      const { first, sent } = yield* postParts({
        store, post, posts, parts, files, now,
        filesThread: () => source.thread(post.event),
        prepared: guarded(Option.getOrElse(maybePrepared, (): PreparedReply => ({
          parts: delivery.parts,
          send: (text) => Option.contains(maybeFirstPart, text) ? source.reply(post.event, text, uploaded) : source.reply(post.event, text),
        }))),
      });
      for (const image of uploaded) yield* provider.verify(image);
      yield* store.recordPosted({ id, post: first.post, url: first.url, at: now() });
      return { outcome: sent ? 'posted' : 'already there', post: first.post, url: first.url, why: '' };
    }
    if (footer !== '') {
      const parts = delivery.parts({ text: post.text, footer });
      if (parts.some(tooLarge)) return yield* refused('The timing receipt exceeds the destination limit.');
      if (parts.length > 1) {
        const { first, sent } = yield* postParts({ store, post, posts, prepared: guarded(delivery), parts, now });
        yield* store.recordPosted({ id, post: first.post, url: first.url, at: now() });
        return { outcome: sent ? 'posted' : 'already there', post: first.post, url: first.url, why: sent ? '' : 'an earlier try posted it' };
      }
    }
    const text = post.text + footer;
    const same = posts.filter((p) => p.mine && Option.match(maybeHidden, {
      onNone: () => sameWords(p.text, text),
      onSome: (line) => holdsAcknowledgementLine({ text: p.text, line }),
    }));
    let maybeLanded = Option.isSome(maybeHidden) ? EffectArray.head(same) : Option.none<ThreadPost>();
    if (Option.isNone(maybeHidden) && Option.isSome(maybeThereBefore)) {
      for (const p of same) {
        if (maybeThereBefore.value.includes(p.post) || (yield* store.postedHere({ source: source.id, post: p.post }))) continue;
        maybeLanded = Option.some(p);
        break;
      }
    }
    if (Option.isSome(maybeLanded)) {
      yield* store.recordPosted({ id, post: maybeLanded.value.post, url: maybeLanded.value.url, at: now() });
      return { outcome: 'already there', post: maybeLanded.value.post, url: maybeLanded.value.url, why: 'an earlier try posted it' };
    }
    if (post.purpose === 'delay') {
      const decision = yield* store.delayNotice(post.event.key, deps.sources);
      if (decision === 'obsolete') return yield* refused('the response is no longer overdue');
      if (decision === 'wait') return held('the current watch has not confirmed this request');
      if (!approval && Option.isSome(maybeAuthorize)) yield* maybeAuthorize.value.call(source, post.event);
    }
    yield* authorizeSend;
    yield* store.recordPosting({ id, thereBefore: same.map((p) => p.post), at: now() });
    const made = yield* pipe(
      Effect.gen(() => Option.isNone(maybePrepared) || footer === '' ? source.reply(post.event, text) : maybePrepared.value.send(text)),
      // It was not made: nothing to look for.
      Effect.tapErrorTag(['Refused', 'SignInExpired'], () => Effect.gen(() => store.recordNotPosted(id))),
    );
    yield* store.recordPosted({ id, post: made.post, url: made.url, at: now() });
    console.log(`[comment watch] posted: ${made.url}`);
    return { outcome: 'posted', post: made.post, url: made.url, why: '' };
  });

  return pipe(
    make,
    Effect.catchTags({
      Refused: (e) => refused(e.plain === e.reason ? e.plain : `${e.plain} (${e.reason})`),
      // A service that cannot now is no try of the post: the platform counts none, and it is tried again.
      SignInExpired: (e) => Effect.fail(new OutsideServiceUnavailable({ service: e.service, reason: `its sign-in expired: ${e.reason}` })),
      ServiceUnavailable: (e) => Effect.fail(new OutsideServiceUnavailable({ service: e.service, reason: e.reason })),
    }),
  );
};
