/** Runs one command on this machine's workflows, and writes its result as the text the agent is answered with. */
import { Option, Schema } from 'effect';
import { formatWorkflowId } from '../wire';
import { workflowReply, type workflowDirectory, type WorkflowRequest } from '../workflows';
import { usageOf, type Command } from './syntax';

export type WorkflowDirectory = ReturnType<typeof workflowDirectory>;

/** This machine's workflows, under the ID it has now. */
export interface MachineWorkflows {
  readonly machineId: string;
  /** Has `work` done on the workflows that run now; a settings change waits until it is done. */
  readonly use: <A>(work: (directory: WorkflowDirectory) => Promise<A>) => Promise<A>;
}

/** Slack counts what it escapes as it is sent: `&` as `&amp;`. The rest of its 40,000 characters is for the mention. */
const LONGEST_RESULT = 39_000;
const lengthInSlack = (text: string): number => {
  let length = 0;
  for (const character of text) length += character === '&' || character === '<' || character === '>' ? 5 : 1;
  return length;
};
const resultText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const succeeded = (command: Command, value: unknown): string => {
  const text = `${command.name} succeeded.\n${resultText(value)}`;
  return lengthInSlack(text) <= LONGEST_RESULT ? text : `${command.name} succeeded, but its result is longer than a Slack message can hold.`;
};

export const runCommand = async ({ command, request, workflows, signal }: {
  readonly command: Command;
  /** Who asks, and the ID of this request. The same client and request ID submit an event once. */
  readonly request: Pick<WorkflowRequest, 'id' | 'clientId'>;
  readonly workflows: MachineWorkflows;
  readonly signal: AbortSignal;
}): Promise<string> => {
  const { machineId, use } = workflows;
  if ('malformed' in command) return `${command.name} was not run. ${command.malformed} Write it as:\n${usageOf(command.name)}`;
  if ('workflow' in command && command.workflow.machineId !== machineId) {
    return `${command.name} was not run. This computer is ${machineId}, and it runs only the workflows whose IDs start with "${machineId}."`;
  }
  return use(async (directory) => {
    signal.throwIfAborted();
    if (!('workflow' in command)) {
      return succeeded(command, directory.catalog.map(({ workflow, name, description }) => ({ workflow: formatWorkflowId({ machineId, workflow }), name, description })));
    }
    const { operation, args, workflow: { workflow } } = command;
    const maybeReply = Option.fromUndefinedOr(await workflowReply(directory, {
      type: 'workflowRequest', ...request, direct: true, workflow, operation, args,
    } satisfies WorkflowRequest));
    if (Option.isNone(maybeReply)) return `${command.name} was not run. The request is not one a workflow takes.`;
    const reply = maybeReply.value;
    return reply.ok ? succeeded(command, reply.value) : `${command.name} failed. ${reply.error}`;
  });
};
