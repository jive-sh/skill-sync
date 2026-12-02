/** WHAT AN ANSWERING THREAD HANDS BACK with `skill-sync reply`: its words, made into a post the protocol lets it make, and kept to be posted once. */
import { Effect, Option } from 'effect';
import { asAgents, replyRefusal } from './protocol';
import type { ICommentSource } from './source/interface';
import type { ICommentStore, WatchStoreError } from './store/interface';
import { acknowledgementText } from './workflow/deliver';

export type Handed = { readonly refused: string } | { readonly id: string };

/** Keeps an agent's words for an event as a post to be made, or says why they are not one. */
export const handOver = (deps: { readonly store: ICommentStore; readonly sources: ReadonlyArray<ICommentSource>; readonly tag: string; readonly now: () => number }) =>
  (input: { readonly key: string; readonly text: string }): Effect.Effect<Handed, WatchStoreError> => Effect.gen(function* () {
    const { store, tag, now } = deps;
    const found = yield* store.event(input.key);
    if (Option.isNone(found)) return { refused: `${input.key} is no comment this machine was told of` };
    const event = found.value;
    const approved = event.kind === 'plan approved';
    // The "Done in" of a plan they approved is still its own; any other reply waits for what they say after a 👎.
    if (event.kind === 'plan rejected' || (!approved && store.standsRejected(event.key))) return { refused: 'the plan was rejected: change nothing and post nothing until their next comment there' };
    const why = replyRefusal(input.text);
    if (why !== null) return { refused: why };
    const text = approved ? acknowledgementText({ event, text: input.text, tag }) : asAgents({ text: input.text, opening: event.opening, tag });
    const source = deps.sources.find((s) => s.id === event.source);
    if (source === undefined) return { refused: `this machine no longer watches ${event.url}` };
    const bytes = Buffer.byteLength(text);
    if (Option.isSome(source.maxPostBytes) && bytes > source.maxPostBytes.value) return { refused: `it is ${bytes} bytes as posted, and no more than ${source.maxPostBytes.value} can be` };
    return { id: yield* store.addPost({ key: event.key, purpose: approved ? 'edit' : 'reply', text, at: now() }) };
  });
