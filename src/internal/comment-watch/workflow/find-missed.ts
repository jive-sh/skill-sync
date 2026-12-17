/**
 * FIND MISSED COMMENTS: one step in code, every hour on its schedule. It asks every source for the comments for an agent left in
 * the last 7 days that no read queued and that have no reply in their conversation (`IRecentHistory`), and queues each as
 * Find comments would have. A source reads its own history back, or says why it reads none; which medium it is, this step
 * never asks. The store keeps each comment once, by its key (`ICommentStore.takeMissed`), so nothing Find queued is queued
 * again, and no cursor moves.
 */
import { describeFailure, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Schema } from 'effect';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore } from '../store/interface';
import { classify, readEverySource } from './find';

export const MISSED_WORKFLOW = 'Find missed comments';
/** How far back each run reads. */
export const MISSED_WITHIN_SECONDS = 7 * 86_400;
/** How often it runs, and how long after the daemon starts it first does, as the platform's own workflows are scheduled. */
export const MISSED_SCHEDULE = { everySeconds: 3600, firstAfterSeconds: 300 } as const;

const Swept = Schema.Struct({ queued: Schema.Finite, notes: Schema.Array(Schema.String) });

export const defineFindMissed = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  /** Unix seconds. */
  readonly now: () => number;
  /** Something was queued: it can be delivered now. */
  readonly onQueued: () => void;
}) => {
  const { store, now } = deps;

  /** One source's recent history read, and what it found taken. */
  const readSource = (source: ICommentSource) => Effect.gen(function* () {
    const history = yield* source.unansweredSince({ since: now() - MISSED_WITHIN_SECONDS, cursor: yield* store.cursorOf(source.id), isKnown: (key) => store.isKnown(key) });
    if ('skipped' in history) return { queued: 0, notes: [`${source.id}: skipped: ${history.skipped}`] };
    const taken = yield* store.takeMissed({ source: source.id, events: history.listed, classify: classify({ source, store }), at: now() });
    if (taken.length > 0) deps.onQueued();
    return { queued: taken.length, notes: [...history.notes, `${taken.length} queued`].map((note) => `${source.id}: ${note}`) };
  });

  /** Every source, each whatever becomes of the others; the step fails, once they are all done, naming the ones that did. */
  const sweep = Effect.gen(function* () {
    const { done, failed } = yield* readEverySource({ sources: deps.sources, read: readSource });
    const queued = done.reduce((n, d) => n + d.queued, 0);
    if (queued > 0) console.log(`[comment watch] the hourly sweep queued ${queued} missed comment${queued === 1 ? '' : 's'}`);
    if (failed.length > 0) return yield* Effect.fail(`${queued} queued; not read: ${failed.map(({ source, failure }) => `${source.id}: ${describeFailure(failure)}`).join('; ')}`);
    return { queued, notes: done.flatMap((d) => d.notes) };
  });

  return deps.platform.steps.oneStepWorkflow({
    at: import.meta.path,
    description: `Every hour: reads the last ${MISSED_WITHIN_SECONDS / 86_400} days of every place this machine watches again, and queues each comment for an agent that no read queued and that has no reply.`,
    stepDescription: 'Asks each source for the comments for an agent its reads passed that have no reply, or why it reads none, and queues each once.',
    reason: (swept) => [`${swept.queued} queued`, ...swept.notes].join('; '),
  }, MISSED_WORKFLOW, 'Re-read', Swept, sweep);
};
