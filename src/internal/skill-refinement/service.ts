/**
 * THE SKILL REFINEMENT RUNNER: hosts the workflow engine inside the skill-sync daemon and keeps the workflow's runs going.
 * Each turn it reads the intake (the workflow's list of work) and starts the runs the workflow's run limit keeps above those
 * going (`planRunStarts`). A turn runs when an item lands in the intake, when a run ends, and otherwise every minute as the
 * fallback. The daemon starts it (`startSkillRefinement`), reports what the platform's dashboard shows (`pageData`) and
 * passes on the dashboard's limit changes (`setLimit`).
 *
 * Configuration, read once at the start: `TYPESAFE_API_KEY` (or the skill folder's `typesafe-api-key` file) for Jev, the
 * inference subscriptions every generative call runs on, in their order (`inferenceSubscriptions` in the settings file,
 * `writer/subscriptions.ts`), and `SKILL_REFINEMENT_CLAUDE_CONFIG_DIR`, the Claude Code config folder whose copy of the
 * skill the runner works from (by default the account folder holding it, `locateSkillCopy`). Nothing here names a machine.
 */
import { runner } from '../local-platform';
import { z } from 'zod';
import type { WorkflowHost } from '../workflows';
import {
  claimsCounting,
  describeFailure, KEEP_RUNNING_EVERY_SECONDS, newRunId, oneTurnAtATime, planRunStarts, runsNow, START_LIMIT_SECONDS, TURN_LIMIT_MS,
} from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Layer, ManagedRuntime, Option, pipe, Scope } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeVersion } from './evals/cases';
import { itemId, makeIntake } from './feedback/intake';
import { importLegacyFeedback } from './feedback/import-legacy';
import { makeFeedbackOutbox, openOutboxDatabase, type FeedbackToSend } from './feedback/outbox';
import { makeManagedIntake } from './feedback/managed-intake';
import { makeManagedRetraction, retractFeedback, type RetractionOutcome, type RetractionRefused } from './feedback/retraction';
import { makeManagedWorkerFiles } from './managed-worker-files';
import type { ManagedUsage } from './managed-usage';
import type { OrganizationSiteSender } from './managed-worker-credentials';
import { managedWriter, type ManagedWriter } from './managed-writer';
import { describeManagedFailure, runManagedWorker, type ManagedOperation } from './managed-worker-loop';
import { FALLBACK_FOR_MS, makeManagedWaiter, SYSTEM_CLOCK, Wakes, type AwaitLiveAnswer } from './managed-wait';
import { describeManagedStep, type ManagedTurn } from './managed-step-log';
import { JEV_MODEL, JevLive, typesafeApiKeyFrom } from '../jev/impl';
import { classifierBinding, draftingNotRunning, refinementModels, refinementWriters } from './model-bindings';
import { engineDatabase, installedFolder, intakeFolder, locateSkillCopy, machineIntakeFolders, platformDatabase, runFolder, type WorkflowFolders } from './paths';
import OPUS_JUDGE_ORIGINAL from './evals/opus-judge-original.json';
import OPUS_ACTION_JUDGE_ORIGINAL from './evals/opus-action-judge-original.json';
import { skillRefinementPlatform } from './platform';
import { thinQueueHistory } from './queue-history';
import { SkillFiles, SkillFilesLive, skillsTextSha, type AddToSynced, type SyncedNames, type SyncedSkills } from './skills/skill-text';
import type { Jev } from '../jev/interface';
import { defineSkillRefinement, draftVersion, WORKFLOW } from './workflow/skill-refinement';
import { Writer } from '../writer/interface';
import { describeSubscriptions, readInferenceSubscriptions, type InferenceSubscriptionSetting } from '../writer/subscriptions';
import type { WriterSelection } from '../writer/selection';
import { openToRead } from '../database';
import { setWorkflowLimit, startLimits } from '../workflow-limits';
import type { LimitChange, RefinementPageData } from '../wire';

export interface ServiceConfig {
  readonly folders: WorkflowFolders;
  /** Jev's API key, read when used; empty while none is set, so its steps fail with that reason. */
  readonly typesafeApiKey: () => string;
  readonly jevModel: string;
  /** The machine accounts available to bind to the workflow's declared resources. */
  readonly subscriptions: ReadonlyArray<InferenceSubscriptionSetting>;
  /** The Opus judge's grades of the original replies, the bar Jev is calibrated against. */
  readonly opusJudgeGrades: ReadonlyArray<{ readonly case: string; readonly pass: boolean }>;
  /** The evals' original action-judge prompt's grades of the action originals, the bar the action judge is held to. */
  readonly opusActionJudgeGrades: ReadonlyArray<{ readonly case: string; readonly pass: boolean }>;
  /** Every intake the items are read from (`machineIntakeFolders`). */
  readonly intakes: ReadonlyArray<string>;
  /** The time now, unix seconds, which decides when a failed item runs again (`retry.ts`); a test gives its own clock. */
  readonly now?: () => number;
}

