import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { COMMAND_GUIDE, commandIn, commandText } from './syntax';

const workflow = { machineId: 'my-mac', workflow: 'pr-watch' };
const submitted = {
  name: 'workflows_submit_event', workflow, operation: 'submitEvent',
  args: { event: 'review', requestId: 'one', fields: { url: 'https://github.com/a/b/pull/1', count: 2 } },
};
const SUBMIT = 'workflows_submit_event my-mac.pr-watch review one\n{\n  "url": "https://github.com/a/b/pull/1",\n  "count": 2\n}';

test.each([
  { name: 'a list', text: 'workflows_list', command: { name: 'workflows_list' } },
  { name: 'a description', text: 'workflows_describe my-mac.pr-watch', command: { name: 'workflows_describe', workflow, operation: 'describe', args: {} } },
  { name: 'a task list', text: 'workflows_list_tasks my-mac.pr-watch', command: { name: 'workflows_list_tasks', workflow, operation: 'listTasks', args: {} } },
  { name: 'a task list of a length', text: 'workflows_list_tasks my-mac.pr-watch 5', command: { name: 'workflows_list_tasks', workflow, operation: 'listTasks', args: { limit: 5 } } },
  { name: 'a task', text: 'workflows_get_task my-mac.pr-watch 12', command: { name: 'workflows_get_task', workflow, operation: 'getTask', args: { task: '12' } } },
  { name: 'an event', text: SUBMIT, command: submitted },
  { name: 'an event in a code block', text: '```\n' + SUBMIT + '\n```', command: submitted },
  { name: 'an event with its fields in a code block', text: SUBMIT.replace('\n', '\n```json\n') + '\n```', command: submitted },
  { name: 'a command after a mention', text: '<@UAGENT> workflows_list', command: { name: 'workflows_list' } },
  { name: 'a command written as code', text: '`workflows_describe my-mac.pr-watch`', command: { name: 'workflows_describe', workflow, operation: 'describe', args: {} } },
  { name: 'a command under empty lines', text: '\n\n  workflows_list  ', command: { name: 'workflows_list' } },
])('$name is read', ({ text, command }) => {
  expect<unknown>(Option.getOrThrow(commandIn(text))).toEqual(command);
});

test.each([
  { name: 'words after a list', text: 'workflows_list please', why: 'nothing after its name' },
  { name: 'no workflow', text: 'workflows_describe', why: 'A workflow ID comes first' },
  { name: 'a workflow without its computer', text: 'workflows_describe pr-watch', why: 'A workflow ID comes first' },
  { name: 'words after a description', text: 'workflows_describe my-mac.pr-watch please', why: 'only a workflow ID' },
  { name: 'a length that is no number', text: 'workflows_list_tasks my-mac.pr-watch all', why: 'only how many tasks' },
  { name: 'extra words after a task list length', text: 'workflows_list_tasks my-mac.pr-watch 5 extra', why: 'only how many tasks' },
  { name: 'no task', text: 'workflows_get_task my-mac.pr-watch', why: 'one task ID' },
  { name: 'extra words after a task ID', text: 'workflows_get_task my-mac.pr-watch 12 extra', why: 'one task ID' },
  { name: 'no request ID', text: 'workflows_submit_event my-mac.pr-watch review\n{}', why: 'a request ID' },
  { name: 'extra words after request ID', text: 'workflows_submit_event my-mac.pr-watch review one extra\n{}', why: 'a request ID' },
  { name: 'no fields', text: 'workflows_submit_event my-mac.pr-watch review one', why: 'one JSON object' },
  { name: 'fields that are a list', text: 'workflows_submit_event my-mac.pr-watch review one\n[]', why: 'one JSON object' },
  { name: 'fields that are null', text: 'workflows_submit_event my-mac.pr-watch review one\nnull', why: 'one JSON object' },
  { name: 'fields that are a primitive', text: 'workflows_submit_event my-mac.pr-watch review one\n42', why: 'one JSON object' },
  { name: 'fields that are invalid JSON', text: 'workflows_submit_event my-mac.pr-watch review one\n{bad}', why: 'one JSON object' },
  { name: 'words under the fields', text: SUBMIT + '\nThanks!', why: 'one JSON object' },
])('a command with $name says what is wrong', ({ text, why }) => {
  const command = Option.getOrThrow(commandIn(text));
  expect('malformed' in command ? command.malformed : command).toContain(why);
});

test.each([
  { name: 'an answer', text: 'I will run workflows_list next.' },
  { name: 'a command under other words', text: 'Listing them now:\nworkflows_list' },
  { name: 'another word', text: 'workflows_delete my-mac.pr-watch' },
  { name: 'an inherited property', text: 'constructor my-mac.pr-watch' },
  { name: 'a bare mention', text: '<@UAGENT>' },
  { name: 'nothing', text: ' \n ' },
])('$name is no command', ({ text }) => {
  expect(Option.isNone(commandIn(text))).toBe(true);
});

// Claude Tag's rich text shows a link without its scheme, and its notification text collapses the lines.
test('a link in the fields keeps its URL', () => {
  const text = commandText({
    ts: '1.000001', text: 'workflows_submit_event my-mac.pr-watch review one { "url": "<https://github.com/a/b/pull/1|github.com/a/b/pull/1>", "count": 2 }',
    blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
      { type: 'text', text: 'workflows_submit_event my-mac.pr-watch review one\n{ "url": "' },
      { type: 'link', url: 'https://github.com/a/b/pull/1', text: 'github.com/a/b/pull/1' },
      { type: 'text', text: '", "count": 2 }' },
    ] }] }],
  });
  expect<unknown>(Option.getOrThrow(commandIn(text))).toEqual(submitted);
  expect<unknown>(Option.getOrThrow(commandIn(commandText({ ts: '1.000001', text: SUBMIT.replace('https://github.com/a/b/pull/1', '<https://github.com/a/b/pull/1|github.com/a/b/pull/1>') })))).toEqual(submitted);
});

test('the guide gives the syntax of every command', () => {
  for (const usage of [
    '`workflows_list`', '`workflows_describe <workflow ID>`', '`workflows_list_tasks <workflow ID> [how many, from 1 to 100]`',
    '`workflows_get_task <workflow ID> <task ID>`', '`workflows_submit_event <workflow ID> <event> <request ID>`',
  ]) expect(COMMAND_GUIDE).toContain(usage);
});
