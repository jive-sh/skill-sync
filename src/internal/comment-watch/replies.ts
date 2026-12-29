/** WHAT AN ANSWERING THREAD HANDS BACK with `skill-sync reply`: its words, made into a post the protocol lets it make, and kept to be checked against the style guide and posted once. */
import { Effect, Option, pipe, Result } from 'effect';
import { asAgents, isPlan, replyRefusal, withStatedModel } from './protocol';
import { projectOf } from './routing';
import { isWorkerSource, workerReport } from './worker';
import { Refused, ServiceUnavailable, type ICommentSource, type SourceFailure } from './source/interface';
import type { ICommentStore, KnownEvent, WatchStoreError } from './store/interface';
import { parseImageDraft, unsupported } from './images';
import { titledReply } from './title';

export type Handed = { readonly waiting: string } | { readonly refused: string } | { readonly id: string };

/** Why an agent's words for a settled discussion are not posted. */
export const IN_SETTLED_DISCUSSION = 'its thread is already settled, so nothing more is posted there';

/** Validate a named result against the watch that supplied the approval, including on a later posting attempt. */
export const authorizeHarnessResult = (source: Pick<ICommentSource, 'id' | 'authorize' | 'awaitsListing'> | undefined, event: KnownEvent) =>
  Effect.gen(function* (): Effect.fn.Return<void, SourceFailure> {
    if (event.kind === 'plan approved' && source?.id === event.source) {
      if (source.authorize) return yield* source.authorize(event);
      if (source.awaitsListing?.(event) !== true) return;
      const reason = 'no read since the watch started shows that it still covers this approval';
      return yield* Effect.fail(new ServiceUnavailable({ service: event.source, reason, plain: reason }));
    }
    const reason = 'the original watch no longer authorizes this approval';
    return yield* Effect.fail(new Refused({ service: event.source, status: null, reason, plain: reason }));
  });

/** Keeps an agent's words for an event as a post to be made, or says why they are not one. */
export const handOver = (deps: { readonly store: ICommentStore; readonly sources: ReadonlyArray<ICommentSource>; readonly tag: string; readonly now: () => number; readonly t3Project?: string | undefined }) =>
  (input: { readonly key: string; readonly text: string; readonly harnessDelivery?: string }): Effect.Effect<Handed, WatchStoreError> => pipe(Effect.gen(function* (): Effect.fn.Return<Handed, WatchStoreError> {
    const { store, tag, now } = deps;
    const found = yield* store.event(input.key);
    // One the watch answered with its fixed reply, the discussion having been settled, is no longer queued for an agent.
    if (Option.isNone(found)) return { refused: (yield* store.isOnSettledThread(input.key)) ? IN_SETTLED_DISCUSSION : `${input.key} is no comment this machine was told of` };
    const event = found.value;
    const approved = event.kind === 'plan approved';
    // The "Done in" of a plan they approved is still its own; any other reply waits for what they say after a 👎.
    if (event.kind === 'plan rejected' || (!approved && (yield* store.standsRejected(event.key)))) return { refused: 'the plan was rejected: change nothing and post nothing until their next comment there' };
    const source = deps.sources.find((s) => s.id === event.source);
    const assignment = approved ? yield* store.dispatch.assignmentFor(event.key) : undefined;
    const harness = assignment?.startsWith('slack:');
    if (harness || input.harnessDelivery !== undefined) {
      if (!harness || assignment === 'slack:' || !input.harnessDelivery) return { refused: 'only the assigned Slack harness can report this approval' };
      const run = yield* store.dispatch.original(input.harnessDelivery);
      if (Option.isNone(run) || run.value.key !== event.key || run.value.assignment !== assignment ||
          run.value.dispatched === null || run.value.answered !== null) {
        return { refused: 'this delivery has no outstanding Slack harness claim for this approval' };
      }
      const [item, another] = yield* store.deliveryEvents(input.harnessDelivery);
      if (!item || another || item.key !== event.key || item.withdrawn) return { refused: 'this approval is no longer in the delivery' };
      const allowed = yield* Effect.result(authorizeHarnessResult(source, event));
      if (Result.isFailure(allowed)) return allowed.failure._tag === 'Refused' ? { refused: allowed.failure.plain } : { waiting: allowed.failure.plain };
    } else if (isWorkerSource(event.source) && approved && event.target.kind === 'project') {
      if (!source || (event.source === 'slack' && !source.authorize)) return { refused: `${event.source === 'discord' ? 'Discord' : 'Slack'} is no longer watched` };
      if (source.authorize) {
        const allowed = yield* Effect.result(Effect.gen(() => source.authorize!(event)));
        if (Result.isFailure(allowed)) return { refused: allowed.failure.plain };
      }
      const project = projectOf({ target: event.target, project: deps.t3Project });
      if (project === undefined) return { refused: 'the settings define no harness of kind "t3", so no T3 project can hold this worker' };
      const report = workerReport({ key: event.key, text: input.text, project, source: event.source });
      if ('refused' in report) return report;
      return yield* store.reportWorker({ key: event.key, report, tag, at: now() });
    }
    // A harness reports only Markdown. Never interpret its output as local file paths or a title command.
    const draft = harness ? undefined : parseImageDraft(input.text);
    if (draft && 'refused' in draft) return { refused: draft.refused };
    const titled = harness ? undefined : draft ?? Option.getOrUndefined(titledReply(input.text));
    // The model the words end by naming goes to the footer, not into the words; Check style sends back words that name none.
    const { words, maybeModel } = withStatedModel(titled?.text ?? input.text);
    const why = replyRefusal(words);
    if (why !== null) return { refused: why };
    const text = asAgents({ text: words, opening: event.opening, tag });
    if (harness && isPlan(text)) return { refused: 'report the approved work or a blocker in Markdown bullets' };
    if (source === undefined) return { refused: `this machine no longer watches ${event.url}` };
    if (draft && !source.images) return { refused: unsupported };
    const bytes = Buffer.byteLength(text);
    if (Option.isSome(source.maxPostBytes) && bytes > source.maxPostBytes.value) return { refused: `it is ${bytes} bytes as posted, and no more than ${source.maxPostBytes.value} can be` };
    const handed = yield* pipe(
      Effect.gen(() => store.addPost({ key: event.key, purpose: 'reply', text, statedModel: maybeModel, at: now(), ...(draft ? { images: draft.images } : {}),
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
