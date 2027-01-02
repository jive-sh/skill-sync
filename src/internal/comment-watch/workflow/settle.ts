/**
 * SETTLE PLAN: one run a settle signal Find read, in code (`settlement.ts`): a `clanker COMPLETE` anywhere in the discussion,
 * a ✅ (🎉 on GitHub) on its first post or on the agent's latest **Done**, or a person's resolve with the place's own
 * control, whoever gave it and whenever. A discussion is settled once, by the first signal for it. On every source the
 * workflow first posts there that the conversation is being resolved, once, but where a person resolved it themselves, then
 * has the source settle it as it can (`IConversationSettlement`) and say what it did; the workflow knows no more of it. One
 * the source refuses leaves the discussion open. One it lacks a permission for leaves it open too, and the workflow posts
 * there which permission is missing and how to give it. A signal given after that tries again.
 *
 * A discussion its place still shows open after that is settled again on each poll (`reconcile.ts`), by the same signal: a
 * reply or a person reopened it. It is not announced again. One a later request opened again (`find.ts`) is settled anew, by
 * the next signal.
 */
import { FIND_WORKFLOW, SETTLE_WORKFLOW } from './names';
import { action, activity, enqueued } from '../../workflow-activity';
import { A_STEP_FAILS, OutsideServiceUnavailable, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import { missingPermissionNotice, RESOLVING } from '../protocol';
import { resolveSignalKey } from '../settlement';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore, KeptSignal } from '../store/interface';
import { postSettlementNotice } from './settlement-notice';

export { SETTLE_WORKFLOW };

const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String });
const Checked = Schema.Struct({ ready: Schema.Boolean, why: Schema.String });
const Missing = Schema.Struct({ permission: Schema.String, grant: Schema.String });
const Applied = Schema.Struct({ outcome: Schema.String, missing: Schema.NullOr(Missing) });

const ACTED_ON = 'it was acted on already';

