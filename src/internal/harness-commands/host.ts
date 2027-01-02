/**
 * THE SLACK HARNESSES' COMMANDS: reads the channel of each Slack harness the settings define, and starts a run for each command
 * its agent posts there. It asks no approval: the settings name the channel and the agent, and that is who may start this
 * machine's workflows.
 */
import { describeFailure, type WorkflowDeclaration } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Deferred, Effect, Exit, Layer, ManagedRuntime, Option, pipe, Scope } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import fs from 'node:fs';
import { readWatchSettings } from '../comment-watch/settings';
import { runner, runSystemWorkflows } from '../local-platform';
import { SlackApi } from '../slack/api';
import { slackTokenFile } from '../slack/app';
import { harnessChannels, PolledChannel, type HarnessChannel } from './channel';
import { openChannels } from './channels';
import { channelsDatabase, commandsEngineDatabase, commandsFolder } from './paths';
import { commandsPlatform } from './platform';
import type { MachineWorkflows } from './run';
import { COMMAND_WORKFLOW, defineCommandWorkflow, type CommandPost } from './workflow';

/** How often the channels are read. An agent that posted a command waits for its result. */
const POLL_EVERY_MS = 5_000;
/** How long a channel rests after it could not be read, or a command in it not answered. */
const REST_MS = 30_000;

export interface HarnessCommands {
  readonly declaredWorkflows: () => ReadonlyArray<WorkflowDeclaration>;
  readonly platform?: ReturnType<typeof commandsPlatform>;
  readonly stop: () => Promise<void>;
}
const NOTHING_TO_READ: HarnessCommands = { declaredWorkflows: () => [], stop: async () => {} };

/** The workflow on an engine of its own, and one turn over the channels; a test runs it over a fake Slack. */
export const hostCommands = async ({ home, channels, api, workflows }: {
  readonly home: string;
  readonly channels: ReadonlyArray<HarnessChannel>;
  readonly api: SlackApi;
  readonly workflows: () => MachineWorkflows | undefined;
}) => {
  const workflowsOption = (): Option.Option<MachineWorkflows> => Option.fromUndefinedOr(workflows());
  const folder = commandsFolder(home);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const databaseScope = Scope.makeUnsafe();
  const record = await Effect.runPromise(pipe(
    openChannels(channelsDatabase(folder)), Scope.provide(databaseScope),
    Effect.onError((cause) => Scope.close(databaseScope, Exit.failCause(cause))),
  ));
  const platform = commandsPlatform(folder);
  const stopping = Deferred.makeUnsafe<never, string>();
  const { layer } = defineCommandWorkflow({ platform, api, workflows: workflowsOption, stopping });
  const runtime = ManagedRuntime.make(pipe(
    // The platform's own workflows (Retention) run in the same engine.
    Layer.mergeAll(layer, platform.system.layer as Layer.Layer<never>),
    Layer.provideMerge(runner('harness-commands', commandsEngineDatabase(folder))),
  ));
  const start = (command: CommandPost) => {
    const maybeDeclaration = EffectArray.findFirst(platform.steps.declaredWorkflows(), (d) => d.name === COMMAND_WORKFLOW);
    if (Option.isNone(maybeDeclaration)) return Promise.reject(new Error(`Workflow declaration ${COMMAND_WORKFLOW} was not registered`));
    return runtime.runPromise(maybeDeclaration.value.startOn({ run: crypto.randomUUID(), command }, { wait: true }));
  };

  const polled = channels.map((at) => ({ at, channel: new PolledChannel({ api, channels: record, at }), restsUntil: 0, problem: '' }));
  const answer = (channel: PolledChannel) => Effect.gen(function* () {
    const { commands, answeredTo } = yield* Effect.mapError(Effect.gen(() => channel.unanswered()), (e) => (typeof e === 'string' ? e : e.plain));
    const failures: string[] = [];
    // One at a time: an agent can post the next before it reads what the last one gave.
    for (const command of commands) {
      const ran = yield* Effect.result(Effect.tryPromise({ try: () => start(command), catch: (cause) => describeFailure(cause) }));
      if (ran._tag === 'Failure') failures.push(`the command at ${command.ts} was not answered: ${ran.failure}`);
    }
    if (failures.length > 0) return yield* Effect.fail(failures.join('; '));
    yield* channel.answered(answeredTo);
  });

  const turn = Effect.gen(function* () {
    if (Option.isNone(workflowsOption())) return;
    // A run cut off by a restart posts its own result. Its command would look unanswered until then.
    if ((yield* platform.storage.engine.runningRuns(COMMAND_WORKFLOW)) > 0) return;
    for (const one of polled) {
      if (api.now() < one.restsUntil) continue;
      const answered = yield* Effect.result(answer(one.channel));
      if (answered._tag === 'Success') {
        one.problem = '';
        continue;
      }
      one.channel.readAgain();
      one.restsUntil = api.now() + REST_MS;
      if (one.problem !== answered.failure) console.error(`[harness commands] ${one.at.channel}: ${answered.failure}`);
      one.problem = answered.failure;
    }
  });

  let going: Option.Option<Promise<void>> = Option.none();
  return {
    platform, runtime,
    /** One turn at a time: a call during one shares it. */
    turn: (): Promise<void> => {
      if (Option.isSome(going)) return going.value;
      const promise = Effect.runPromise(Effect.raceFirst(Deferred.await(stopping), turn)).finally(() => {
        going = Option.none();
      });
      going = Option.some(promise);
      return promise;
    },
    /** Waits for no command: one cut off here is run again after the next start, as the same request. */
    async stop() {
      Deferred.doneUnsafe(stopping, Exit.fail('this computer stopped reading commands'));
      await Promise.allSettled(Option.toArray(going));
      await runtime.dispose();
      await Effect.runPromise(Scope.close(databaseScope, Exit.void));
    },
  };
};

