/**
 * SETTLE PLAN: one run a settle signal Find read, in code (`settlement.ts`): a `clanker COMPLETE` anywhere in the discussion,
 * or a ✅ (🎉 on GitHub) on its first post or on the agent's latest **Done**, whoever gave it and whenever. A discussion is
 * settled once, by the first signal for it: its source settles it as it can (`IConversationSettlement`) and says what it did;
 * the workflow knows no more of it. One the source refuses leaves the discussion open.
 *
 * A comment in a settled discussion gets the watch's own fixed reply (`find.ts`), and once that is posted a signal to settle
 * it again: the source settles it once more the same way, since the reply may have reopened it (a Doc's comment). That never
 * counts as the discussion's settlement.
 */
import { A_STEP_FAILS, OutsideServiceUnavailable, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Result, Schema } from 'effect';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore, KeptSignal } from '../store/interface';
import { FIND_WORKFLOW } from './find';

export const SETTLE_WORKFLOW = 'Settle plan';

const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String });
const Checked = Schema.Struct({ ready: Schema.Boolean, why: Schema.String });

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
    name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the queue of settle signals.',
    success: Schema.Option(Schema.String), subject: (key) => Option.getOrNull(key),
  });
  const check = defineStep({
    name: 'Check work', runs: 'deterministic', at,
    description: 'Checks that the discussion is not settled already, unless the signal settles it again after the watch answered a comment there.',
    success: Checked, reason: (checked) => checked.why,
  });
  const settle = defineStep({
    name: 'Settle', runs: 'deterministic', at, description: "Has the discussion's source settle it, once, and records what it did.",
    success: Schema.String, reason: (result) => result,
  });

  /** Why a signal settles nothing: its discussion was settled by another; none where it settles it, or settles it again. */
  const keptOpen = (signal: KeptSignal) => Effect.gen(function* () {
    if (signal.again) return Option.none<string>();
    return Option.map(yield* settlements.settledBy(signal), (outcome) => `already settled: ${outcome}`);
  });

  /** A signal acted on, or why not. What it says is recorded with it, once. */
  const finished = (input: { readonly key: string; readonly outcome: string; readonly settled: boolean }) =>
    Effect.as(Effect.gen(() => settlements.finish({ ...input, at: deps.now() })), input.outcome);

  // Re-read the signal and the records inside each step, even on replay: a stored Pick or Check result settles nothing.
  const checkWork = (key: string) => Effect.gen(function* () {
    const signal = yield* settlements.get(key, deps.now());
    if (Option.isNone(signal)) return { ready: false, why: 'it was acted on already' };
    const why = yield* keptOpen(signal.value);
    if (Option.isSome(why)) return { ready: false, why: yield* finished({ key, outcome: why.value, settled: false }) };
    return { ready: true, why: signal.value.said };
  });

  const apply = (key: string) => Effect.gen(function* () {
    for (;;) {
      const maybeSignal = yield* settlements.get(key, deps.now());
      if (Option.isNone(maybeSignal)) return 'it was acted on already';
      const signal = maybeSignal.value;
      const why = yield* keptOpen(signal);
      if (Option.isSome(why)) return yield* finished({ key, outcome: why.value, settled: false });
      const source = deps.sources.find((s) => s.id === signal.source);
      if (source === undefined) return yield* finished({ key, outcome: `not settled: this machine no longer watches ${signal.url}`, settled: false });
      const result = yield* Effect.result(Effect.gen(() => source.settle(signal)));
      if (Result.isFailure(result)) {
        const failure = result.failure;
        // One the service will not do is never tried again; one it cannot do now is, from this step.
        if (failure._tag === 'Refused') return yield* finished({ key, outcome: `not settled: ${failure.plain}`, settled: false });
        return yield* Effect.fail(new OutsideServiceUnavailable({ service: failure.service, reason: failure.reason }));
      }
      if ('open' in result.success) return yield* finished({ key, outcome: `left open: ${result.success.open}`, settled: false });
      const { settled: outcome, resumeWith, resumeAfterSeconds } = result.success;
      if (resumeWith === undefined) return yield* finished({ key, outcome, settled: true });
      const delay = resumeAfterSeconds === undefined ? {} : { resumeAt: deps.now() + resumeAfterSeconds };
      if (!(yield* settlements.advance({ signal, ref: resumeWith, outcome, ...delay }))) return 'the signal changed while settling';
      if (resumeAfterSeconds !== undefined) return outcome;
    }
  });

  const workflow = defineWorkflow<typeof Outcome.Type>({
    at, item: 'discussion', finishedWord: 'settled', description: 'Settles each discussion a person signals is finished, once, and again after the watch answers a comment there.',
    steps: () => [pick, check, settle], fedBy: [FIND_WORKFLOW], picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'settle signals', items: yield* settlements.pending(deps.now()) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: true }],
    graph: () => [
      { from: RUN_STARTS, to: pick.name, when: 'a settle signal was found' },
      { from: pick.name, to: RUN_ENDS, when: 'nothing pending' },
      { from: pick.name, to: check.name, when: 'a signal picked' },
      { from: check.name, to: RUN_ENDS, when: 'settled already' },
      { from: check.name, to: settle.name, when: 'not settled yet, or to settle again' },
      { from: settle.name, to: RUN_ENDS, when: 'settled, left open or refused' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'retry from the last checkpoint' },
    ],
  })(SETTLE_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Outcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* pick.run(Effect.map(queueNow({ workflow: SETTLE_WORKFLOW, run }), (q) => Option.fromNullishOr(q[0]?.ref.item)));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing pending' };
    const item = picked.value;
    const rest = () => Effect.sync(() => deps.rests(item));
    const checked = yield* Effect.tapCause(check.run(checkWork(item)), rest);
    if (!checked.ready) return { item, outcome: checked.why };
    const outcome = yield* Effect.tapCause(settle.run(apply(item)), rest);
    return { item, outcome };
  }));
  return { workflow, layer };
};
