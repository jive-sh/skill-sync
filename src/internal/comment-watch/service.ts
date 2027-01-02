/**
 * THE COMMENT WATCH'S RUNNER: hosts its workflows' engine inside the skill-sync daemon, on a machine whose settings name
 * something to watch, and starts their runs. Find runs each turn of its schedule and as the daemon starts. Deliver, Post,
 * Settle, Review thread title, Hand over feedback and Ask for progress run while something waits in their queues: one run of
 * each at a time, the next as the last ends.
 */
import { runner, runSystemWorkflows } from '../local-platform';
import { z } from 'zod';
import type { WorkflowHost } from '../workflows';
import type { Harnesses } from '../harnesses';
import { startLimits } from '../workflow-limits';
import {
  describeFailure, newRunId, oneTurnAtATime, queueOrder, START_LIMIT_SECONDS, TURN_LIMIT_MS,
} from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Exit, Layer, ManagedRuntime, Option, pipe, Result, Scope } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import path from 'node:path';
import { Jev, type IJev } from '../jev/interface';
import { JEV_MODEL, JevLive, typesafeApiKeyFrom } from '../jev/impl';
import { writerJev } from '../jev/writer';
import type { IWriter } from '../writer/interface';
import { liveWriters } from '../writer/live';
import { unavailable, type WriterSelection } from '../writer/selection';
import { describeSubscriptions, readInferenceSubscriptions } from '../writer/subscriptions';
import { locateSkillCopy } from '../skill-refinement/paths';
import { DraftingDispatcher } from './dispatch/drafting';
import { DispatchExperiment, startingRule, T3_VARIANT, type Assignment } from './dispatch/experiment';
import type { DispatchRoutes, IDispatcher } from './dispatch/interface';
import { ClaudeSession } from './dispatch/native';
import { T3Dispatcher } from './dispatch/t3';
import { FeatureFlags, type FlagChange, type FlagRule, type IFeatureFlags, type ShownFlag } from './flags/interface';
import { FeatureFlagsLive } from './flags/impl';
import { SqliteFlagRules } from './flags/rules';
import { SubprocessAcpClient } from './harness/acp';
import { AgentHarness } from './harness/impl';
import { SqliteHarnessLog } from './harness/log';
import { heldIn } from './held';
import type { CommentNotice } from './notice';
import { Recent } from './recent';
import { commentWatchPlatform } from './platform';
import { harnessFolder, harnessLog, watchDatabase, watchEngineDatabase, watchFolder, watchHeld } from './paths';
import { handOver } from './replies';
import { readWatchSettings, watchHarness, type CommentWatchSettings } from './settings';
import { channelDispatch } from './dispatch/slack';
import type { ICommentSource } from './source/interface';
import type { SourceDeps } from './source/kind';
import { CommandSignIn } from './source/sign-in';
import { sourcesOf } from './source/sources';
import { openCommentStore } from './store/impl';
import { defineCommentWatch } from './workflow/comment-watch';
import { DELIVER_WORKFLOW } from './workflow/deliver';
import { FEEDBACK_WORKFLOW, handOverWith, type HandOverFeedback } from './workflow/feedback';
import type { ActivityModel } from 'skill-sync-managed-runtime/activity';
import { writerModels } from '../workflow-activity';
import { FIND_EVERY_SECONDS, FIND_WORKFLOW } from './workflow/find';
import { POST_WORKFLOW } from './workflow/post';
import { REMIND_WORKFLOW } from './workflow/remind';
import { PROGRESS_WORKFLOW } from './workflow/progress';
import { SETTLE_WORKFLOW } from './workflow/settle';
import { TITLE_WORKFLOW } from './workflow/thread-title';
import { CommentRouterWebhooks, readT3Settings, t3File } from '../comment-router';
import { T3, type ITold } from './t3';
import { openWatchDatabase } from './watch-database';
import { watchedPlace } from './watched';
import type { Watching } from './watching';

export { FIND_EVERY_SECONDS };
/** Less than a turn, so each turn tries again. */
const REST_SECONDS = FIND_EVERY_SECONDS - 5;
/** How long `skill-sync reply` waits for its post to be made before it says it is still waiting. */
const REPLY_WAIT_MS = 25_000;
/** How long one agent session of the harness may take to draft, as long as a native turn may. */
const HARNESS_TURN_MS = 300_000;
/** Why a step needing an inference subscription waits, on a machine where none of the configured ones can run. */
export const NO_SUBSCRIPTION = 'no configured inference subscription can run on this machine';

