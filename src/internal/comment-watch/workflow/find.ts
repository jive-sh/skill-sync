/**
 * FIND COMMENTS: one step in code, each turn of its schedule and as the daemon starts. It reads every source the settings
 * name, queues each new comment for an agent once, and at once shows 👀 on it, before anything waits on a thread or an agent.
 *
 * Exactly once rests on two records made together (`ICommentStore.take`): the event, under a key of its own, and the source's
 * cursor. A listing that fails moves neither, so the next turn reads the same stretch again; a listing that gives an event
 * twice adds nothing. What an agent wrote is never queued.
 */
import { describeFailure, RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Cause, Effect, Exit, Schema } from 'effect';
import { isOrderKind, Refused, ServiceUnavailable, SignInExpired, type ICommentSource, type Listed } from '../source/interface';
import type { Found, ICommentStore } from '../store/interface';

export const FIND_WORKFLOW = 'Find comments';

const Read = Schema.Struct({ queued: Schema.Finite, notes: Schema.Array(Schema.String) });

/** Why something found is or is not queued. A post this machine made is an agent's even if a person has since edited its 🤖: away. */
export const classify = (input: { readonly source: ICommentSource; readonly store: ICommentStore }) => ({ event, before }: Listed): Found =>
  (isOrderKind(event.kind) && input.store.postedHere({ source: input.source.id, post: event.post }) ? 'agent' : before ? 'before' : 'queued');

/** `read` on every source at once, each whatever becomes of the others: what each one read gave, and each one that failed, with its failure. */
export const readEverySource = <A, E, R>(input: { readonly sources: ReadonlyArray<ICommentSource>; readonly read: (source: ICommentSource) => Effect.Effect<A, E, R> }) => Effect.gen(function* () {
  const results = yield* Effect.forEach(input.sources, (source) => Effect.map(Effect.exit(input.read(source)), (exit) => ({ source, exit })), { concurrency: 4 });
  const done: A[] = [];
  const failed: Array<{ readonly source: ICommentSource; readonly failure: unknown }> = [];
  for (const { source, exit } of results) {
    if (Exit.isSuccess(exit)) {
      done.push(exit.value);
      continue;
    }
    if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt;
    failed.push({ source, failure: Cause.squash(exit.cause) });
  }
  return { done, failed };
});

export const defineFind = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  /** Unix seconds. */
  readonly now: () => number;
  /** Something was queued: it can be delivered now, whatever becomes of the rest of the run. */
  readonly onQueued: () => void;
}) => {
  const { defineStep, defineWorkflow } = deps.platform.steps;
  const at = import.meta.path;

  /** One source read and taken, and 👀 shown for what it holds. */
  const readSource = (source: ICommentSource) => Effect.gen(function* () {
    const listing = yield* source.newSince(yield* deps.store.cursorOf(source.id), () => deps.store.unansweredComments(source.id));
    const taken = yield* deps.store.take({ source: source.id, listing, classify: classify({ source, store: deps.store }), at: deps.now() });
    // 👀 is asked for first, and the delivery starts without its answer: a service that gives none holds nothing up.
    const { shown } = yield* Effect.all({
      shown: Effect.gen(() => source.showReceived({
        isQueued: (key) => deps.store.isQueued(key), isAnswered: (key) => deps.store.isAnswered(key),
        timing: { now: deps.now, record: (read) => deps.store.recordRead(read) },
      })),
      delivering: Effect.sync(() => { if (taken.length > 0) deps.onQueued(); }),
    }, { concurrency: 'unbounded' });
    return { queued: taken.length, notes: [...listing.notes, ...(shown.changed === 0 ? [] : [`${shown.changed} 👀 changed`]), ...shown.failed].map((n) => `${source.id}: ${n}`) };
  });

  /** Every source, each whatever becomes of the others; the step fails, once they are all done, naming the ones that did. */
  const find = Effect.gen(function* () {
    const { done, failed } = yield* readEverySource({ sources: deps.sources, read: readSource });
    const notRead: string[] = [];
    for (const { source, failure } of failed) {
      const why = describeFailure(failure);
      const plain = failure instanceof SignInExpired || failure instanceof ServiceUnavailable || failure instanceof Refused ? failure.plain : 'the daemon hit a fault of its own; its log says which';
      notRead.push(`${source.id}: ${why}`);
      const wasWorking = yield* deps.store.listingFailed({ source, why, plain, at: deps.now() });
      if (wasWorking) console.error(`[comment watch] ${source.id} could not be read, and is tried again each turn: ${why}`);
    }
    const queued = done.reduce((n, d) => n + d.queued, 0);
    if (queued > 0) console.log(`[comment watch] queued ${queued} new comment${queued === 1 ? '' : 's'}`);
    if (notRead.length > 0) return yield* Effect.fail(`${queued} queued; not read: ${notRead.join('; ')}`);
    return { queued, notes: done.flatMap((d) => d.notes) };
  });

  const FIND = defineStep({ name: 'Find', runs: 'deterministic', shared: true, at, description: 'Reads every source the settings name, queues each new comment for an agent once, and shows 👀 on it until it is answered.', success: Read, reason: (r) => [`${r.queued} queued`, ...r.notes].join('; ') });
  const workflow = defineWorkflow({
    at, item: null, description: 'Reads every place this machine watches and queues each new comment for an agent.', steps: () => [FIND],
    graph: () => [
      { from: RUN_STARTS, to: FIND.name, when: 'each turn' },
      { from: FIND.name, to: RUN_ENDS, when: 'every source was read' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a source could not be read: the next turn reads it from where it was' },
    ],
  })(FIND_WORKFLOW, { payload: { turn: Schema.Finite }, idempotencyKey: ({ turn }) => String(turn), success: Read, error: Schema.String });

  return { workflow, layer: workflow.toLayer(() => FIND.run(find)) };
};