/** Starts reading the harness channels. A start that fails reads none, and the daemon's log says why; nothing is made where no Slack harness is defined. */
export const startHarnessCommands = async (input: {
  readonly home: string; readonly settingsFile: string; readonly workflows: () => MachineWorkflows | undefined;
}): Promise<HarnessCommands> => {
  const { home, settingsFile, workflows } = input;
  const said = (what: string) => (e: unknown) => console.error(`[harness commands] ${what}: ${describeFailure(e)}`);
  try {
    const { harnesses, comments: { slack } } = await Effect.runPromise(readWatchSettings(settingsFile));
    const channels = harnessChannels(harnesses);
    if (channels.length === 0) return NOTHING_TO_READ;
    const client = await Effect.runPromise(pipe(HttpClient.HttpClient, Effect.provide(FetchHttpClient.layer)));
    const host = await hostCommands({ home, channels, workflows, api: new SlackApi({ client, tokenFile: slackTokenFile(home, slack), slack }) });
    const { platform, runtime } = host;
    // The engine starts with the runtime; a run cut off by a restart goes on from its records.
    try {
      await runtime.runPromise(Effect.void);
    } catch (cause) {
      await host.stop();
      throw cause;
    }
    let stopped = false;
    const poll = () => { void host.turn().catch((cause: unknown) => { if (!stopped) said('the channels could not be read')(cause); }); };
    const polling = setInterval(poll, POLL_EVERY_MS);
    poll();
    const stopSystemWorkflows = runSystemWorkflows({ platform, run: (start) => runtime.runPromise(start), said });
    return {
      platform, declaredWorkflows: platform.steps.declaredWorkflows,
      async stop() {
        stopped = true;
        clearInterval(polling);
        stopSystemWorkflows();
        await host.stop();
      },
    };
  } catch (cause) {
    said('they could not start')(cause);
    return NOTHING_TO_READ;
  }
};