/** One variant of the dispatch experiment, by its name: the route that runs it on this machine, or why none can. */
export type ExperimentVariant =
  | { readonly name: Assignment; readonly route: IDispatcher }
  | { readonly name: Assignment; readonly unavailable: string };

/** What `skill-sync flag` changed, or why it changed nothing. */
export type ChangedFlag = { readonly flag: ShownFlag } | { readonly refused: string };

/**
 * One run of each at a time: a read overlapping the last would only read the same stretch twice. Hand over feedback, the one
 * workflow with an agent step, also starts at one agent. Set once, never changed here.
 */
const STARTING_LIMITS = [FIND_WORKFLOW, DELIVER_WORKFLOW, POST_WORKFLOW, SETTLE_WORKFLOW, TITLE_WORKFLOW, FEEDBACK_WORKFLOW, PROGRESS_WORKFLOW, REMIND_WORKFLOW]
  .map((workflow) => ({ workflow, agents: workflow === FEEDBACK_WORKFLOW ? 1 : 0 }));

/** The watch on one folder and its sources; a test gives sources and Jev over fakes. */
export const makeCommentWatch = async (input: {
  readonly folder: string;
  readonly sources: ReadonlyArray<ICommentSource>;
  /** T3 handles its assigned conversations and all workflow control messages. */
  readonly told: ITold;
  /** Additional drafting routes and their availability. */
  readonly variants?: ReadonlyArray<ExperimentVariant>;
  /** The harnesses the settings define, and the name of the one every new conversation is given; T3, by the flag split, where a test gives none. */
  readonly harness?: { readonly name: string; readonly harnesses: Harnesses; readonly home: string; readonly slack?: CommentWatchSettings['slack'] };
  /** The T3 project a worker of a comment that names none of its own must be in. */
  readonly t3Project?: string | undefined;
  /** What gives each new conversation its variant; OpenFeature on the watch's own flag rules where a test gives none. */
  readonly flags?: IFeatureFlags;
  /** What judges each reply against the style guide. */
  readonly jev: IJev;
  /** The inference subscriptions in their configured order, and what a step's record names as their model. */
  readonly writer: IWriter;
  readonly writerModel: string;
  readonly preferences?: readonly ActivityModel[];
  /** Skill refinement's intake, which Hand over feedback gives each comment's feedback to. */
  readonly handOverFeedback: HandOverFeedback;
  readonly tag: string;
  /** Unix seconds; a test gives its own clock. */
  readonly now?: () => number;
}) => {
  const { folder, sources, told, jev, tag, writer, writerModel } = input;
  const now = Option.getOrElse(Option.fromUndefinedOr(input.now), () => () => Date.now() / 1000);
  const platform = commentWatchPlatform(folder);
  const maybeHarness = Option.fromUndefinedOr(input.harness);
  const maybeChannel = Option.map(maybeHarness, (harness) => channelDispatch({ ...harness, activeSources: sources, folder }));
  const variants: ReadonlyArray<ExperimentVariant> = [
    ...Option.getOrElse(Option.fromUndefinedOr(input.variants), () => []),
    ...Option.match(maybeChannel, { onNone: () => [], onSome: (channel) => channel.variants }),
  ];
  const routes: DispatchRoutes = {
    variants: new Map<string, IDispatcher>([[T3_VARIANT, new T3Dispatcher(told)], ...variants.flatMap((v) => ('route' in v ? [[v.name, v.route] as const] : []))]),
    unavailable: new Map(variants.flatMap((v) => ('unavailable' in v ? [[v.name, v.unavailable] as const] : []))),
  };
  const databaseScope = Scope.makeUnsafe();
  const opening = Effect.gen(function* () {
    const database = yield* openWatchDatabase(watchDatabase(folder));
    const rules = new SqliteFlagRules(database, now);
    yield* rules.define(startingRule);
    // One OpenFeature domain for each watch database, so two watches in one process never read each other's rules.
    const flags = yield* Option.match(Option.fromUndefinedOr(input.flags), {
      onNone: () => pipe(FeatureFlags, Effect.provide(FeatureFlagsLive({ rules, domain: watchDatabase(folder) }))),
      onSome: (given) => Effect.succeed(given),
    });
    const maybeNamed = Option.flatMap(maybeChannel, (channel) =>
      Option.flatMap(maybeHarness, (harness) =>
        Option.map(
          EffectArray.findFirst(channel.variants, (v) => v.name === `slack:${harness.name}`),
          (v) => v.name,
        ),
      ),
    );
    const experiment = new DispatchExperiment({ flags, named: Option.getOrUndefined(maybeNamed), variants: new Set(routes.variants.keys()) });
    return { rules, store: yield* openCommentStore({ database, held: heldIn(watchHeld(folder)), experiment, now: now() }) };
  });
  const { rules, store } = await Effect.runPromise(pipe(opening, Scope.provide(databaseScope), Effect.onError((cause) => Scope.close(databaseScope, Exit.failCause(cause)))));
  let stopped = false;
  const pending = new Set<Promise<unknown>>();
  const whileRunning = (work: () => Promise<unknown>) => {
    if (stopped) return Promise.resolve();
    const running = work().finally(() => pending.delete(running));
    pending.add(running);
    return running;
  };
  const said = (what: string) => (e: unknown) => console.error(`[comment watch] ${what}: ${describeFailure(e)}`);
  /** What could not be done a moment ago, and when: it is tried again once a turn, not as soon as its run ends. */
  const resting = new Recent(REST_SECONDS);
  const onQueued = () => { void whileRunning(deliver).catch(said('what was found could not be delivered')); };
  const watch = defineCommentWatch({
    platform, sources, store, jev, routes, tag, now, t3Project: input.t3Project, onQueued, writer, writerModel, preferences: input.preferences, handOver: input.handOverFeedback,
    rests: (item) => { resting.mark({ item, now: now() }); },
    wake: (target) => { resting.forget(target); onQueued(); },
  });
  const runtime = ManagedRuntime.make(pipe(
    // The platform's own workflows (Retention) run in the same engine.
    Layer.mergeAll(watch.layer, store.metrics.exporter, platform.system.layer as Layer.Layer<never>),
    Layer.provideMerge(runner('comment-watch', watchEngineDatabase(folder))),
    Layer.provideMerge(Layer.effectDiscard(startLimits(watchDatabase(folder), STARTING_LIMITS))),
  ));

  const start = (workflow: string, payload: object, wait = false) => {
    const declaration = Option.match(
      EffectArray.findFirst(platform.steps.declaredWorkflows(), (d) => d.name === workflow),
      {
        onNone: () => { throw new Error(`comment watch workflow not declared: ${workflow}`); },
        onSome: (declared) => declared,
      },
    );
    const launched = declaration.startOn(payload, { wait });
    return runtime.runPromise(wait ? launched : Effect.timeout(launched, `${START_LIMIT_SECONDS} seconds`));
  };

  /** Starts one Find. A turn is the time it starts: numbered from 1 each time the daemon starts, a turn already run would start nothing. */
  const find = (turn = Date.now()) => start(FIND_WORKFLOW, { turn });

  /** Starts a run of a workflow where something waits in its queue and no run of it is going. */
  const keepGoing = (workflow: string, label: string, work: () => Effect.Effect<ReadonlyArray<string>, unknown>) => oneTurnAtATime(async (stillCurrent) => {
    const items = (await Effect.runPromise(work())).filter((item) => !resting.isRecent({ item, now: now() }));
    await Effect.runPromise(platform.tasks.recordListing({ workflow, work: { lines: [{ label, items }], waits: [] }, everyItem: false }));
    if (queueOrder(await Effect.runPromise(platform.tasks.taskSummaries({ workflow }))).length === 0) return;
    if (await Effect.runPromise(platform.storage.engine.runningRuns(workflow)) > 0 || !stillCurrent()) return;
    await start(workflow, { run: newRunId() });
  }, TURN_LIMIT_MS);
  const deliver = keepGoing(DELIVER_WORKFLOW, 'targets to tell', () => Effect.gen(() => store.toDeliver()));
  const post = keepGoing(POST_WORKFLOW, 'posts to make', () => Effect.gen(() => store.toPost(now())));
  // A lone notice should not wait for another Discord event. Rebuild this wake from the queue after a restart.
  let settlementWake: Option.Option<ReturnType<typeof setTimeout>> = Option.none();
  const clearSettlementWake = () => {
    if (Option.isSome(settlementWake)) {
      clearTimeout(settlementWake.value);
      settlementWake = Option.none();
    }
  };
  const settle: () => Promise<void> = keepGoing(SETTLE_WORKFLOW, 'settle signals', () => Effect.gen(function* () {
    const at = now();
    const maybeNext = yield* store.settlements.nextResume(at);
    clearSettlementWake();
    if (!stopped && Option.isSome(maybeNext)) {
      settlementWake = Option.some(setTimeout(() => {
        void whileRunning(settle).catch(said('a discussion could not be settled'));
      }, Math.ceil((maybeNext.value - at) * 1000)));
    }
    return yield* store.settlements.pending(at);
  }));
  const reviewTitle = keepGoing(TITLE_WORKFLOW, 'suggested titles', () => Effect.gen(() => store.titles.pending()));
  const handOverRuns = keepGoing(FEEDBACK_WORKFLOW, 'comments with feedback', () => Effect.gen(() => store.feedback.pending()));
  const remind = keepGoing(REMIND_WORKFLOW, 'missing replies', () => Effect.gen(() => store.remindersDue(now(), sources)));
  const askForProgress = keepGoing(PROGRESS_WORKFLOW, 'plans due a check-in', () => Effect.gen(() => store.progress.pending(now())));

  /** Takes an agent's words for a comment, and posts them now. Gives the link, or why not; run again, it posts nothing more. */
  const reply = async (words: { readonly key: string; readonly text: string }): Promise<Replied> => {
    const handed = await Effect.runPromise(handOver({ store, sources, tag, now, t3Project: input.t3Project })(words));
    if (!('id' in handed)) return handed;
    const until = Date.now() + REPLY_WAIT_MS;
    for (;;) {
      await post();
      const made = await Effect.runPromise(Effect.gen(() => store.post({ id: handed.id, now: now() })));
      const maybeRefused = Option.fromNullOr(made.refused);
      if (Option.isSome(maybeRefused)) return { refused: maybeRefused.value };
      const maybeSentBack = Option.filter(Option.fromNullOr(made.style), (style) => style.verdict === 'sent back');
      if (Option.isSome(maybeSentBack) && (Option.isSome(Option.fromUndefinedOr(made.overlongTitleWords)) || made.missingModel)) {
        return { refused: `The reply was sent back to drafting. ${maybeSentBack.value.reasons.join(' ')}` };
      }
      // Other style feedback goes to the drafting thread in its own delivery.
      if (Option.isSome(maybeSentBack)) return { refused: 'it fails the style guide and is sent back to drafting: why comes in a message of its own, which you redraft from' };
      if (Option.isSome(made.posted)) return { posted: made.posted.value.url };
      if (Date.now() > until) return { waiting: 'it is kept, and is posted once it passes the style check and can be; one sent back to drafting comes back to you in a message of its own' };
      await Bun.sleep(250);
    }
  };

  /** A rule as `skill-sync flag` shows it, with each of its variants this machine cannot run. */
  const shown = (rule: FlagRule): ShownFlag => ({
    ...rule,
    unavailable: rule.split.flatMap(({ variant }) => {
      const maybeReason = rule.flag === startingRule.flag
        ? Option.fromUndefinedOr(routes.unavailable.get(variant))
        : Option.none<string>();
      return Option.match(maybeReason, { onNone: () => [], onSome: (reason) => [{ variant, reason }] });
    }),
  });

  return {
    platform, store, runtime, reply,
    receive: async (notice: CommentNotice) => {
      if (stopped) throw new Error('watch stopped');
      await whileRunning(() => runtime.runPromise(watch.receive(notice)));
    },
    /** The flag rules, for `skill-sync flag show`. */
    flags: async (): Promise<ReadonlyArray<ShownFlag>> => (await Effect.runPromise(Effect.gen(() => rules.rules()))).map(shown),
    /** Makes a change `skill-sync flag` asks for; new conversations follow it from their next evaluation, with no restart. */
    changeFlag: async (change: FlagChange): Promise<ChangedFlag> => {
      const changed = await Effect.runPromise(Effect.result(Effect.gen(() => rules.change(change))));
      if (Result.isSuccess(changed)) return { flag: shown(changed.success) };
      if (changed.failure._tag === 'FlagChangeRefused') return { refused: changed.failure.reason };
      throw new Error(changed.failure.reason);
    },
    measure: () => whileRunning(() => runtime.runPromise(Effect.gen(function* () {
      yield* store.metrics.observeRuns(yield* store.dispatch.sample(now()));
    }))),
    settle: () => whileRunning(settle),
    reviewTitle: () => whileRunning(reviewTitle),
    handOverFeedback: () => whileRunning(handOverRuns),
    remind: () => whileRunning(remind),
    askForProgress: () => whileRunning(askForProgress),
    find: (turn?: number) => whileRunning(() => find(turn)), deliver: () => whileRunning(deliver), post: () => whileRunning(post),
    stop: async () => {
      stopped = true;
      if (Option.isSome(maybeChannel)) maybeChannel.value.stop();
      clearSettlementWake();
      try {
        await runtime.dispose();
      } finally {
        await Promise.allSettled(pending);
        await Effect.runPromise(Scope.close(databaseScope, Exit.void));
      }
    },
  };
};

