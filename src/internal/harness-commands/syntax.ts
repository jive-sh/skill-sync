/**
 * THE COMMANDS A SLACK HARNESS CAN POST: how the agent in the harness's channel reads this machine's workflows and submits
 * an event to one. A message holds one command, and its first line is the command.
 */
import { Array as EffectArray, Option, Schema } from 'effect';
import { answerText, type Message } from '../slack/api';
import { parseWorkflowId, type WorkflowAddress } from '../wire';
import type { WorkflowRequest } from '../workflows';

type CommandName = 'workflows_list' | 'workflows_describe' | 'workflows_list_tasks' | 'workflows_get_task' | 'workflows_submit_event';

/** What a command asks of one workflow. */
export interface WorkflowCommand extends Pick<WorkflowRequest, 'operation' | 'args'> {
  readonly name: CommandName;
  readonly workflow: WorkflowAddress;
}
export type Command =
  | { readonly name: 'workflows_list' }
  | WorkflowCommand
  /** A message whose first line names a command but does not follow its syntax. */
  | { readonly name: CommandName; readonly malformed: string };

/** A command's words after its name, and the lines under it. */
interface Written { readonly words: ReadonlyArray<string>; readonly below: string }
type Read = Pick<WorkflowRequest, 'operation' | 'args'> | { readonly malformed: string };

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const fieldsIn = (json: string): Option.Option<Record<string, unknown>> => {
  try {
    const fields: unknown = JSON.parse(json);
    return isRecord(fields) && !Array.isArray(fields) ? Option.some(fields) : Option.none();
  } catch {
    return Option.none();
  }
};

/** The commands that name a workflow. Each reads the words after the workflow ID. */
const WORKFLOW_COMMANDS: Record<Exclude<CommandName, 'workflows_list'>, { readonly usage: string; readonly read: (written: Written) => Read }> = {
  workflows_describe: {
    usage: 'workflows_describe <workflow ID>',
    read: ({ words }) => (words.length === 0 ? { operation: 'describe', args: {} } : { malformed: 'It takes only a workflow ID.' }),
  },
  workflows_list_tasks: {
    usage: 'workflows_list_tasks <workflow ID> [how many, from 1 to 100]',
    read: ({ words }) => Option.match(EffectArray.head(words), {
      onNone: () => ({ operation: 'listTasks', args: {} }),
      onSome: (limit) => (words.length === 1 && /^\d+$/.test(limit)
        ? { operation: 'listTasks', args: { limit: Number(limit) } }
        : { malformed: 'After the workflow ID it takes only how many tasks to list.' }),
    }),
  },
  workflows_get_task: {
    usage: 'workflows_get_task <workflow ID> <task ID>',
    read: ({ words }) => (words.length === 1
      ? Option.match(EffectArray.head(words), {
        onNone: () => ({ malformed: 'It takes a workflow ID and one task ID.' }),
        onSome: (task) => ({ operation: 'getTask', args: { task } }),
      })
      : { malformed: 'It takes a workflow ID and one task ID.' }),
  },
  workflows_submit_event: {
    usage: 'workflows_submit_event <workflow ID> <event> <request ID>\n{"field": "value"}',
    read: ({ words, below }) => {
      const maybePair = words.length === 2
        ? Option.zipWith(EffectArray.get(words, 0), EffectArray.get(words, 1), (event, requestId) => ({ event, requestId }))
        : Option.none();
      if (Option.isNone(maybePair)) return { malformed: 'It takes a workflow ID, an event and a request ID.' };
      const { event, requestId } = maybePair.value;
      return Option.match(fieldsIn(below), {
        onNone: () => ({ malformed: 'The lines under it must be one JSON object holding the fields of the event, and nothing else.' }),
        onSome: (fields) => ({ operation: 'submitEvent', args: { event, requestId, fields } }),
      });
    },
  },
};
const isWorkflowCommand = (name: string): name is keyof typeof WORKFLOW_COMMANDS => Object.hasOwn(WORKFLOW_COMMANDS, name);
export const usageOf = (name: CommandName): string => (isWorkflowCommand(name) ? WORKFLOW_COMMANDS[name].usage : name);

/** What every request to a Slack harness says of the commands. */
export const COMMAND_GUIDE = [
  'You can read and start the workflows of the computer that sent this request by posting commands in this thread. Post each command as a message of its own, with the command alone on the first line. The answer comes in this thread and mentions you. Wait for it before you go on. A limit the request above sets on what you may do covers these commands too.',
  '- `workflows_list` lists the workflows with their IDs.',
  `- \`${usageOf('workflows_describe')}\` shows what a workflow does, its events and the fields each takes.`,
  `- \`${usageOf('workflows_list_tasks')}\` lists a workflow's newest tasks.`,
  `- \`${usageOf('workflows_get_task')}\` shows one task.`,
  '- `workflows_submit_event <workflow ID> <event> <request ID>` submits an event. Put its fields as one JSON object on the lines under the command. Choose a request ID for each submission, and use the same one and the same fields to retry it.',
].join('\n');

/** The text a command is read from. Slack shows a link by its label, and a field needs its URL. */
export const commandText = (message: Message): string => answerText(message, { linksAsUrls: true });

/** The command a text holds; none for any other text. A malformed one says why, so the agent that waits for it hears. */
export const commandIn = (text: string): Option.Option<Command> => {
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*```\w*\s*$/.test(line));
  const start = lines.findIndex((line) => line.trim() !== '');
  const maybeFirstLine = start === -1 ? Option.none<string>() : EffectArray.get(lines, start);
  if (Option.isNone(maybeFirstLine)) return Option.none();
  // The agent may mention the bot it answers, or write the command as code.
  const tokens = maybeFirstLine.value.replace(/^(?:\s*<?@[UW][A-Z0-9]+>?)+/, '').replace(/^[\s`]+|[\s`]+$/g, '').split(/\s+/);
  const name = Option.getOrElse(EffectArray.head(tokens), () => '');
  const words = tokens.slice(1);
  if (name === 'workflows_list') return Option.some(words.length === 0 ? { name } : { name, malformed: 'It takes nothing after its name.' });
  if (!isWorkflowCommand(name)) return Option.none();
  const id = Option.getOrElse(EffectArray.head(words), () => '');
  const rest = words.slice(1);
  const maybeWorkflow = Option.fromUndefinedOr(parseWorkflowId(id));
  if (Option.isNone(maybeWorkflow)) return Option.some({ name, malformed: 'A workflow ID comes first, as workflows_list gives it.' });
  const read = WORKFLOW_COMMANDS[name].read({ words: rest, below: lines.slice(start + 1).join('\n').replace(/`+\s*$/, '') });
  return Option.some('malformed' in read ? { name, malformed: read.malformed } : { name, workflow: maybeWorkflow.value, ...read });
};
