/**
 * THE COMMENT WATCH'S RUNNER: hosts its workflows' engine inside the skill-sync daemon, on a machine whose settings name
 * something to watch, and starts their runs. Find runs each turn of its schedule and as the daemon starts. Deliver, Post,
 * Settle, Review thread title, Hand over feedback and Ask for progress run while something waits in their queues: one run of
 * each at a time, the next as the last ends.
 */
import { SqliteClient } from '@effect/sql-sqlite-bun';
import {
  describeFailure, newRunId, oneTurnAtATime, queueOrder, SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL, START_LIMIT_SECONDS, TURN_LIMIT_MS, WORKFLOW_BUDGET_SQL,
} from '@jive-sh/workflow-platform';
import { Database } from 'bun:sqlite';
import { Crypto, Duration, Effect, Layer, ManagedRuntime, Option, pipe, Result } from 'effect';
import { ClusterWorkflowEngine, RunnerAddress, SingleRunner } from 'effect/cluster';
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
import type { DispatchServices } from './dispatch/send';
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
import { harnessFolder, harnessLog, t3File, watchDatabase, watchEngineDatabase, watchFolder, watchHeld } from './paths';
import { handOver } from './replies';
import { readWatches, type CommentWatchSettings } from './settings';
import { channelDispatch } from './dispatch/slack';
import { conversationKey, slackChannelOf } from './dispatch/conversation';
import { keyOf } from './key';
import type { ICommentStore, KnownEvent } from './store/interface';
import { startReviewWatch } from '../pr-watch/service';
import type { PrSettings } from '../pr-watch/settings';
import type { ICommentSource } from './source/interface';
import { CommandSignIn } from './source/sign-in';
import { sourcesOf } from './source/sources';
import { SqliteCommentStore } from './store/impl';
import { defineCommentWatch } from './workflow/comment-watch';
import { DELIVER_WORKFLOW } from './workflow/deliver';
import { FEEDBACK_WORKFLOW, handOverWith, type HandOverFeedback } from './workflow/feedback';
import { FIND_WORKFLOW } from './workflow/find';
import { POST_WORKFLOW } from './workflow/post';
import { REMIND_WORKFLOW } from './workflow/remind';
import { PROGRESS_WORKFLOW } from './workflow/progress';
import { SETTLE_WORKFLOW } from './workflow/settle';
import { TITLE_WORKFLOW } from './workflow/thread-title';
import { CommentRouterWebhooks, readT3Settings, T3, type ITold } from './t3';
import { repositoryProjects } from './source/github-pull-requests/settings';
import { watchedPlace } from './watched';
import type { Watching } from './watching';

/** How often every source is read. */
export const FIND_EVERY_SECONDS = 30;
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

/** Bun's WebCrypto, as the cluster's message storage needs it. */
const CryptoLive = Layer.succeed(Crypto.Crypto, Crypto.make({
  randomBytes: (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, data) => Effect.promise(async () => new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, new Uint8Array(data)))),
}));

/**
 * One run of each at a time: a read overlapping the last would only read the same stretch twice. Hand over feedback, the one
 * workflow with an agent step, also starts at one agent. Set once, never changed here.
 */