/**
 * EACH WORKFLOW STARTS AT ONE RUN AND ONE AGENT (`spawn-subthread` section 2, step 3): set once, never changed here; the
 * owner changes them in the `workflow_budgets` table.
 */
const STARTING_LIMITS = [{ workflow: WORKFLOW, agents: 1 }];

/** The workflow, its engine and its modules, on one machine's folders; a test gives fake modules. */
export const makeService = (config: ServiceConfig, modules: Layer.Layer<Jev | Writer | SkillFiles>, legacyCutOver: () => Promise<boolean> = async () => false, writers?: WriterSelection) => {
  const { folders } = config;
  fs.mkdirSync(intakeFolder(folders), { recursive: true });
  const platform = skillRefinementPlatform(folders);
  const intake = makeIntake({ intake: intakeFolder(folders), intakes: config.intakes, installed: installedFolder(folders) });
  // Everything a run reads beyond the item: an item that ended without an install runs again once any of it changes.
  // A key put in place queues the items its absence stopped; a change to Draft or the judge queues every item that
  // ended under the old one; an edit to a skill (an install, another machine's edit pulled) queues those that would draft on it.
  const now = Option.getOrElse(Option.fromUndefinedOr(config.now), () => () => Date.now() / 1000);
  const configFingerprint = () => JSON.stringify({
    judge: judgeVersion(), draft: draftVersion(), skills: skillsTextSha(folders.skills),
    jev: config.jevModel, jevKeySet: Option.isSome(Option.fromUndefinedOr(classifierBinding(config))), subscriptions: describeSubscriptions(config.subscriptions),
    bindings: config.subscriptions.map(({ resource, connector }) => [resource, connector]),
  });
  const models = refinementModels(config, writers);
  const maintenance = defineSkillRefinement({ platform, intake, folders, opusJudgeGrades: config.opusJudgeGrades, opusActionJudgeGrades: config.opusActionJudgeGrades, configFingerprint, now, writers, models });
  const layer = pipe(
    // The platform runs Retention in the same engine as Skill refinement.
    Layer.mergeAll(maintenance.layer as Layer.Layer<never>, platform.system.layer as Layer.Layer<never>),
    Layer.provideMerge(runner('skill-refinement', engineDatabase(folders))),
    Layer.provideMerge(modules),
    Layer.provideMerge(Layer.effectDiscard(startLimits(platformDatabase(folders), STARTING_LIMITS))),
  );
  const runtime = ManagedRuntime.make(layer);
  let importing = false;
  let startsInFlight = 0;

  const defaultLimits = (): { agents: number; runs: number | null } => ({ agents: 0, runs: null });
  const readLimits = async (workflow: string) =>
    Option.getOrElse(Option.fromNullishOr(await Effect.runPromise(platform.storage.budgets.limitsOf(workflow))), defaultLimits);

  /** One turn: each workflow's list read into its task queue, then the runs the limits keep, started and left to the engine. */
  const turn = oneTurnAtATime(async (stillCurrent) => {
    if (importing || await legacyCutOver()) return;
    // The starting limits are set as the runtime is built, and a workflow with none starts nothing.
    await runtime.runPromise(Effect.void);
    const declared = platform.steps.declaredWorkflows();
    for (const d of declared) {
      const maybePending = Option.fromUndefinedOr(d.pending);
      if (Option.isNone(maybePending)) continue;
      const work = await Effect.runPromise(maybePending.value());
      await Effect.runPromise(platform.tasks.recordListing({ workflow: d.name, work, everyItem: false }));
    }
    // Keep admission, history and managed timers working on machines without a matching local CLI.
    if (Option.exists(Option.fromUndefinedOr(writers), (selection) => selection.backends.length === 0)) return;
    const state = new Map<string, { readonly limits: Awaited<ReturnType<typeof readLimits>>; readonly going: number; readonly maybeNoWork: Option.Option<string> }>();
    for (const d of declared) {
      state.set(d.name, {
        limits: await readLimits(d.name),
        going: await Effect.runPromise(platform.storage.engine.runningRuns(d.name)),
        maybeNoWork: Option.fromNullOr(await Effect.runPromise(platform.steps.whyNoRunCanTakeWork(d.name))),
      });
    }
    const stateOf = (workflow: string) => Option.fromUndefinedOr(state.get(workflow));
    const plans = planRunStarts({
      declared,
      limitsOf: (workflow) => Option.match(stateOf(workflow), { onNone: defaultLimits, onSome: (entry) => entry.limits }),
      runningRuns: (workflow) => Option.match(stateOf(workflow), { onNone: () => 0, onSome: (entry) => entry.going }),
      noWork: (workflow) => Option.getOrNull(Option.flatMap(stateOf(workflow), (entry) => entry.maybeNoWork)),
    });
    for (const p of plans) {
      for (let i = 0; i < p.start; i++) {
        if (importing || await legacyCutOver() || !stillCurrent()) return;
        const run = newRunId();
        startsInFlight += 1;
        try {
          await runtime.runPromise(Effect.timeout(Effect.asVoid(p.declaration.start(run)), `${START_LIMIT_SECONDS} seconds`));
          console.log(`[keep running] ${p.declaration.name}: started run ${run}`);
        } catch (e) {
          console.error(`[keep running] ${p.declaration.name}: run ${run} did not start: ${describeFailure(e)}`);
        } finally {
          startsInFlight -= 1;
        }
      }
    }
  }, TURN_LIMIT_MS);
  const kick = () => { void turn().catch((e: unknown) => console.error(`[keep running] ${describeFailure(e)}`)); };
  platform.steps.onRunEnded(kick);
  // A retry time passing (`retry.ts`) changes an item's inputs with no note, listing or edit to announce it: the waiting
  // Pick is woken for it. The first check covers every time already passed, so a restart picks up what fell due while down.
  let retriesCheckedTo = 0;
  let checkingRetries = false;
  const wakeDueRetries = async () => {
    if (checkingRetries) return;
    checkingRetries = true;
    try {
      const to = now();
      const due = await runtime.runPromise(maintenance.retryFallsDue({ from: retriesCheckedTo, to }));
      retriesCheckedTo = to;
      if (due) platform.wakes.wakePicksOf(WORKFLOW, "a failed item's retry time passed");
    } finally { checkingRetries = false; }
  };

  const copyDrainedQueue = (input: { readonly managedCompletedRealWork: boolean; readonly commit: (items: ReadonlyArray<FeedbackToSend>) => Promise<void> }) =>
    importLegacyFeedback({
      ...input,
      withDrainedLegacyQueue: async (read) => {
        if (importing) throw new Error('Legacy queue import is already running');
        importing = true;
        try {
          const deadline = Date.now() + 10_000;
          while (startsInFlight > 0 || await Effect.runPromise(platform.storage.engine.runningRuns(WORKFLOW)) > 0) {
            if (Date.now() >= deadline) throw new Error('Legacy workflow still has active runs');
            await Bun.sleep(250);
          }
          const items = await Effect.runPromise(intake.open());
          return await read((async function* () {
            for (const item of items) {
              const text = await Effect.runPromise(intake.text(item));
              const notes = await Effect.runPromise(platform.tasks.notesForAgent({ workflow: WORKFLOW, item }));
              yield { item, text, ...(notes.length === 0 ? {} : { earlierTries: notes }) };
            }
          })());
        } finally {
          importing = false;
          kick();
        }
      },
    });

  const pageData = async (stoppedDrafting?: string): Promise<RefinementPageData> => {
    const maybeStoppedDrafting = Option.fromUndefinedOr(stoppedDrafting);
    const now = Date.now() / 1000;
    const declared = platform.steps.declaredWorkflows();
    // The engine keeps unfinished runs after an upgrade removes their workflow. Only registered workflows can resume.
    const active = new Set(declared.map(d => d.name));
    const unfinished = (await Effect.runPromise(platform.storage.engine.unfinishedRuns())).filter(run => active.has(run.workflow));
    const newest = await Effect.runPromise(platform.storage.stepRecords.newestStepRecords(unfinished.map((u) => u.run)));
    const figures: Record<string, object> = {};
    for (const d of declared) {
      const maybeRead = Option.fromNullOr(await Effect.runPromise(platform.figures({ workflow: d.name, now, hours: FIGURES_HOURS })));
      if (Option.isSome(maybeRead)) figures[d.name] = maybeRead.value;
    }
    return {
      view: thinnedView(await Effect.runPromise(platform.view({ now, top: WORKFLOW }))),
      runsNow: runsNow({ declared, unfinished, newest, claims: claimsCounting(await Effect.runPromise(platform.storage.claims.openAgentClaims()), new Set(unfinished.map((u) => u.run))) }),
      cpu: { limit: os.cpus().length, use: null },
      figures,
      ...(Option.isSome(maybeStoppedDrafting) ? { draftingNotRunning: maybeStoppedDrafting.value } : {}),
    };
  };

  return { platform, intake, runtime, turn, kick, wakeDueRetries, copyDrainedQueue, models, pageData };
};