/** What became of an agent's words. */
export type Replied = { readonly posted: string } | { readonly waiting: string } | { readonly refused: string };

/** The running watch: what it watches now, as its own reads found it (`skill-sync watching`). */
export interface CommentWatch {
  readonly workflows?: WorkflowHost;
  /** Why it watches nothing, in a line; none where it watches something. */
  readonly notWatching: string | null;
  readonly receive?: (notice: CommentNotice) => Promise<void>;
  readonly watching: () => Promise<Watching>;
  readonly stop?: () => Promise<void>;
  readonly reply: (words: { readonly key: string; readonly text: string }) => Promise<Replied>;
  /** The flag rules as `skill-sync flag show` prints them. */
  readonly flags: () => Promise<ReadonlyArray<ShownFlag>>;
  readonly changeFlag: (change: FlagChange) => Promise<ChangedFlag>;
}

/** A watch that watches nothing, and why. */
export const watchingNothing = (input: { readonly why: string; readonly watching: Watching }): CommentWatch => ({
  notWatching: input.why, watching: async () => input.watching, reply: async () => ({ refused: `this machine watches nothing: ${input.why}` }),
  flags: async () => [],
  changeFlag: async () => ({ refused: `this machine watches nothing, so no flag rule applies: ${input.why}` }),
});