export const defineSettle = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  /** The agent's name in comments, which the notice of a missing permission says to answer with. */
  readonly tag: string;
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
    description: 'Checks that no other signal settled the discussion.',
    success: Checked, reason: (checked) => checked.why,
  });
  const announce = defineStep({
    name: 'Say it is being resolved', runs: 'deterministic', at, description: 'Posts in the discussion, once, that it is marked as done and is being resolved.',
    success: Schema.String, reason: (result) => result,
  });
  const settle = defineStep({
    name: 'Settle', runs: 'deterministic', at, description: "Has the discussion's source settle it, once, and records what it did.",
    success: Applied, reason: (applied) => applied.outcome,
  });
  const explain = defineStep({
    name: 'Say which permission is missing', runs: 'deterministic', at,
    description: 'Posts in the discussion, once, which permission is missing to settle it and how to give it, and leaves the discussion open.',
    success: Schema.String, reason: (result) => result,
  });
  const postNotice = postSettlementNotice({ settlements, tag: deps.tag, now: deps.now });
  const sourceOf = (signal: KeptSignal) => EffectArray.findFirst(deps.sources, (s) => s.id === signal.source);

  /** Why a signal settles nothing: its discussion was settled by another; none where it settles it. */
  const keptOpen = (signal: KeptSignal) => Effect.gen(function* () {
    const maybeSettled = Option.map(yield* settlements.settledBy(signal), (outcome) => `already settled: ${outcome}`);
    return Option.isSome(maybeSettled) ? maybeSettled : yield* settlements.leftOpenWith(signal);
  });

  /** A signal acted on, or why not. What it says is recorded with it, once. */
  const finished = (input: { readonly key: string; readonly outcome: string; readonly settled: boolean }) =>
    Effect.as(Effect.gen(() => settlements.finish({ ...input, at: deps.now() })), input.outcome);

  // Re-read the signal and the records inside each step, even on replay: a stored Pick or Check result settles nothing.
  const checkWork = (key: string) => Effect.gen(function* () {
    const signal = yield* settlements.get(key, deps.now());
    if (Option.isNone(signal)) return { ready: false, why: ACTED_ON };
    const why = yield* keptOpen(signal.value);
    if (Option.isSome(why)) return { ready: false, why: yield* finished({ key, outcome: why.value, settled: false }) };
    return { ready: true, why: signal.value.said };
  });

  const announceResolving = (key: string) => Effect.gen(function* () {
    const maybeSignal = yield* settlements.get(key, deps.now());
    if (Option.isNone(maybeSignal)) return ACTED_ON;
    const signal = maybeSignal.value;
    if (signal.begun) return 'not posted: its source is settling it already';
    // A person resolved it, and saw it resolved: a post would open it again, and after they reopen it, say nothing new.
    if (signal.key === resolveSignalKey(signal)) return 'not posted: a person resolved it';
    const maybeSource = sourceOf(signal);
    if (Option.isNone(maybeSource)) return 'not posted: this machine no longer watches it';
    return yield* postNotice({ source: maybeSource.value, signal, notice: 'resolving', text: RESOLVING });
  });

  const noMissing = Option.getOrNull(Option.none<typeof Missing.Type>());
  const apply = (key: string) => Effect.gen(function* () {
    const ended = (input: { readonly outcome: string; readonly settled: boolean }) =>
      Effect.map(finished({ key, ...input }), (outcome) => ({ outcome, missing: noMissing }));
    for (;;) {
      const maybeSignal = yield* settlements.get(key, deps.now());
      if (Option.isNone(maybeSignal)) return { outcome: ACTED_ON, missing: noMissing };
      const signal = maybeSignal.value;
      const why = yield* keptOpen(signal);
      if (Option.isSome(why)) return yield* ended({ outcome: why.value, settled: false });
      const maybeSource = sourceOf(signal);
      if (Option.isNone(maybeSource)) return yield* ended({ outcome: `not settled: this machine no longer watches ${signal.url}`, settled: false });
      const result = yield* Effect.result(Effect.gen(() => maybeSource.value.settle(signal)));
      if (Result.isFailure(result)) {
        const failure = result.failure;
        // One the service will not do is never tried again; one it cannot do now is, from this step.
        if (failure._tag === 'Refused') return yield* ended({ outcome: `not settled: ${failure.plain}`, settled: false });
        return yield* Effect.fail(new OutsideServiceUnavailable({ service: failure.service, reason: failure.reason }));
      }
      if ('open' in result.success) return yield* ended({ outcome: `left open: ${result.success.open}`, settled: false });
      // The next step finishes the signal once it has said so in the discussion.
      if ('missing' in result.success) {
        const { permission, grant } = result.success.missing;
        return { outcome: `left open: I need ${permission}`, missing: { permission, grant } };
      }
      const { settled: outcome } = result.success;
      const maybeResumeWith = Option.fromUndefinedOr(result.success.resumeWith);
      const maybeResumeAfterSeconds = Option.fromUndefinedOr(result.success.resumeAfterSeconds);
      if (Option.isNone(maybeResumeWith)) return yield* ended({ outcome, settled: true });
      const delay = Option.match(maybeResumeAfterSeconds, {
        onNone: () => ({}),
        onSome: (seconds) => ({ resumeAt: deps.now() + seconds }),
      });
      if (!(yield* settlements.advance({ signal, ref: maybeResumeWith.value, outcome, ...delay }))) return { outcome: 'the signal changed while settling', missing: noMissing };
      if (Option.isSome(maybeResumeAfterSeconds)) return { outcome, missing: noMissing };
    }
  });

  const explainMissing = (input: { readonly key: string; readonly outcome: string; readonly missing: typeof Missing.Type }) => Effect.gen(function* () {
    const { key, outcome, missing } = input;
    const maybeSignal = yield* settlements.get(key, deps.now());
    if (Option.isNone(maybeSignal)) return ACTED_ON;
    const signal = maybeSignal.value;
    const maybeSource = sourceOf(signal);
    const notice = Option.isNone(maybeSource) ? 'not posted: this machine no longer watches it'
      : yield* postNotice({ source: maybeSource.value, signal, notice: 'missing permission', text: missingPermissionNotice({ ...missing, tag: deps.tag }) });
    yield* finished({ key, outcome, settled: false });
    return notice;
  });

  const workflow = defineWorkflow<typeof Outcome.Type>({
    at, item: 'discussion', finishedWord: 'settled', description: 'Settles each discussion a person signals is finished, and again while its place still shows it open. It says in the discussion that it is being resolved, or which permission is missing.',
    steps: () => [
      activity({ step: pick, inputs: [enqueued], question: 'Is a signal waiting?' }),
      activity({ step: check, question: 'Is the discussion still open?' }),
      activity({ step: announce, effects: [action('discussion', 'create resolving notice')] }),
      activity({ step: settle, question: 'Is a permission missing?', effects: [action('discussion', 'resolve')] }),
      activity({ step: explain, effects: [action('discussion', 'create permission notice')] }),
    ], fedBy: [FIND_WORKFLOW], picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'settle signals', items: yield* settlements.pending(deps.now()) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => Option.match(Option.fromNullOr(o.item), {
      onNone: () => [],
      onSome: (subject) => [{ subject, outcome: o.outcome, finished: true }],
    }),
    graph: () => [
      { from: RUN_STARTS, to: pick.name, when: 'a settle signal was found' },
      { from: pick.name, to: RUN_ENDS, when: 'nothing pending' },
      { from: pick.name, to: check.name, when: 'a signal picked' },
      { from: check.name, to: RUN_ENDS, when: 'settled by another signal' },
      { from: check.name, to: announce.name, when: 'not settled by another signal' },
      { from: announce.name, to: settle.name, when: 'posted, or the discussion takes no post' },
      { from: settle.name, to: RUN_ENDS, when: 'settled, left open or refused' },
      { from: settle.name, to: explain.name, when: 'a permission is missing' },
      { from: explain.name, to: RUN_ENDS, when: 'left open' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'retry from the last checkpoint' },
    ],
  })(SETTLE_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Outcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* pick.run(Effect.map(
      queueNow({ workflow: SETTLE_WORKFLOW, run }),
      (q) => Option.flatMap(EffectArray.head(q), (entry) => Option.fromNullishOr(entry.ref.item)),
    ));
    if (Option.isNone(picked)) return { item: Option.getOrNull(Option.none<string>()), outcome: 'nothing pending' };
    const item = picked.value;
    const rest = () => Effect.sync(() => deps.rests(item));
    const checked = yield* Effect.tapCause(check.run(checkWork(item)), rest);
    if (!checked.ready) return { item, outcome: checked.why };
    yield* Effect.tapCause(announce.run(announceResolving(item)), rest);
    const { outcome, missing } = yield* Effect.tapCause(settle.run(apply(item)), rest);
    const maybeMissing = Option.fromNullOr(missing);
    if (Option.isSome(maybeMissing)) yield* Effect.tapCause(explain.run(explainMissing({ key: item, outcome, missing: maybeMissing.value })), rest);
    return { item, outcome };
  }));
  return { workflow, layer };
};
