import { A_STEP_FAILS, OutsideServiceUnavailable, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Schema } from 'effect';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore } from '../store/interface';
import { POST_WORKFLOW } from './post';

export const SETTLE_WORKFLOW = 'Settle plan';

const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String });

export const defineSettle = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  readonly rests: (item: string) => void;
  readonly now: () => number;
}) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const { settlements } = deps.store;
  const at = import.meta.path;
  const pick = defineStep({
    name: 'Pick', runs: 'deterministic', at, description: 'Takes an approved plan with a verified completion receipt.',
    success: Schema.Option(Schema.String), subject: (key) => Option.getOrNull(key),
  });
  const mark = defineStep({
    name: 'Mark plan', runs: 'deterministic', at, description: 'Adds ✅ to the original plan and records it.',
    success: Schema.String, reason: (result) => result,
  });
  const close = defineStep({
    name: 'Check thread', runs: 'deterministic', at, description: 'Closes an eligible Discord thread after checking for other work.',
    success: Schema.String, reason: (result) => result,
  });

  // Re-read authority inside each activity, even on replay. A stored Pick or Mark result cannot authorize a write.
  const apply = (key: string, action: 'mark' | 'close') => Effect.mapError(Effect.gen(function* () {
    const receipt = yield* settlements.get(key);
    if (Option.isNone(receipt)) return 'no pending receipt';
    const plan = receipt.value;
    const source = deps.sources.find((s) => s.id === plan.source);
    if (!source?.markPlan) return yield* Effect.fail(new OutsideServiceUnavailable({ service: plan.source, reason: 'plan source unavailable' }));
    if (action === 'mark') {
      if (plan.marked) return 'already marked';
      yield* source.markPlan(plan);
      yield* settlements.marked({ plan, at: deps.now() });
      return 'marked';
    }
    if (!plan.marked) return yield* Effect.fail('the plan has no recorded checkmark');
    const outcome = source.closePlanThread ? yield* source.closePlanThread({ plan, store: deps.store }) : 'marked, conversation stays open';
    yield* settlements.finish({ plan, at: deps.now(), outcome });
    return outcome;
  }), (error) => typeof error === 'string' || error._tag === 'WatchStoreError' || error._tag === 'OutsideServiceUnavailable'
    ? error : new OutsideServiceUnavailable({ service: error.service, reason: error.reason }));

  const workflow = defineWorkflow<typeof Outcome.Type>({
    at, item: 'plan', finishedWord: 'settled', description: 'Marks verified plans and closes Discord threads that have no outstanding work.',
    steps: () => [pick, mark, close], fedBy: [POST_WORKFLOW], picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'completed plans', items: yield* settlements.pending() }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: true }],
    graph: () => [
      { from: RUN_STARTS, to: pick.name, when: 'a completion was posted' },
      { from: pick.name, to: RUN_ENDS, when: 'nothing pending' },
      { from: pick.name, to: mark.name, when: 'a receipt is ready' },
      { from: mark.name, to: close.name, when: 'the mark is recorded' },
      { from: close.name, to: RUN_ENDS, when: 'closed or left open' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'retry from the last checkpoint' },
    ],
  })(SETTLE_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Outcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* pick.run(Effect.map(queueNow({ workflow: SETTLE_WORKFLOW, run }), (q) => Option.fromNullishOr(q[0]?.ref.item)));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing pending' };
    const item = picked.value;
    const rest = () => Effect.sync(() => deps.rests(item));
    yield* Effect.tapCause(mark.run(apply(item, 'mark')), rest);
    const outcome = yield* Effect.tapCause(close.run(apply(item, 'close')), rest);
    return { item, outcome };
  }));
  return { workflow, layer };
};
