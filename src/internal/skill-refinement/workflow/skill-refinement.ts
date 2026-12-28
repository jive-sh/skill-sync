/** The SQLite adapter owns queue admission and retry timing. The package owns the steps, graph and execution. */
import { refinement, refinementVersion, skillRefinement } from 'skill-sync-managed-runtime';
import type { refinementModels } from '../model-bindings';
import { jev } from 'skill-sync-managed-runtime/activity';
import { activity } from '../../workflow-activity';
import { RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Schema, Struct } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { WriterGroup, type WriterSelection } from '../../writer/selection';
import { shaOf } from '../skills/skill-text';
import type { Intake } from '../feedback/intake';
import type { WorkflowFolders } from '../paths';
import { localHost, readJson, writeJson } from './local-host';
import { canRetryWithAlternate, retryAt, retryInput, writerHeldUntil, type Outcome as NotedOutcome } from './retry';

export const {
  WORKFLOW, WORKFLOW_DESCRIPTION, OWNING_SKILL, installationEffects, Calibration, Chosen, Ranked,
  draftSystem, draftVersion, chanceOfGain, draftPrompt, failureReasons, placeBySkill, rank, reviseDraftPrompt, meetsActionBar,
} = refinement;
// SQLite holds these two results with their fields in this order.
const { costUsd: draftCost, ...draftedFields } = refinement.Drafted.fields;
export const Drafted = Schema.Struct({ ...draftedFields, costUsd: draftCost });
const { file, replies, costUsd, ...reuse } = refinement.Replies.fields;
export const Replies = Schema.Struct({ file, replies, costUsd, ...reuse });
export const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean });
export type Outcome = typeof Outcome.Type;
export type Chosen = typeof Chosen.Type;
export type Drafted = typeof Drafted.Type;
export type Replies = typeof Replies.Type;
export const chooseExamples = (input: Parameters<typeof refinement.chooseExamples>[0]) => refinement.chooseExamples(input, localHost);

export interface SkillRefinementDeps {
  readonly platform: WorkflowPlatform<never>;
  readonly intake: Intake;
  readonly folders: WorkflowFolders;
  /** The Opus judge's grades of the original replies (`evals/opus-judge-original.json`), the bar a new judge must meet. */
  readonly opusJudgeGrades: ReadonlyArray<{ readonly case: string; readonly pass: boolean }>;
  /** The evals' original action-judge prompt's grades of the action originals (`evals/opus-action-judge-original.json`). */
  readonly opusActionJudgeGrades: ReadonlyArray<{ readonly case: string; readonly pass: boolean }>;
  /** What decides a task's inputs beyond its own text: the judge's and writer's versions, and whether Jev is reachable. */
  readonly configFingerprint: () => string;
  /** The time now, unix seconds: when a failed item's retry time has passed (`retry.ts`). */
  readonly now: () => number;
  readonly writers?: WriterSelection | undefined;
  /** The models the agent steps run on, as the platform records them: Jev for the steps only Jev answers, the writer for the rest. */
  readonly models: ReturnType<typeof refinementModels>;
}

/**
 * The outcome 0.10.4 to 0.14.0 noted, blocking the item's task, when the current skill failed the item's own case. Every
 * feedback item is one the current skill fails, so from 2026-12-02 to 2026-12-05 it held nearly all of them and none
 * installed. No run notes it now; a task still blocked on it is requeued at once (`retryFallsDue`).
 */
const HELD_BASELINE = "A/B held: the current skill did not pass the item's own case";