/** What the live modules need beyond the service's configuration: skill-sync's synced list. */
export interface LiveInputs {
  readonly syncedSkills: SyncedSkills;
  /** The synced skills' names as the daemon last heard them, with no request to the server. */
  readonly syncedNames: SyncedNames;
  /** Puts a skill a change creates on the synced list: skill-sync's own `add`. */
  readonly addToSynced: AddToSynced;
}

/** The live modules the workflow's steps call: the declared Jev classifier, the generative model and the synced skills. */
export const liveModules = (config: ServiceConfig, live: Pick<LiveInputs, 'syncedSkills' | 'syncedNames' | 'addToSynced'>, writers: WriterSelection): Layer.Layer<Jev | Writer | SkillFiles> => Layer.mergeAll(
  JevLive({ apiKey: () => Option.match(Option.fromUndefinedOr(classifierBinding(config)), { onNone: () => '', onSome: (binding) => binding.key }), model: config.jevModel }),
  Layer.succeed(Writer, writers.writer),
  SkillFilesLive({ root: config.folders.skills, syncedSkills: live.syncedSkills, syncedNames: live.syncedNames, addToSynced: live.addToSynced }),
);

/** The window of each workflow's figures, as the platform's dashboard states it. */
const FIGURES_HOURS = 24;
/**
 * The most the queue history may take of the report the hub gets, whose limit is 900 kB (`MAX_REFINEMENT_MESSAGE_BYTES`):
 * the rest (the workflows, their figures and runs) was about 35 kB on 2026-12-22.
 */