const ensureLimits = (folder: string) => {
  const db = new Database(watchDatabase(folder), { create: true });
  try {
    db.run('CREATE TABLE IF NOT EXISTS workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
    for (const workflow of [FIND_WORKFLOW, DELIVER_WORKFLOW, POST_WORKFLOW, SETTLE_WORKFLOW, TITLE_WORKFLOW, FEEDBACK_WORKFLOW, PROGRESS_WORKFLOW, REMIND_WORKFLOW]) {
      if (db.query(WORKFLOW_BUDGET_SQL).get(workflow) !== null) continue;
      db.query(SET_WORKFLOW_RUNS_SQL).run(workflow, 1, Date.now() / 1000);
      if (workflow === FEEDBACK_WORKFLOW) db.query(SET_WORKFLOW_BUDGET_SQL).run(workflow, 1, Date.now() / 1000);
    }
  } finally {
    db.close();
  }
};

/** The watch on one folder and its sources; a test gives sources and Jev over fakes. */
export const makeCommentWatch = (input: {
  readonly folder: string;
  readonly sources: ReadonlyArray<ICommentSource>;
  /** T3 handles its assigned conversations and all workflow control messages. */
  readonly told: ITold;
  readonly contextFor?: DispatchServices['contextFor'];
  readonly reviewAction?: DispatchServices['reviewAction'];
  /** Additional drafting routes and their availability. */
  readonly variants?: ReadonlyArray<ExperimentVariant>;
  readonly channelHarnesses?: { home: string; slack?: CommentWatchSettings['slack']; sources: CommentWatchSettings['sources']; harnesses: PrSettings['harnesses'] };
  /** What gives each new conversation its variant; OpenFeature on the watch's own flag rules where a test gives none. */
  readonly flags?: IFeatureFlags;
  /** What judges each reply against the style guide. */
  readonly jev: IJev;
  /** The inference subscriptions in their configured order, and what a step's record names as their model. */
  readonly writer: IWriter;
  readonly writerModel: string;
  /** Skill refinement's intake, which Hand over feedback gives each comment's feedback to. */
  readonly handOverFeedback: HandOverFeedback;
  readonly tag: string;
  /** Unix seconds; a test gives its own clock. */
  readonly now?: () => number;
}) => {
  const { folder, sources, told, jev, tag, writer, writerModel } = input;
  const now = input.now ?? (() => Date.now() / 1000);
  const platform = commentWatchPlatform(folder);
  ensureLimits(folder);
  const database = new Database(watchDatabase(folder));
  const channel = input.channelHarnesses && channelDispatch({ ...input.channelHarnesses, activeSources: sources, folder });
  const variants = [...(input.variants ?? []), ...(channel?.variants ?? [])];
  const routes: DispatchRoutes = {
    variants: new Map<string, IDispatcher>([[T3_VARIANT, new T3Dispatcher(told)], ...variants.flatMap((v) => ('route' in v ? [[v.name, v.route] as const] : []))]),
    unavailable: new Map(variants.flatMap((v) => ('unavailable' in v ? [[v.name, v.unavailable] as const] : []))),
  };
  const rules = new SqliteFlagRules(database, now);
  Effect.runSync(Effect.gen(() => rules.define(startingRule)));
  // One OpenFeature domain for each watch database, so two watches in one process never read each other's rules.
  const flags = input.flags ?? Effect.runSync(pipe(FeatureFlags, Effect.provide(FeatureFlagsLive({ rules, domain: watchDatabase(folder) }))));
  const experiment = new DispatchExperiment({ flags, channelRoutes: channel?.channelRoutes, variants: new Set(routes.variants.keys()) });
  const store = new SqliteCommentStore(database, heldIn(watchHeld(folder)), experiment);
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
    platform, sources, store, jev, routes, tag, now, onQueued, writer, writerModel, handOver: input.handOverFeedback,
    contextFor: input.contextFor, reviewAction: input.reviewAction,
    rests: (item) => { resting.mark({ item, now: now() }); },
    wake: (target) => { resting.forget(target); onQueued(); },
  });
  const runtime = ManagedRuntime.make(pipe(
    // The platform's own workflows (Retention) run in the same engine.
    Layer.mergeAll(watch.layer, store.metrics.exporter, platform.system.layer as Layer.Layer<never>),
    Layer.provideMerge(ClusterWorkflowEngine.layer),
    Layer.provideMerge(SingleRunner.layer({
      runnerStorage: 'sql',
      shardingConfig: { runnerAddress: Option.some(RunnerAddress.make('comment-watch', process.pid)), entityTerminationTimeout: Duration.minutes(10) },
    })),
    Layer.provideMerge(SqliteClient.layer({ filename: watchEngineDatabase(folder), busyTimeout: Duration.seconds(1) })),
    Layer.provideMerge(CryptoLive),
  ));

  const start = (workflow: string, payload: object) => {
    const declaration = platform.steps.declaredWorkflows().find((d) => d.name === workflow)!;
    return runtime.runPromise(Effect.timeout(declaration.startOn(payload, { wait: false }), `${START_LIMIT_SECONDS} seconds`));
  };

  /** Starts one Find. A turn is the time it starts: numbered from 1 each time the daemon starts, a turn already run would start nothing. */
  const find = () => start(FIND_WORKFLOW, { turn: Date.now() });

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
  let settlementWake: ReturnType<typeof setTimeout> | undefined;
  const settle: () => Promise<void> = keepGoing(SETTLE_WORKFLOW, 'settle signals', () => Effect.gen(function* () {
    const at = now();
    const maybeNext = yield* store.settlements.nextResume(at);
    if (settlementWake !== undefined) clearTimeout(settlementWake);
    if (!stopped && Option.isSome(maybeNext)) {
      settlementWake = setTimeout(() => {
        void whileRunning(settle).catch(said('a discussion could not be settled'));
      }, Math.ceil((maybeNext.value - at) * 1000));
    }
    return yield* store.settlements.pending(at);
  }));
  const reviewTitle = keepGoing(TITLE_WORKFLOW, 'suggested titles', () => Effect.gen(() => store.titles.pending()));
  const handOverRuns = keepGoing(FEEDBACK_WORKFLOW, 'comments with feedback', () => Effect.gen(() => store.feedback.pending()));
  const remind = keepGoing(REMIND_WORKFLOW, 'missing replies', () => Effect.gen(() => store.remindersDue(now(), sources)));
  const askForProgress = keepGoing(PROGRESS_WORKFLOW, 'plans due a check-in', () => Effect.gen(() => store.progress.pending(now())));

  /** Takes an agent's words for a comment, and posts them now. Gives the link, or why not; run again, it posts nothing more. */
  const reply = async (words: { readonly key: string; readonly text: string }): Promise<Replied> => {
    const handed = await Effect.runPromise(handOver({ store, sources, tag, now })(words));
    if (!('id' in handed)) return handed;
    const until = Date.now() + REPLY_WAIT_MS;
    for (;;) {
      await post();
      const made = await Effect.runPromise(Effect.gen(() => store.post({ id: handed.id, now: now() })));
      if (made.refused !== null) return { refused: made.refused };
      if (made.style?.verdict === 'sent back' && made.overlongTitleWords !== undefined) {
        return { refused: `The reply was sent back to drafting. ${made.style.reasons.join(' ')}` };
      }
      // Other style feedback goes to the drafting thread in its own delivery.
      if (made.style?.verdict === 'sent back') return { refused: 'it fails the style guide and is sent back to drafting: why comes in a message of its own, which you redraft from' };
      if (Option.isSome(made.posted)) return { posted: made.posted.value.url };
      if (Date.now() > until) return { waiting: 'it is kept, and is posted once it passes the style check and can be; one sent back to drafting comes back to you in a message of its own' };
      await Bun.sleep(250);
    }
  };

  /** A rule as `skill-sync flag` shows it, with each of its variants this machine cannot run. */
  const shown = (rule: FlagRule): ShownFlag => ({
    ...rule,
    unavailable: rule.split.flatMap(({ variant }) => {
      const reason = rule.flag === startingRule.flag ? routes.unavailable.get(variant) : undefined;
      return reason === undefined ? [] : [{ variant, reason }];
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
    find: () => whileRunning(find), deliver: () => whileRunning(deliver), post: () => whileRunning(post),
    stop: async () => {
      stopped = true;
      channel?.stop();
      if (settlementWake !== undefined) clearTimeout(settlementWake);
      try {
        await runtime.dispose();
      } finally {
        await Promise.allSettled(pending);
        database.close();
      }
    },
  };
};

/** What became of an agent's words. */
export type Replied = { readonly posted: string } | { readonly waiting: string } | { readonly refused: string };

/** The running watch: what it watches now, as its own reads found it (`skill-sync watching`). */
export interface CommentWatch {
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
  const withAcp = agents?.backends.filter((backend) => Option.isSome(backend.acpAgent())) ?? [];
  return [
    claudeCommand === undefined
      ? { name: 'native', unavailable: 'no claude CLI was found on this machine' }
      : { name: 'native', route: drafting(new ClaudeSession({ folder: path.join(folder, 'native'), command: claudeCommand, account })) },
    agents === undefined
      ? { name: 'custom', unavailable: NO_SUBSCRIPTION }
      : withAcp.length === 0
        ? { name: 'custom', unavailable: 'no inference subscription here can start its Agent Client Protocol agent: no Node.js was found to run it on, or skill-sync\'s install lacks it' }
        : {
          name: 'custom', route: drafting(new AgentHarness({
            folder: harnessFolder(folder), log: new SqliteHarnessLog(harnessLog(folder), () => Date.now() / 1000), acp: new SubprocessAcpClient(),
            selection: agents, timeoutMs: HARNESS_TURN_MS,
          })),
        },
  ];
};

// Tell has reauthorized this event. Use the held plan for the exact delivery, never
// the discussion, a fresh Slack read, or the queue sample in the drafting prompt.
export async function approvedReview(store: ICommentStore, reviews: Pick<ReturnType<typeof startReviewWatch>, 'action'>, event: KnownEvent) {
  if (event.source !== 'slack' || event.kind !== 'plan approved') return;
  const assignment = store.dispatch.assignmentFor(event.key);
  if (!assignment?.startsWith('slack:')) return;
  const channel = slackChannelOf(event.ref);
  const queue = keyOf({ of: 'conversation', id: conversationKey(event.source, event) });
  const held = await Effect.runPromise(Effect.gen(function* () {
    const delivery = yield* store.untold(queue);
    if (Option.isNone(delivery)) return;
    const items = yield* store.undelivered(queue, delivery.value.id);
    return items.length === 1 ? items[0] : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined)));
  if (!channel || held?.source !== event.source || held.event.key !== event.key || held.event.kind !== event.kind ||
      held.event.ref !== event.ref || !held.event.text.trim()) {
    return '- I could not verify the original approved plan. Please request a new plan.';
  }
  return reviews.action({ channel, assignment, text: held.event.text, url: event.url });
}

/** Starts the watch on what the machine's settings file names. Nothing is made on a machine whose settings name nothing. */
export const startCommentWatch = async (input: {
  readonly home: string; readonly settingsFile: string; readonly claudeCommand: string | undefined;
  /** Hands one feedback item to this machine's skill refinement; the same arrival and slug always name the same item. */
  readonly handOverFeedback: (item: { readonly arrived: Date; readonly slug: string; readonly text: string }) => Promise<string>;
}): Promise<CommentWatch> => {
  const { home } = input;
  const cannot = (reason: string) => watchingNothing({ why: reason, watching: { state: 'not watching', reason } });
  const settings = await Effect.runPromise(Effect.result(readWatches(input.settingsFile)));
  if (settings._tag === 'Failure') return cannot(settings.failure);
  const { comments, prs } = settings.success;
  if (comments.sources.length === 0) return watchingNothing({ why: 'this machine\'s settings name nothing to watch', watching: { state: 'nothing set up' } });
  const t3 = await Effect.runPromise(Effect.result(readT3Settings(t3File(home))));
  // 👀 on a comment nobody can be told of would say an agent has it.
  const namedOnly = comments.sources.every(s => (s.kind === 'slack-channel' || s.kind === 'discord-channel')
    && s.harness && s.harness !== 't3') && prs.watch.rules.every(r => r.brief.harness !== 't3');
  if (t3._tag === 'Failure' && !namedOnly) return cannot(t3.failure);
  const subscriptions = await Effect.runPromise(Effect.result(readInferenceSubscriptions(input.settingsFile)));
  if (subscriptions._tag === 'Failure') return cannot(subscriptions.failure);
  const client = await Effect.runPromise(pipe(HttpClient.HttpClient, Effect.provide(FetchHttpClient.layer)));
  const { tag } = comments;
  const sources = sourcesOf({ settings: comments, client, signIn: (by) => new CommandSignIn({ ...by, home }), home });
  const folder = watchFolder(home);
  const copy = locateSkillCopy({ home, claudeConfigDir: process.env["SKILL_REFINEMENT_CLAUDE_CONFIG_DIR"] });
  const account = copy?.accountFolder ?? path.join(home, '.claude');
  const agents = liveWriters({ home, scratch: path.join(folder, 'agents'), claudeCommand: input.claudeCommand, subscriptions: subscriptions.success });
  const repositories = repositoryProjects(comments.sources);
  const transport = new CommentRouterWebhooks({ settings: t3._tag === 'Success' ? t3.success : { commentRouters: {} }, client, availableAgents: async () => (agents === undefined ? [] : (await agents.available()).map((s) => s.provider)) });
  const told = new T3({
    transport,
    // A repository named for two projects never gets this far: the settings are refused (`decodeSettings`).
    projectOfRepository: (repository) => ('twice' in repositories ? undefined : repositories.get(repository)),
  });
  // Jev on TypeSafe, with the agents answering its questions where TypeSafe cannot, as skill refinement asks it.
  const jev = await Effect.runPromise(pipe(Jev, Effect.provide(JevLive({ apiKey: typesafeApiKeyFrom(copy === null ? null : copy.jevKeyFile), model: JEV_MODEL }, agents === undefined ? undefined : writerJev(agents)))));
  let reviews!: ReturnType<typeof startReviewWatch>;
  const watch = makeCommentWatch({
    // Only a previously authorized request in this exact destination gets its PR Watch facts.
    contextFor: (event): string | undefined => {
      if (event.source !== 'slack') return;
      const channel = slackChannelOf(event.ref);
      const assignment = event.kind === 'comment' ? watch.store.dispatch.assignmentFor(event.key) : undefined;
      return channel ? reviews.context(channel, assignment, event.url) : undefined;
    },
    reviewAction: (event): Promise<string | undefined> => approvedReview(watch.store, reviews, event),
    folder, sources, told, jev, tag,
    // With no subscription that can run here, Find lesson waits, as every agent step does for one that can.
    writer: agents?.writer ?? { *write() { return yield* unavailable('writer', NO_SUBSCRIPTION); } },
    writerModel: describeSubscriptions(subscriptions.success), handOverFeedback: handOverWith(input.handOverFeedback),
    channelHarnesses: { home, slack: comments.slack, sources: comments.sources, harnesses: prs.harnesses },
    variants: experimentVariants({ folder, sources, claudeCommand: input.claudeCommand, account, agents }),
  });
  // The engine starts with the runtime; a run cut off by a restart goes on from its records.
  try {
    reviews = startReviewWatch({ home, settings: prs, transport, client });
    await watch.runtime.runPromise(Effect.void);
  } catch (cause) {
    reviews?.stop();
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
  const timers = [setInterval(turn, FIND_EVERY_SECONDS * 1000)];
  let stopped = false;
  turn();
  for (const w of watch.platform.system.workflows) {
    const run = () => { void watch.runtime.runPromise(w.start(Date.now())).catch(said(`${w.name} did not start`)); };
    timers.push(setTimeout(() => {
      if (stopped) return;
      run();
      timers.push(setInterval(run, w.everySeconds * 1000));
    }, w.firstAfterSeconds * 1000));
  }
  return {
    notWatching: null,
    stop: async () => {
      stopped = true;
      reviews.stop();
      for (const timer of timers) clearTimeout(timer);
      await watch.stop();
    },
    receive: watch.receive,
    reply: watch.reply,
    flags: watch.flags,
    changeFlag: watch.changeFlag,
    watching: () => Effect.runPromise(Effect.gen(function* () {
      const places: Array<ReturnType<typeof watchedPlace>> = [];
      for (const source of sources) places.push(...(yield* watch.store.watched(source)).map(watchedPlace));
      return { state: 'watching' as const, places, ...(prs.watch.rules.length ? { reviews: reviews.status() } : {}) };
    })),
  };
};
