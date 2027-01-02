/**
 * WHAT THE WATCH SAYS IN A DISCUSSION ABOUT SETTLING IT, on any source, whatever is lost on the way: that it is being resolved,
 * once per discussion, and which permission is missing, once per signal. As for a reply (`post-once.ts`), the discussion is the record of what landed. The posts of the same words there before
 * a try are noted, and one that was not there then is that try's.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { asAgents, sameWords } from '../protocol';
import type { ICommentSource } from '../source/interface';
import { THREAD_SHOWS_A_POST_AFTER_SECONDS, type ISettlements, type KeptSignal, type SettlementNotice, type WatchStoreError } from '../store/interface';

/** Posts a notice, or finds it posted, and says which. One the service refuses is recorded and holds nothing up. */
export const postSettlementNotice = (deps: { readonly settlements: ISettlements; readonly tag: string; readonly now: () => number }) =>
  (input: { readonly source: ICommentSource; readonly signal: KeptSignal; readonly notice: SettlementNotice; readonly text: string }): Effect.Effect<string, OutsideServiceUnavailable | WatchStoreError> => {
    const { settlements, now, tag } = deps;
    const { source, signal, notice } = input;
    const { key } = signal;

    const post = Effect.gen(function* () {
      const kept = yield* settlements.noticeOf({ key, notice });
      if (Option.isSome(kept.maybePosted)) return `posted already: ${kept.maybePosted.value.url}`;
      if (Option.isSome(kept.maybeRefused)) return `not posted: ${kept.maybeRefused.value}`;
      const maybeNoticePlace = Option.fromUndefinedOr(source.noticePlace);
      const maybePlace = Option.isNone(maybeNoticePlace)
        ? Option.some({ ref: signal.ref, opening: Option.getOrNull(Option.none<string>()) })
        : yield* maybeNoticePlace.value.call(source, signal);
      if (Option.isNone(maybePlace)) return 'not posted: the discussion takes no more posts';
      const { ref, opening } = maybePlace.value;
      const text = asAgents({ text: input.text, opening, tag });
      const { maybeTried } = kept;
      if (Option.isSome(maybeTried) && now() < maybeTried.value.at + THREAD_SHOWS_A_POST_AFTER_SECONDS) {
        return yield* Effect.fail(new OutsideServiceUnavailable({ service: source.id, reason: 'the notice was sent a moment ago, and the discussion may not show it yet' }));
      }
      const same = (yield* source.thread({ key, ref })).filter((p) => p.mine && sameWords(p.text, text));
      const maybeLanded = Option.flatMap(maybeTried, (tried) =>
        EffectArray.findFirst(same, (p) => !tried.thereBefore.includes(p.post)));
      if (Option.isSome(maybeLanded)) {
        yield* settlements.recordNoticePosted({ key, notice, post: maybeLanded.value.post, url: maybeLanded.value.url });
        return `an earlier try posted it: ${maybeLanded.value.url}`;
      }
      yield* settlements.recordNoticeTried({ key, notice, thereBefore: same.map((p) => p.post), at: now() });
      const made = yield* pipe(
        Effect.gen(() => source.reply({ key, ref }, text)),
        // It was not made: nothing to look for.
        Effect.tapErrorTag(['Refused', 'SignInExpired'], () => Effect.gen(() => settlements.recordNoticeNotPosted({ key, notice }))),
      );
      yield* settlements.recordNoticePosted({ key, notice, post: made.post, url: made.url });
      return `posted: ${made.url}`;
    });

    return pipe(
      post,
      Effect.catchTags({
        Refused: (e) => Effect.gen(function* () {
          yield* settlements.recordNoticeRefused({ key, notice, why: e.plain });
          return `not posted: ${e.plain}`;
        }),
        SignInExpired: (e) => Effect.fail(new OutsideServiceUnavailable({ service: e.service, reason: `its sign-in expired: ${e.reason}` })),
        ServiceUnavailable: (e) => Effect.fail(new OutsideServiceUnavailable({ service: e.service, reason: e.reason })),
      }),
    );
  };