const QUEUE_HISTORY_BUDGET_BYTES = 400_000;

/** The platform's view with its queue history thinned to fit the hub (`thinQueueHistory`); a minute is the finest slot. */
const thinnedView = <View extends { readonly queueHistory: ReadonlyArray<{ readonly at: number; readonly workflow: string; readonly bucket: string; readonly tasks: number }> }>(view: View): View =>
  ({ ...view, queueHistory: thinQueueHistory(view.queueHistory, { budgetBytes: QUEUE_HISTORY_BUDGET_BYTES, firstSlotSeconds: 60 }) });
/** A runner whose heartbeat is older than this is gone, whatever its process does now. */
const RUNNER_HEARTBEAT_STALE_MS = 60_000;
/** How long the managed worker waits after a call failed, and between its turns where it can't wait for tasks live (`managed-wait.ts`). */
const MANAGED_WORKER_WAIT_SECONDS = 5;
/** Each managed worker operation's log wording: what failed, what the worker does next, and what ends the failure. */
const MANAGED_WORKER_LOG: Record<ManagedOperation, { readonly failed: string; readonly next: string; readonly recovered: string }> = {
  connection: { failed: 'could not connect', next: `it tries again in ${MANAGED_WORKER_WAIT_SECONDS} seconds`, recovered: 'connected' },
  feedback: { failed: 'could not deliver feedback', next: 'the item stays queued on this machine and is sent again on its next turn', recovered: 'delivered feedback' },
  work: { failed: 'could not take a turn of managed work', next: 'it tries again on its next turn', recovered: 'took a turn of managed work' },
};

/** The running workflow, as the daemon uses it. */
export interface SkillRefinementRunner {
  readonly workflows: WorkflowHost;
  /** The dashboard's data, all of it read at the call. */
  readonly pageData: () => Promise<RefinementPageData>;
  /** Sets one limit of the workflow and has its runs act on it at once. A whole number of 0 or more; none, for runs only, is its default. */
  readonly setLimit: (r: LimitChange) => Promise<void>;
  /**
   * Hands one feedback item to the workflow, in this machine's copy of the skill; gives its id. With `arrived` given, the
   * same arrival, slug and words always make the same item, so a hand-over tried again makes no second one.
   */
  readonly addFeedback: (r: { readonly slug: string; readonly text: string; readonly arrived?: Date }) => Promise<string>;
  /** Retracts one item handed over by mistake, recorded as `by`'s (`retraction.ts`); gives what it did, or why it didn't. */
  readonly retractFeedback: (r: { readonly item: string; readonly by: string }) => Promise<RetractionOutcome | RetractionRefused>;
}