/**
 * The watch as the daemon starts it. What is asked of it meanwhile waits for it: an agent was told a refusal is final, so a
 * reply sent as the daemon starts must not be refused for that. A start that fails watches nothing, and says why.
 */
export const startedCommentWatch = (starting: Promise<CommentWatch>): Pick<CommentWatch, 'watching' | 'reply' | 'flags' | 'changeFlag'> & { readonly started: Promise<CommentWatch> } => {
  const started = starting.catch((cause: unknown) => {
    const reason = `it could not start: ${describeFailure(cause)}`;
    return watchingNothing({ why: reason, watching: { state: 'not watching', reason } });
  });
  return {
    started, watching: async () => (await started).watching(), reply: async (words) => (await started).reply(words),
    flags: async () => (await started).flags(), changeFlag: async (change) => (await started).changeFlag(change),
  };
};

/**
 * The optional drafting routes. New conversations assigned an unavailable variant use T3.
 */
export const experimentVariants = (input: {
  readonly folder: string;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly claudeCommand: string | undefined;
  readonly account: string;
  readonly agents: WriterSelection | undefined;
}): ReadonlyArray<ExperimentVariant> => {
  const { folder, sources, claudeCommand, account, agents } = input;
  const drafting = (session: ConstructorParameters<typeof DraftingDispatcher>[0]['session']) => new DraftingDispatcher({ session, sources });
  const maybeClaudeCommand = Option.fromUndefinedOr(claudeCommand);
  const maybeAgents = Option.fromUndefinedOr(agents);
  const withAcp = Option.match(maybeAgents, {
    onNone: () => [],
    onSome: (selection) => selection.backends.filter((backend) => Option.isSome(backend.acpAgent())),
  });
  return [
    Option.match(maybeClaudeCommand, {
      onNone: (): ExperimentVariant => ({ name: 'native', unavailable: 'no claude CLI was found on this machine' }),
      onSome: (command): ExperimentVariant => ({ name: 'native', route: drafting(new ClaudeSession({ folder: path.join(folder, 'native'), command, account })) }),
    }),
    Option.match(maybeAgents, {
      onNone: (): ExperimentVariant => ({ name: 'custom', unavailable: NO_SUBSCRIPTION }),
      onSome: (selection): ExperimentVariant =>
        withAcp.length === 0
          ? { name: 'custom', unavailable: 'no inference subscription here can start its Agent Client Protocol agent: no Node.js was found to run it on, or skill-sync\'s install lacks it' }
          : {
            name: 'custom', route: drafting(new AgentHarness({
              folder: harnessFolder(folder), log: new SqliteHarnessLog(harnessLog(folder), () => Date.now() / 1000), acp: new SubprocessAcpClient(),
              selection, timeoutMs: HARNESS_TURN_MS,
            })),
          },
    }),
  ];
};

