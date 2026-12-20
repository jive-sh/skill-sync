/** WHAT AN ANSWERING THREAD HANDS BACK with `skill-sync reply`: its words, made into a post the protocol lets it make, and kept to be checked against the style guide and posted once. */
import { Effect, Option, pipe, Result } from 'effect';
import { asAgents, replyRefusal } from './protocol';
import { isWorkerSource, workerReport } from './worker';
import type { ICommentSource } from './source/interface';
import type { ICommentStore, WatchStoreError } from './store/interface';
import { parseImageDraft, unsupported } from './images';
import { titledReply } from './title';

export type Handed = { readonly waiting: string } | { readonly refused: string } | { readonly id: string };

/** Keeps an agent's words for an event as a post to be made, or says why they are not one. */
export const handOver = (deps: { readonly store: ICommentStore; readonly sources: ReadonlyArray<ICommentSource>; readonly tag: string; readonly now: () => number }) =>
  (input: { readonly key: string; readonly text: string }): Effect.Effect<Handed, WatchStoreError> => pipe(Effect.gen(function* (): Effect.fn.Return<Handed, WatchStoreError> {
    const { store, tag, now } = deps;
    const found = yield* store.event(input.key);
    if (Option.isNone(found)) return { refused: `${input.key} is no comment this machine was told of` };
    const event = found.value;
    const approved = event.kind === 'plan approved';
    // The "Done in" of a plan they approved is still its own; any other reply waits for what they say after a 👎.
    if (event.kind === 'plan rejected' || (!approved && store.standsRejected(event.key))) return { refused: 'the plan was rejected: change nothing and post nothing until their next comment there' };
    if (isWorkerSource(event.source) && approved && event.target.kind === 'project') {
      const source = deps.sources.find((s) => s.id === event.source);
      if (!source || (event.source === 'slack' && !source.authorize)) return { refused: `${event.source === 'discord' ? 'Discord' : 'Slack'} is no longer watched` };
      if (source.authorize) {
        const allowed = yield* Effect.result(Effect.gen(() => source.authorize!(event)));
        if (Result.isFailure(allowed)) return { refused: allowed.failure.plain };
      }
      const report = workerReport({ key: event.key, text: input.text, project: event.target.id, source: event.source });
      if ('refused' in report) return report;
      return yield* store.reportWorker({ key: event.key, report, tag, at: now() });
    }
    const draft = parseImageDraft(input.text);
    if (draft && 'refused' in draft) return { refused: draft.refused };
    const titled = draft ?? Option.getOrUndefined(titledReply(input.text));
    const words = titled?.text ?? input.text;
    const why = replyRefusal(words);
    if (why !== null) return { refused: why };
    const text = asAgents({ text: words, opening: event.opening, tag });
    const source = deps.sources.find((s) => s.id === event.source);
    if (source === undefined) return { refused: `this machine no longer watches ${event.url}` };
    if (draft && !source.images) return { refused: unsupported };
    const bytes = Buffer.byteLength(text);
    if (Option.isSome(source.maxPostBytes) && bytes > source.maxPostBytes.value) return { refused: `it is ${bytes} bytes as posted, and no more than ${source.maxPostBytes.value} can be` };
    const handed = yield* pipe(
      Effect.gen(() => store.addPost({ key: event.key, purpose: 'reply', text, at: now(), ...(draft ? { images: draft.images } : {}),
        ...(typeof titled?.threadTitle === 'string' ? { threadTitle: titled.threadTitle } : {}) })),
      Effect.map((id): Handed => ({ id })),
      Effect.catchTag('ReplyKindTaken', (taken) => Effect.succeed<Handed>({ refused: taken.plain })),
    );
    if (!('id' in handed)) return handed;
    const { id } = handed;
    // Retrying the same draft returns its earlier verdict.
    const kept = yield* store.post({ id, now: now() });
    if (kept.refused !== null) return { refused: kept.refused };
    if (kept.style !== null && kept.style.verdict === 'sent back') return { refused: `these words were sent back to drafting already: ${kept.style.reasons.join('; ')}` };
    return { id };
  }), Effect.catchTag('WatchStoreError', e => e.imageRefusal ? Effect.succeed<Handed>({ refused: e.imageRefusal }) : Effect.fail(e)));