/** Why this machine runs no workflow, in a line for the daemon's log and the dashboard. */
export type NotRunning = { readonly notRunning: string };

/** SQLite's own list of what a file holds, and the engine's runner registrations; the engine makes and writes them. */
const schemaObjects = Table.make('sqlite_master', { name: Column.text() });
const runners = Table.make('cluster_runners', { address: Column.text(), last_heartbeat: Column.text() });

/**
 * Another live process running this workflow on the same engine database: the runner a machine had before the daemon
 * took the work over (`skill-refinement.service`), or a copy started by hand. Read from the engine's own runner
 * registrations, each named `<host>:<pid>` and heartbeating while it lives.
 */
export const otherLiveRunnerOption = async (folders: WorkflowFolders, now: number): Promise<Option.Option<string>> => {
  const file = engineDatabase(folders);
  if (!fs.existsSync(file)) return Option.none();
  const registered = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { execute } = yield* openToRead(file);
    const made = yield* execute(pipe(Query.select({ name: schemaObjects.name }), Query.from(schemaObjects), Query.where(Query.eq(schemaObjects.name, 'cluster_runners'))));
    return made.length === 0 ? [] : yield* execute(pipe(Query.select({ address: runners.address, heartbeat: runners.last_heartbeat }), Query.from(runners)));
  })));
  for (const { address, heartbeat } of registered) {
    const maybePid = Option.filter(
      Option.map(Option.filter(EffectArray.last(address.split(':')), (raw) => raw.length > 0), Number),
      (pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid,
    );
    const beat = Date.parse(`${heartbeat.replace(' ', 'T')}Z`);
    if (Option.isNone(maybePid) || Number.isNaN(beat) || now - beat > RUNNER_HEARTBEAT_STALE_MS) continue;
    try {
      process.kill(maybePid.value, 0);
      return Option.some(`process ${maybePid.value} runs it (heartbeat ${new Date(beat).toISOString()})`);
    } catch {
      // Gone: its row is left from before.
    }
  }
  return Option.none();
};

export const otherLiveRunner = async (folders: WorkflowFolders, now: number): Promise<string | null> =>
  Option.getOrNull(await otherLiveRunnerOption(folders, now));

export const workerEnabled = (limits: { agents: number; runs: number | null } | undefined | null) =>
  Option.exists(
    Option.fromNullishOr(limits),
    (current) => current.agents > 0 && Option.match(Option.fromNullOr(current.runs), { onNone: () => true, onSome: (runs) => runs > 0 }),
  );

/**
 * Starts the workflow on this machine's copy of the skill, once no other process runs it. Waits, checking every minute,
 * while one does, so the runner a machine had before hands over by stopping. Gives the runner, or why there is none.
 */
