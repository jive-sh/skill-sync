/** ANSWER A SLACK HARNESS COMMAND: one run a command, which runs it on this machine's workflows and posts the result in its thread. */
import { action, activity, emit, onEvent } from '../workflow-activity';
import { A_STEP_FAILS, describeFailure, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Deferred, Effect, Option, pipe, Schema } from 'effect';
import type { SlackApi } from '../slack/api';
import { runCommand, type MachineWorkflows } from './run';
import { commandIn } from './syntax';

export const COMMAND_WORKFLOW = 'Answer harness command';
/** One command holds up every later one, so none may hang. */
const RUN_LIMIT = '5 minutes';

/** A message that holds a command. */
const CommandPost = Schema.Struct({
  channel: Schema.String,
  /** The first message of the thread the command is in: the command's own where it started none. */
  root: Schema.String,
  ts: Schema.String,
  /** Who posted it, and so whom the result mentions: an agent in Slack answers only a bot message that mentions it. */
  botUser: Schema.String,
  text: Schema.String,
});
export type CommandPost = typeof CommandPost.Type;

/** What the post of a command's result is found by again, so it is posted once. */
export const resultOf = ({ channel, root, ts }: Pick<CommandPost, 'channel' | 'root' | 'ts'>) => ({ channel, root, requestId: 'command:' + ts });

export const defineCommandWorkflow = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly api: SlackApi;
  /** None while this machine is signed out. */
  readonly workflows: () => Option.Option<MachineWorkflows>;
  /** Done once the commands are to stop. A stop waits for the step in progress, and a workflow may never answer. */
  readonly stopping: Deferred.Deferred<never, string>;
}) => {
  const { defineStep, defineWorkflow } = deps.platform.steps;
  const at = import.meta.path;
  const run = defineStep({
    name: 'Run command', runs: 'deterministic', at, description: 'Reads this machine’s workflows, or submits the event to one, as an MCP client does.',
    success: Schema.String,
  });
  const post = defineStep({
    name: 'Post result', runs: 'deterministic', at, description: 'Posts the result in the command’s thread, mentioning the agent that asked.',
    success: Schema.String, reason: (ts) => `posted: ${ts}`,
  });

  const workflow = defineWorkflow({
    at, item: Option.getOrNull(Option.none<never>()), description: 'Runs a command the agent of a Slack harness posted in the harness’s channel, and answers it in the same thread.',
    steps: () => [
      activity({ step: run, inputs: [onEvent('Slack channel', 'harness command posted')], effects: [emit('workflow', 'submitted event')] }),
      activity({ step: post, effects: [action('Slack thread', 'post result')] }),
    ],
    graph: () => [
      { from: RUN_STARTS, to: run.name, when: 'a command was posted' },
      { from: run.name, to: post.name, when: 'run' },
      { from: post.name, to: RUN_ENDS, when: 'answered' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'tried again in a new run' },
    ],
  // A failed run's failure is what the same ID gives from then on, so each try has a run of its own.
  })(COMMAND_WORKFLOW, { payload: { run: Schema.String, command: CommandPost }, idempotencyKey: (payload) => payload.run, success: Schema.Void, error: Schema.String });

  const layer = workflow.toLayer(({ command }) => Effect.gen(function* () {
    const { channel, root, ts, botUser } = command;
    const text = yield* run.run(Effect.gen(function* () {
      const maybeCommand = commandIn(command.text);
      if (Option.isNone(maybeCommand)) return yield* Effect.fail('the message holds no command');
      const maybeWorkflows = deps.workflows();
      if (Option.isNone(maybeWorkflows)) return yield* Effect.fail('this machine is signed out');
      const workflows = maybeWorkflows.value;
      const answer = Effect.tryPromise({
        try: (signal) => runCommand({
          command: maybeCommand.value, workflows, signal,
          // A command tried again submits the event it submitted before.
          request: { id: ts, clientId: `slack:${channel}:${root}` },
        }),
        catch: (cause) => describeFailure(cause),
      });
      return yield* pipe(Effect.raceFirst(Deferred.await(deps.stopping), answer), Effect.timeoutOrElse({ duration: RUN_LIMIT, orElse: () => Effect.fail(`the workflow gave no answer within ${RUN_LIMIT}`) }));
    }), { subject: ts });
    yield* post.run(Effect.mapError(
      Effect.gen(() => deps.api.postOnce({ ...resultOf(command), mention: botUser, text })), (e) => e.plain,
    ), { subject: ts });
  }));
  return { layer };
};