export const defineSkillRefinement = (deps: SkillRefinementDeps) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const at = import.meta.path;
  // SQLite hashes the local adapter file. A package-only upgrade must also unblock failed items.
  const codeVersion = () => `${refinementVersion}+${deps.platform.steps.versionOf(WORKFLOW).version}`;

  const { steps: definition } = refinement;
  const steps = {
    PICK: defineStep({ ...definition.PICK, at, subject: Option.getOrNull }),
    CALIBRATE: defineStep({ ...definition.CALIBRATE, at }),
    CLASSIFY: defineStep({ ...definition.CLASSIFY, at, model: deps.models.jev }),
    DRAFT: defineStep({ ...definition.DRAFT, success: Drafted, at }),
    CHOOSE: defineStep({ ...definition.CHOOSE, at, model: deps.models.jev }),
    RETIRE: defineStep({ ...definition.RETIRE, at, model: deps.models.jev }),
    AB: defineStep({ ...definition.AB, success: Replies, at }),
    JUDGE: defineStep({ ...definition.JUDGE, at }),
    INSTALL: defineStep({ ...definition.INSTALL, at, model: deps.models.jev, writes: [] }),
  } satisfies Record<keyof typeof definition, unknown>;
  const { PICK, JUDGE } = steps;
  // Provide the group inside the recorded SQLite activity so concurrent retries cannot change one another's order.
  const scoped = (group: string) => <A, E, R>(call: Effect.Effect<A, E, R>) => Effect.provideService(call, WriterGroup, group);
  /** SQLite holds a calibration without the verdicts that this machine's own copy of it has. */
  const calibrateOn = <E, R>(call: Effect.Effect<typeof Calibration.Type, E, R>) => Effect.map(
    scoped(definition.CALIBRATE.modelGroup)(call), (calibration) => ({ ...calibration, verdicts: Option.none(), actions: Option.none() }));
  const draftOn = scoped(definition.DRAFT.modelGroup);
  const compareOn = scoped(definition.AB.modelGroup);
  const judgeOn = scoped(definition.JUDGE.modelGroup);
  /** A step's first call in a run has no number in SQLite. */
  const nth = (call: number) => call === 1 ? undefined : { call };
  const routed = {
    CALIBRATE: { run: (execute, call) => steps.CALIBRATE.run(calibrateOn(execute), nth(call)) },
    CLASSIFY: { run: (execute, call) => steps.CLASSIFY.run(execute, nth(call)) },
    DRAFT: { run: (execute, call) => steps.DRAFT.run(draftOn(execute), nth(call)) },
    CHOOSE: { run: (execute, call) => steps.CHOOSE.run(execute, nth(call)) },
    RETIRE: { run: (execute, call) => steps.RETIRE.run(execute, nth(call)) },
    AB: { run: (execute, call) => steps.AB.run(compareOn(execute), nth(call)) },
    JUDGE: { run: (execute, call) => steps.JUDGE.run(judgeOn(execute), nth(call)) },
    INSTALL: { run: (execute, call) => steps.INSTALL.run(execute, nth(call)) },
  } satisfies refinement.Activities<unknown, unknown>;
  const display = refinement.activityOf({ jev, models: [] });
  const { runFeedback, calibrate, calibrationLine, ab, judge } = refinement.refinementSteps({
    ...deps, host: localHost, maybeWriters: Option.fromUndefinedOr(deps.writers), maybeCheckpoint: Option.none(),
  });

  /** Pick: the queue's head, the platform's order. */
  const pick = (run: string) => Effect.map(queueNow({ workflow: WORKFLOW, run }), (queue) => Option.fromNullishOr(queue[0]?.ref.item));

  /** An item's outcomes, oldest first, as the platform noted them. */
  const outcomesOf = (item: string) => Effect.map(
    Effect.orElseSucceed(deps.platform.tasks.taskNotes({ workflow: WORKFLOW, item }), () => []),
    (notes): ReadonlyArray<NotedOutcome> => notes.filter((n) => n.kind === 'outcome').map((n) => ({ why: n.why, at: n.at })),
  );

  /**
   * Whether an open item's retry time falls after `from` and by `to` (unix seconds): its waiting Pick is woken then, as nothing else wakes it.
   * An item blocked for its failed tries also goes back to its queue once the workflow's code has changed since: a failure
   * the workflow's own code caused (Jev refusing 255 sections or more, Install failing on a missing history file) blocked
   * 111 items across three machines by 2026-12-09, and the release fixing it gave them no run. Once per version of the code,
   * so an item that still fails is blocked again after its tries.
   */
  const retryFallsDue = (input: { readonly from: number; readonly to: number }) => Effect.orElseSucceed(Effect.gen(function* () {
    const writers = deps.writers === undefined ? undefined : (yield* Effect.promise(deps.writers.available)).map((w) => w.tool);
    const codeNow = `Run again: the workflow's code is now version ${codeVersion()}, which none of its failed tries ran`;
    let due = false;
    for (const id of yield* deps.intake.open()) {
      const task = { workflow: WORKFLOW, item: id };
      const status = yield* deps.platform.tasks.statusOf(task);
      if (status.status === 'blocked' && status.noted.why !== null && /^\d+ failed tries$/.test(status.noted.why)) {
        const notes = yield* deps.platform.tasks.taskNotes(task);
        if (!notes.some((n) => n.why === codeNow)) {
          yield* deps.platform.tasks.requeue({ task, by: { workflow: WORKFLOW, run: null, step: PICK.name }, why: codeNow });
          due = true;
        }
      }
      const newest = (yield* outcomesOf(id)).at(-1);
      if (newest?.why.startsWith(HELD_BASELINE)) {
        const task = { workflow: WORKFLOW, item: id };
        const status = yield* deps.platform.tasks.statusOf(task);
        if (status.status === 'blocked' && status.noted.why === HELD_BASELINE) {
          yield* deps.platform.tasks.requeue({ task, by: { workflow: WORKFLOW, run: null, step: JUDGE.name }, why: 'Run again: 0.10.4 to 0.14.0 held every item whose current skill failed its own case' });
          due = true;
        }
      }
      const at = newest === undefined ? null : retryAt(newest);
      if (at !== null && at > input.from && at <= input.to) due = true;
      if (newest !== undefined && canRetryWithAlternate(newest, writers)) due = true;
    }
    return due;
  }), () => false);

  const workflow = defineWorkflow<Outcome>({
    at, item: 'feedback item', finishedWord: 'installed',
    // Draft, A/B and the Opus judge in Calibrate and Judge run on the writer; Classify, Choose examples and Install set Jev.
    model: deps.models.writer,
    description: WORKFLOW_DESCRIPTION,
    steps: () => Struct.keys(definition).map(key => activity({
      step: steps[key], ...display[key],
      ...(key === 'PICK' ? {} : { routing: deps.models, modelGroup: definition[key].modelGroup }),
    })),
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.map(deps.intake.open(), (open) => ({ lines: [{ label: 'feedback items to install', items: open }], waits: [] })), () => ({ lines: [], waits: [] })),
    // An item that failed on Jev or the generative model also runs on the retry time that failure gives it (`retry.ts`).
    taskInputs: () => Effect.orElseSucceed(Effect.gen(function* () {
      const open = yield* deps.intake.open();
      const now = deps.now();
      const code = codeVersion();
      const out = new Map<string, { readonly fingerprint: string }>();
      const writers = deps.writers === undefined ? undefined : (yield* Effect.promise(deps.writers.available)).map((w) => w.tool);
      for (const id of open) {
        const outcomes = yield* outcomesOf(id);
        const newest = outcomes.at(-1);
        const file = path.join(deps.folders.local, 'writer-retries', shaOf(id) + '.json');
        let unlocked = fs.existsSync(file) ? yield* readJson<ReadonlyArray<number>>(file) : [];
        if (newest !== undefined && !unlocked.includes(newest.at) && canRetryWithAlternate(newest, writers)
          && (retryAt(newest) ?? now) > now) {
          unlocked = [...unlocked, newest.at];
          yield* writeJson(file, unlocked);
        }
        const retry = retryInput({ outcomes, now, unlocked });
        // An item no writer could take waits for the reset its failure states while still no writer is free: a skill edit
        // changes its inputs, but no run can make progress before then. On panda, 2026-12-09, each edit reopened all 69
        // usage-limited items, 3,324 Classify failures in a day.
        const held = writers !== undefined && writers.length === 0 && newest !== undefined && writerHeldUntil(newest) > now
          ? (yield* deps.platform.tasks.statusOf({ workflow: WORKFLOW, item: id })).noted.inputs
          : null;
        if (held !== null) {
          out.set(id, { fingerprint: held });
          continue;
        }
        // The workflow's code is one of its inputs: a release that fixes a step gives an item blocked for nothing new a run.
        out.set(id, { fingerprint: shaOf(`${yield* deps.intake.text(id)}\n${deps.configFingerprint()}\ncode ${code}${retry === null ? '' : `\nretry at ${retry}`}`) });
      }
      return out as ReadonlyMap<string, { readonly fingerprint: string }>;
    }), () => new Map()),
    outcomes: (o) => (o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: o.finished }]),
    graph: () => refinement.graph({ RUN_STARTS, RUN_ENDS, A_STEP_FAILS, compiled: skillRefinement.graph }),
  })(WORKFLOW, {
    payload: { run: Schema.String },
    idempotencyKey: ({ run }) => run,
    success: Outcome,
    error: Schema.String,
  });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing picked', finished: false };
    return yield* runFeedback({ item: picked.value, run, steps: routed });
  }));

  return {
    workflow, layer, retryFallsDue, steps,
    /** What Skill consolidation runs the same way: the judges' calibration, A/B and Judge (`consolidation.ts`). */
    parts: {
      calibrate: () => calibrateOn(calibrate()), calibrationLine,
      ab: (input: Parameters<typeof ab>[0]) => compareOn(ab(input)),
      judge: (input: Parameters<typeof judge>[0]) => judgeOn(judge(input)),
    },
  };
};
