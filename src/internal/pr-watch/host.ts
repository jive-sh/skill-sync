/**
 * PR WATCH'S RUNNER: hosts its workflows' engine inside the skill-sync daemon, on a machine whose settings hold a
 * `pullRequestWatch` rule, and starts a scan each time one is due. An agent reaches it as it reaches any workflow: through
 * the event it declares (`workflows.ts`).
 */
import { describeFailure } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Layer, ManagedRuntime, Option, pipe } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import path from 'node:path';
import { CommentRouterWebhooks, readT3Settings, t3File, type ICommentRouterTransport } from '../comment-router';
import { harnessNamed } from '../harnesses';
import { runner, runSystemWorkflows } from '../local-platform';
import type { WorkflowHost } from '../workflows';
import { liveWriters } from '../writer/live';
import { readInferenceSubscriptions } from '../writer/subscriptions';
import { prWatchEngineDatabase, prWatchFolder } from './paths';
import { prWatchPlatform } from './platform';
import { defineReviewWatch } from './service';
import type { PrSettings } from './settings';
import type { PrWatching } from './watching';
import type { defineReviews } from './workflow';

/** How often a scan that has come due is looked for. */
const POLL_EVERY_MS = 5_000;

/** The running PR Watch, or why none runs. */
export interface PrWatch {
  readonly workflows?: WorkflowHost;
  readonly watching: () => PrWatching;
  readonly stop?: () => Promise<void>;
}

/** Its workflows on an engine of their own, in its folder under `home`; a test defines them over fakes. */
export const hostReviews = async (home: string, define: (platform: ReturnType<typeof prWatchPlatform>) => ReturnType<typeof defineReviews>) => {
  const folder = prWatchFolder(home);
  const platform = prWatchPlatform(folder);
  const reviews = await define(platform);
  const runtime = ManagedRuntime.make(pipe(
    // The platform's own workflows (Retention) run in the same engine.
    Layer.mergeAll(reviews.layer, platform.system.layer as Layer.Layer<never>),
    Layer.provideMerge(runner('pr-watch', prWatchEngineDatabase(folder))),
  ));
  reviews.bind((workflow, payload, wait) => {
    const declared = Option.getOrElse(
      EffectArray.findFirst(platform.steps.declaredWorkflows(), (d) => d.name === workflow),
      () => { throw new Error(`Unknown PR Watch workflow ${workflow}`); },
    );
    return runtime.runPromise(declared.startOn(payload, { wait }));
  });
  return {
    platform, reviews, runtime,
    async stop() {
      await reviews.stop();
      await runtime.dispose();
    },
  };
};

/** The Comment Router of each T3 project, where a rule has T3 write its briefs; where none does, nothing needs one. */
const commentRouter = (input: {
  readonly home: string; readonly settingsFile: string; readonly maybeClaudeCommand: Option.Option<string>;
  readonly settings: PrSettings; readonly client: HttpClient.HttpClient;
}): Effect.Effect<ICommentRouterTransport, string> => Effect.gen(function* () {
  const { home, client } = input;
  const { watch, harnesses } = input.settings;
  if (!watch.rules.some((rule) => Option.exists(Option.fromUndefinedOr(harnessNamed({ harnesses, name: rule.brief.harness })), (harness) => harness.kind === 't3'))) {
    return new CommentRouterWebhooks({ settings: { commentRouters: {} }, client, availableAgents: async () => [] });
  }
  const settings = yield* readT3Settings(t3File(home));
  const subscriptions = yield* readInferenceSubscriptions(input.settingsFile);
  const maybeAgents = Option.fromUndefinedOr(liveWriters({
    home,
    scratch: path.join(prWatchFolder(home), 'agents'),
    claudeCommand: Option.getOrUndefined(input.maybeClaudeCommand),
    subscriptions,
  }));
  return new CommentRouterWebhooks({
    settings,
    client,
    availableAgents: async () => Option.isNone(maybeAgents)
      ? []
      : (await maybeAgents.value.available()).map((s) => s.provider),
  });
});

interface PrWatchStart {
  readonly home: string; readonly settingsFile: string; readonly claudeCommand: string | undefined;
  readonly settings: Effect.Effect<PrSettings, string>;
}

const cannot = (reason: string): PrWatch => ({ watching: () => ({ state: 'not watching', reason }) });

/** Starts PR Watch on the machine's rules. A start that fails runs nothing, and says why; nothing is made where there is no rule. */
export const startPrWatch = (input: PrWatchStart): Promise<PrWatch> =>
  start(input).catch((cause: unknown) => cannot(`it could not start: ${describeFailure(cause)}`));

interface PrWatchReady {
  readonly settings: PrSettings;
  readonly client: HttpClient.HttpClient;
  readonly transport: ICommentRouterTransport;
}

const start = async (input: PrWatchStart): Promise<PrWatch> => {
  const { home } = input;
  const read = await Effect.runPromise(Effect.result(Effect.gen(function* () {
    const settings = yield* input.settings;
    if (settings.watch.rules.length === 0) return Option.none<PrWatchReady>();
    const client = yield* pipe(HttpClient.HttpClient, Effect.provide(FetchHttpClient.layer));
    const transport = yield* commentRouter({
      home: input.home,
      settingsFile: input.settingsFile,
      maybeClaudeCommand: Option.fromUndefinedOr(input.claudeCommand),
      settings,
      client,
    });
    return Option.some<PrWatchReady>({ settings, client, transport });
  })));
  if (read._tag === 'Failure') return cannot(read.failure);
  if (Option.isNone(read.success)) return { watching: () => ({ state: 'nothing set up' }) };
  const { settings, client, transport } = read.success.value;
  const said = (what: string) => (e: unknown) => console.error(`[pr watch] ${what}: ${describeFailure(e)}`);
  const host = await hostReviews(home, (platform) => defineReviewWatch({ home, settings, transport, client, platform }));
  const { reviews, platform, runtime } = host;
  // The engine starts with the runtime; a run cut off by a restart goes on from its records.
  try {
    await runtime.runPromise(Effect.void);
  } catch (cause) {
    await host.stop();
    throw cause;
  }
  const poll = () => { void reviews.turn().catch(said('could not start a review scan')); };
  const polling = setInterval(poll, POLL_EVERY_MS);
  poll();
  const stopSystemWorkflows = runSystemWorkflows({ platform, run: (start) => runtime.runPromise(start), said });
  return {
    workflows: { platform, events: reviews.events },
    watching: () => ({ state: 'watching', rules: reviews.status() }),
    async stop() {
      clearInterval(polling);
      stopSystemWorkflows();
      await host.stop();
    },
  };
};