export const startSkillRefinement = async (input: {
  readonly home: string;
  /** The settings file naming the inference subscriptions (`inferenceSubscriptions`). */
  readonly settingsFile: string;
  readonly claudeCommand: string | undefined;
  readonly syncedSkills: SyncedSkills;
  readonly syncedNames: SyncedNames;
  readonly addToSynced: AddToSynced;
  /** Called once the runner is up, and again with why whenever it is waiting or cannot run. */
  readonly onState: (state: SkillRefinementRunner | NotRunning) => void;
  /** Present only when the daemon can proxy managed organization work through local `jive-daemon`. */
  readonly managed?: {
    readonly signal: AbortSignal;
    readonly connect: () => Promise<{
      readonly deployment: URL;
      readonly request: typeof fetch;
      readonly sendHttp: OrganizationSiteSender;
    }>;
    readonly workOnce: (input: {
      readonly deployment: URL;
      readonly request: typeof fetch;
      readonly filesForRun: (run: string) => ReturnType<typeof makeManagedWorkerFiles>['forRun'] extends (run: string) => infer Files ? Files : never;
      readonly config: ServiceConfig;
      /** Bind each managed claim to the exact connector offered by this machine. */
      readonly writer: ManagedWriter;
      readonly modelOffers: ReturnType<typeof refinementModels>['modelOffers'];
      readonly usage?: ManagedUsage;
    }) => Promise<ManagedTurn>;
    /** One wait on the organization's live answer for the steps this machine serves (`managed-wait.ts`). */
    readonly awaitAnswer: AwaitLiveAnswer;
    /** Renews this machine's model report with what `modelOffers` reads now, answering how soon to renew it again. */
    readonly renewReport: (modelOffers: ReturnType<typeof refinementModels>['modelOffers']) => Promise<Option.Option<number>>;
  };
}): Promise<void> => {
  const maybeCopy = Option.fromNullOr(locateSkillCopy({ home: input.home, claudeConfigDir: process.env["SKILL_REFINEMENT_CLAUDE_CONFIG_DIR"] }));
  if (Option.isNone(maybeCopy)) return input.onState({ notRunning: 'this machine has no copy of the autonomous-skill-refinement skill' });
  const copy = maybeCopy.value;
  let maybeWaitingFor = Option.none<string>();
  for (;;) {
    const maybeOther = await otherLiveRunnerOption(copy.folders, Date.now());
    if (Option.isNone(maybeOther)) break;
    if (!Option.contains(maybeWaitingFor, maybeOther.value)) {
      input.onState({ notRunning: `waiting to take over: ${maybeOther.value}` });
    }
    maybeWaitingFor = maybeOther;
    await Bun.sleep(60_000);
  }
  const subscriptions = await Effect.runPromise(Effect.result(readInferenceSubscriptions(input.settingsFile)));
  if (subscriptions._tag === 'Failure') return input.onState({ notRunning: subscriptions.failure });
  const config: ServiceConfig = {
    folders: copy.folders,
    typesafeApiKey: typesafeApiKeyFrom(copy.jevKeyFile),
    jevModel: JEV_MODEL,
    subscriptions: subscriptions.success,
    opusJudgeGrades: OPUS_JUDGE_ORIGINAL.grades,
    opusActionJudgeGrades: OPUS_ACTION_JUDGE_ORIGINAL.grades,
    intakes: machineIntakeFolders({ home: input.home, own: copy.folders }),
  };
  const writers = refinementWriters({ home: input.home, scratch: runFolder(config.folders, 'writer-scratch'), claudeCommand: input.claudeCommand, subscriptions: config.subscriptions });
  // A machine's first start has no such folder yet, and the outbox opens before the service makes its own folders.
  fs.mkdirSync(config.folders.local, { recursive: true });
  const outboxPath = path.join(config.folders.local, 'managed-refinement-outbox.db');
  const maybeManaged = Option.fromUndefinedOr(input.managed);
  // Open as long as the daemon runs: nothing closes the scope but the process ending.
  const maybeOutbox = Option.isSome(maybeManaged) || fs.existsSync(outboxPath)
    ? Option.some(makeFeedbackOutbox(await Effect.runPromise(Scope.provide(openOutboxDatabase(outboxPath), Scope.makeUnsafe()))))
    : Option.none<ReturnType<typeof makeFeedbackOutbox>>();
  const cutOver = async () => Option.isSome(maybeOutbox) && await Effect.runPromise(maybeOutbox.value.cutOver());
  const service = makeService(config, liveModules(config, input, writers), cutOver, writers);
  let maybeManagedOutbox = Option.none<ReturnType<typeof makeFeedbackOutbox>>();
  /** What ends the managed worker's wait at once: a feedback item queued for it, a limit changed. */
  const managedWakes = new Wakes();
  let reporting = new AbortController();
  console.log(`[skill refinement] Jev ${Option.isSome(Option.fromUndefinedOr(classifierBinding(config))) ? 'configured' : 'unavailable'}, writers: ${service.models.writer}`);
  for (const { entry, reason } of writers.unbound) console.log(`[skill refinement] ${entry} is not bound to a writer: ${reason}`);
  // Admission, history and the managed worker keep running; only local drafting stops, and the dashboard says why.
  const maybeStoppedDrafting = Option.fromUndefinedOr(draftingNotRunning(writers));
  if (Option.isSome(maybeStoppedDrafting)) console.log(`[skill refinement] local drafting is not running: ${maybeStoppedDrafting.value}`);
  // The engine starts with the runtime; resumed runs continue from their records.
  await service.runtime.runPromise(Effect.void);
  if (Option.isSome(maybeManaged) && Option.isSome(maybeOutbox)) {
    const managed = maybeManaged.value;
    const outbox = maybeOutbox.value;
    // Between turns with nothing to do, the worker waits on the organization's live answer instead of asking every 5 seconds.
    const waiter = makeManagedWaiter({
      awaitAnswer: managed.awaitAnswer,
      // A machine its own limits pause offers nothing, as it takes nothing.
      renewReport: async () => workerEnabled(await Effect.runPromise(service.platform.storage.budgets.limitsOf(WORKFLOW)))
        ? managed.renewReport(service.models.modelOffers)
        : Option.none(),
      wakes: managedWakes,
      failedWaitMs: MANAGED_WORKER_WAIT_SECONDS * 1000,
      clock: SYSTEM_CLOCK,
      onFallback: (reason) => {
        console.log(`[skill refinement] the managed worker can't wait for tasks live: ${reason}; it asks for work every ${MANAGED_WORKER_WAIT_SECONDS} seconds and tries waiting live again in ${FALLBACK_FOR_MS / 60_000} minutes`);
      },
    });
    void runManagedWorker({
      signal: managed.signal,
      wait: (signal, turn) => waiter.wait(signal, turn),
      deliverNext: (send) => Effect.runPromise(outbox.deliverNext(send)),
      connect: async () => {
        const connection = await managed.connect();
        const sendFeedback = makeManagedIntake(connection.sendHttp);
        const files = makeManagedWorkerFiles(connection.sendHttp);
        maybeManagedOutbox = Option.some(outbox);
        if (!await cutOver() && await Effect.runPromise(outbox.installedRealFeedback())) {
          await service.copyDrainedQueue({ managedCompletedRealWork: true, commit: (items) => Effect.runPromise(outbox.commitLegacy(items)) }).catch(() => {
            // Existing managed work can proceed while a legacy run finishes or the import is retried.
          });
        }
        return {
          sendFeedback,
          workOnce: async () => {
            // The local picker already checks these limits. A managed claim must respect a
            // local pause too, without interrupting feedback delivery to other machines.
            const limits = await Effect.runPromise(service.platform.storage.budgets.limitsOf(WORKFLOW));
            if (!workerEnabled(limits)) return false;
            const writerFailures: Array<string> = [];
            const { maybeStep, maybeInstalledTask } = await managed.workOnce({
              deployment: connection.deployment, request: connection.request, filesForRun: files.forRun, config,
              // Both runners skip a subscription until its reset if either sees it reach its limit.
              writer: managedWriter({
                writers, runsOn: service.models.writer, now: () => Date.now() / 1000,
                onWithheldFailure: (reason) => { writerFailures.push(reason); },
              }),
              modelOffers: service.models.modelOffers,
              usage: {
                signal: reporting.signal,
                *enabled() {
                  const limits = yield* Effect.result(service.platform.storage.budgets.limitsOf(WORKFLOW));
                  return limits._tag === 'Success' && workerEnabled(limits.success);
                },
                observeOffers: service.models.observeOffers,
              },
            });
            if (Option.isSome(maybeInstalledTask)) await Effect.runPromise(outbox.recordInstallation(maybeInstalledTask.value));
            // An idle turn logs nothing; a step taken from the organization is the worker's only sign in the log that it works.
            if (Option.isSome(maybeStep)) console.log(describeManagedStep({ step: maybeStep.value, maybeInstalledTask, writerFailures }));
            return Option.isSome(maybeStep);
          },
        };
      },
      onUnavailable: (operation) => {
        if (operation === 'connection') maybeManagedOutbox = Option.none();
      },
      onFailing: ({ operation, cause }) => {
        const log = MANAGED_WORKER_LOG[operation];
        console.error(`[skill refinement] the managed worker ${log.failed}: ${cause}; ${log.next}; this failure is logged again only when its reason changes or the worker recovers`);
      },
      onRecovered: ({ operation, lastFailure }) => {
        console.log(`[skill refinement] the managed worker ${MANAGED_WORKER_LOG[operation].recovered} again, after failing: ${lastFailure}`);
      },
    }).catch(() => {
      console.error('skill refinement: the managed worker stopped');
    }).finally(() => {
      maybeManagedOutbox = Option.none();
    });
  }
  for (const folder of config.intakes) fs.watch(folder, () => service.kick());
  // The key's arrival changes every task's inputs (`configFingerprint`), which no note or listing announces: the waiting Pick is woken to read them.
  fs.watch(copy.skillFolder, (_, file) => { if (file === path.basename(copy.jevKeyFile)) service.platform.wakes.wakePicksOf(WORKFLOW, 'the Jev key was set'); });
  // Likewise a skill's text (`configFingerprint`): one pulled from another machine arrives with no run or item to wake the Pick.
  for (const skill of fs.readdirSync(copy.folders.skills).filter((d) => fs.existsSync(path.join(copy.folders.skills, d, 'SKILL.md')))) {
    fs.watch(path.join(copy.folders.skills, skill), (_, file) => { if (file === 'SKILL.md') service.platform.wakes.wakePicksOf(WORKFLOW, `skill ${skill} changed`); });
  }
  const keepRunning = () => {
    void service.wakeDueRetries().catch((e: unknown) => console.error(`[skill refinement] could not check for retries due: ${describeFailure(e)}`));
    service.kick();
  };
  setInterval(keepRunning, KEEP_RUNNING_EVERY_SECONDS * 1000);
  keepRunning();
  // The platform's own workflows, each on its own schedule: Retention prunes step records past the days they are kept.
  for (const w of service.platform.system.workflows) {
    let turn = 0;
    const runIt = () => { turn += 1; void service.runtime.runPromise(w.start(turn)).catch((e: unknown) => console.error(`[skill refinement] ${w.name} did not start: ${describeFailure(e)}`)); };
    setTimeout(() => { runIt(); setInterval(runIt, w.everySeconds * 1000); }, w.firstAfterSeconds * 1000);
  }

  const { platform } = service;
  // Each queue counted when it may have changed, for the dashboard's queues over time; only the process running the workflow records them.
  platform.queueCounts.record((count) => service.runtime.runPromise(count));
  const addFeedback: SkillRefinementRunner['addFeedback'] = async ({ slug, text, arrived = new Date() }) => {
    const maybeDestination = await cutOver() ? maybeOutbox : maybeManagedOutbox;
    if (Option.isNone(maybeDestination)) return Effect.runPromise(service.intake.add({ arrived, slug, text }));
    const item = itemId({ arrived, slug });
    await Effect.runPromise(maybeDestination.value.enqueue({ item, text }));
    // Sent on the worker's next turn, which starts now rather than when its wait would end.
    managedWakes.wake();
    return item;
  };
  const retractFeedbackItem: SkillRefinementRunner['retractFeedback'] = ({ item, by }) => Effect.runPromise(Effect.catchTag(retractFeedback({
    outbox: maybeOutbox,
    inLegacyIntake: (id) => Effect.map(service.intake.open(), (open) => open.includes(id)),
    // The same connection the managed worker opens each turn, proxied through jive-daemon.
    organization: Option.map(maybeManaged, (managed) => async (id: string) => {
      const connection = await managed.connect();
      return await makeManagedRetraction(connection.sendHttp)(id);
    }),
    by, now: () => Date.now(), describeFailure: describeManagedFailure,
  }, item), 'RetractionRefused', (refused) => Effect.succeed(refused)));
  const feedback = z.strictObject({
    slug: z.string().max(42).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    text: z.string().trim().min(1).max(32000),
  });
  input.onState({
    workflows: { platform, events: [{
      workflow: WORKFLOW, event: 'feedback',
      description: 'Queue feedback for skill refinement. Existing pause settings and limits still apply.',
      schema: async () => z.toJSONSchema(feedback),
      validate: fields => feedback.parse(fields),
      async submit({ fields, requestId, arrived }) {
        const { slug, text } = feedback.parse(fields);
        const item = await addFeedback({ slug: slug + '-' + requestId.slice(0, 16), text, arrived: new Date(arrived) });
        return { item };
      },
    }] },
    pageData: () => service.pageData(Option.getOrUndefined(maybeStoppedDrafting)),
    setLimit: async ({ workflow, limit, value }) => {
      if (!platform.steps.declaredWorkflows().some((d) => d.name === workflow)) throw new Error(`no workflow ${workflow} runs here`);
      const maybeValue = Option.fromNullOr(value);
      if (Option.exists(maybeValue, (n) => !Number.isInteger(n) || n < 0)) throw new Error(`a limit is a whole number of 0 or more, not ${value}`);
      if (Option.isNone(maybeValue) && limit === 'agents') throw new Error('the agents\' limit needs a number');
      await Effect.runPromise(setWorkflowLimit(platformDatabase(copy.folders), { workflow, limit, value }));
      if (workflow === WORKFLOW && Option.contains(maybeValue, 0)) {
        reporting.abort();
        reporting = new AbortController();
      }
      // A run past a lower limit stands down at its next agent step; a higher one starts more at once.
      platform.wakes.runPlanChanged({ workflow, source: `its ${limit === 'runs' ? 'run' : 'agents\''} limit set from the dashboard` });
      // A managed take this machine's limit held back is asked for again now.
      managedWakes.wake();
      service.kick();
      console.log(`[skill refinement] ${workflow}: ${limit} limit set to ${String(value)} from the dashboard`);
    },
    addFeedback,
    retractFeedback: retractFeedbackItem,
  });
};