/** Starts the watch on what the machine's settings file names. Nothing is made on a machine whose settings name nothing. */
export const startCommentWatch = async (input: {
  readonly home: string; readonly settingsFile: string; readonly claudeCommand: string | undefined;
  /** Hands one feedback item to this machine's skill refinement; the same arrival and slug always name the same item. */
  readonly handOverFeedback: (item: { readonly arrived: Date; readonly slug: string; readonly text: string }) => Promise<string>;
  readonly skillSync: SourceDeps['skillSync'];
}): Promise<CommentWatch> => {
  const { home } = input;
  const cannot = (reason: string) => watchingNothing({ why: reason, watching: { state: 'not watching', reason } });
  const settings = await Effect.runPromise(Effect.result(readWatchSettings(input.settingsFile)));
  if (Result.isFailure(settings)) return cannot(settings.failure);
  const { comments, harnesses } = settings.success;
  if (comments.sources.length === 0) return watchingNothing({ why: 'this machine\'s settings name nothing to watch', watching: { state: 'nothing set up' } });
  const t3 = await Effect.runPromise(Effect.result(readT3Settings(t3File(home))));
  const maybeHarness = Option.fromUndefinedOr(watchHarness({ comments, harnesses }));
  const maybeHarnessName = Option.fromUndefinedOr(comments.harness);
  if (Option.isNone(maybeHarness) || Option.isNone(maybeHarnessName)) {
    return cannot('this machine\'s settings name no comment watch harness');
  }
  const harness = maybeHarness.value;
  const harnessName = maybeHarnessName.value;
  // 👀 on a comment nobody can be told of would say an agent has it.
  if (Result.isFailure(t3) && harness.kind === 't3') return cannot(t3.failure);
  // A conversation T3 already has stays with T3 when another harness answers the new ones.
  const t3Projects = Object.values(harnesses).flatMap((defined) => (defined.kind === 't3' ? [defined.project] : []));
  const maybeT3Project = harness.kind === 't3'
    ? Option.some(harness.project)
    : t3Projects.length === 1 ? EffectArray.head(t3Projects) : Option.none<string>();
  const t3Project = Option.getOrUndefined(maybeT3Project);
  const subscriptions = await Effect.runPromise(Effect.result(readInferenceSubscriptions(input.settingsFile)));
  if (Result.isFailure(subscriptions)) return cannot(subscriptions.failure);
  const client = await Effect.runPromise(pipe(HttpClient.HttpClient, Effect.provide(FetchHttpClient.layer)));
  const { tag } = comments;
  const sources = sourcesOf({ settings: comments, client, signIn: (by) => new CommandSignIn({ ...by, home }), home, skillSync: input.skillSync });
  const folder = watchFolder(home);
  const maybeCopy = Option.fromNullOr(locateSkillCopy({ home, claudeConfigDir: process.env["SKILL_REFINEMENT_CLAUDE_CONFIG_DIR"] }));
  const account = Option.match(maybeCopy, { onNone: () => path.join(home, '.claude'), onSome: (copy) => copy.accountFolder });
  const maybeAgents = Option.fromUndefinedOr(liveWriters({ home, scratch: path.join(folder, 'agents'), claudeCommand: input.claudeCommand, subscriptions: subscriptions.success }));
  const transport = new CommentRouterWebhooks({
    settings: Result.isSuccess(t3) ? t3.success : { commentRouters: {} },
    client,
    availableAgents: async () => (Option.isNone(maybeAgents) ? [] : (await maybeAgents.value.available()).map((s) => s.provider)),
  });
  const told = new T3({ transport, project: t3Project });
  const jevKeyFile = Option.getOrNull(Option.map(maybeCopy, (copy) => copy.jevKeyFile));
  const jevFallback = Option.getOrUndefined(Option.map(maybeAgents, (selection) => writerJev(selection)));
  // Jev on TypeSafe, with the agents answering its questions where TypeSafe cannot, as skill refinement asks it.
  const jev = await Effect.runPromise(pipe(Jev, Effect.provide(JevLive({ apiKey: typesafeApiKeyFrom(jevKeyFile), model: JEV_MODEL }, jevFallback))));
  const maybeSlack = Option.fromUndefinedOr(comments.slack);
  const watch = await makeCommentWatch({
    folder, sources, told, jev, tag,
    // With no subscription that can run here, Find lesson waits, as every agent step does for one that can.
    writer: Option.match(maybeAgents, {
      onNone: (): IWriter => ({ *write() { return yield* unavailable('writer', NO_SUBSCRIPTION); } }),
      onSome: (selection) => selection.writer,
    }),
    writerModel: describeSubscriptions(subscriptions.success), preferences: writerModels(subscriptions.success), handOverFeedback: handOverWith(input.handOverFeedback),
    harness: { name: harnessName, harnesses, home, ...(Option.isSome(maybeSlack) ? { slack: maybeSlack.value } : {}) }, t3Project,
    variants: experimentVariants({ folder, sources, claudeCommand: input.claudeCommand, account, agents: Option.getOrUndefined(maybeAgents) }),
  });
  // The engine starts with the runtime; a run cut off by a restart goes on from its records.
  try {
    await watch.runtime.runPromise(Effect.void);
  } catch (cause) {
    await watch.stop();
    throw cause;
  }
  const said = (what: string) => (e: unknown) => console.error(`[comment watch] ${what}: ${describeFailure(e)}`);
  const waiting = () => {
    void watch.deliver().catch(said('what was found could not be delivered'));
    void watch.post().catch(said('what was handed over could not be posted'));
    void watch.settle().catch(said('a discussion could not be settled'));
    void watch.reviewTitle().catch(said('a suggested title could not be reviewed'));
    void watch.handOverFeedback().catch(said('feedback could not be handed over'));
    void watch.remind().catch(said('missing replies could not be requested'));
    void watch.askForProgress().catch(said('a check-in could not be asked for'));
  };
  const turn = () => {
    void watch.measure().catch(said('could not measure comment runs'));
    void watch.find().catch(said('a read did not start'));
    waiting();
  };
  watch.platform.steps.onRunEnded(waiting);
  const reading = setInterval(turn, FIND_EVERY_SECONDS * 1000);
  turn();
  const stopSystemWorkflows = runSystemWorkflows({ platform: watch.platform, run: (start) => watch.runtime.runPromise(start), said });
  return {
    notWatching: Option.getOrNull(Option.none<string>()),
    workflows: { platform: watch.platform, events: [{
      workflow: FIND_WORKFLOW, event: 'scan',
      description: 'Start a scan of all configured comment sources. The normal reconciliation rules apply.',
      schema: async () => z.toJSONSchema(z.strictObject({})),
      validate: fields => z.strictObject({}).parse(fields),
      async submit({ arrived }) {
        await watch.find(arrived);
        return { accepted: true, turn: arrived };
      },
    }] },
    stop: async () => {
      clearInterval(reading);
      stopSystemWorkflows();
      await watch.stop();
    },
    receive: watch.receive,
    reply: watch.reply,
    flags: watch.flags,
    changeFlag: watch.changeFlag,
    watching: () => Effect.runPromise(Effect.gen(function* () {
      const places: Array<ReturnType<typeof watchedPlace>> = [];
      for (const source of sources) places.push(...(yield* watch.store.watched(source)).map(watchedPlace));
      return { state: 'watching' as const, places };
    })),
  };
};
