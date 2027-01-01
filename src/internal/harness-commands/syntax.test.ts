import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { COMMAND_GUIDE, commandIn, commandText, type Command } from './syntax';

const workflow = { machineId: 'my-mac', workflow: 'pr-watch' };
const submitted = {
  name: 'workflows_submit_event', workflow, operation: 'submitEvent',
  args: { event: 'review', requestId: 'one', fields: { url: 'https://github.com/a/b/pull/1', count: 2 } },
} satisfies Command;
const SUBMIT = 'workflows_submit_event my-mac.pr-watch review one\n{\n  "url": "https://github.com/a/b/pull/1",\n  "count": 2\n}';

test.each([
  { name: 'a list', text: 'workflows_list', command: { name: 'workflows_list' } },
  { name: 'a description', text: 'workflows_describe my-mac.pr-watch', command: { name: 'workflows_describe', workflow, operation: 'describe', args: {} } },
  { name: 'a task list', text: 'workflows_list_tasks my-mac.pr-watch', command: { name: 'workflows_list_tasks', workflow, operation: 'listTasks', args: {} } },
  { name: 'a task list of a length', text: 'workflows_list_tasks my-mac.pr-watch 5', command: { name: 'workflows_list_tasks', workflow, operation: 'listTasks', args: { limit: 5 } } },
  { name: 'a task', text: 'workflows_get_task my-mac.pr-watch 12', command: { name: 'workflows_get_task', workflow, operation: 'getTask', args: { task: '12' } } },
  { name: 'an event', text: SUBMIT, command: submitted },
  { name: 'an event after blank lines and mentions', text: '\r\n  \r\n<@U123> <@W456> ' + SUBMIT.replaceAll('\n', '\r\n'), command: submitted },
  {
    name: 'an event with an empty object', text: 'workflows_submit_event my-mac.pr-watch review one\n{}',
    command: { ...submitted, args: { ...submitted.args, fields: {} } },
  },
  { name: 'an event in a code block', text: '```\n' + SUBMIT + '\n```', command: submitted },
  { name: 'an event with its fields in a code block', text: SUBMIT.replace('\n', '\n```json\n') + '\n```', command: submitted },
  { name: 'a command after a mention', text: '<@UAGENT> workflows_list', command: { name: 'workflows_list' } },
  { name: 'a command written as code', text: '`workflows_describe my-mac.pr-watch`', command: { name: 'workflows_describe', workflow, operation: 'describe', args: {} } },
  { name: 'a command under empty lines', text: '\n\n  workflows_list  ', command: { name: 'workflows_list' } },
] satisfies Array<{ name: string; text: string; command: Command }>)('$name is read', ({ text, command }) => {
  expect(commandIn(text)).toEqual(Option.some(command));
});

test.each([
  { name: 'words after a list', text: 'workflows_list please', why: 'nothing after its name' },
  { name: 'no workflow', text: 'workflows_describe', why: 'A workflow ID comes first' },
  { name: 'a workflow without its computer', text: 'workflows_describe pr-watch', why: 'A workflow ID comes first' },
  { name: 'words after a description', text: 'workflows_describe my-mac.pr-watch please', why: 'only a workflow ID' },
  { name: 'a length that is no number', text: 'workflows_list_tasks my-mac.pr-watch all', why: 'only how many tasks' },
  { name: 'two lengths', text: 'workflows_list_tasks my-mac.pr-watch 1 2', why: 'only how many tasks' },
  { name: 'no task', text: 'workflows_get_task my-mac.pr-watch', why: 'one task ID' },
  { name: 'two tasks', text: 'workflows_get_task my-mac.pr-watch 12 13', why: 'one task ID' },
  { name: 'no event', text: 'workflows_submit_event my-mac.pr-watch\n{}', why: 'an event and a request ID' },
  { name: 'no request ID', text: 'workflows_submit_event my-mac.pr-watch review\n{}', why: 'a request ID' },
  { name: 'an extra request ID', text: 'workflows_submit_event my-mac.pr-watch review one two\n{}', why: 'a request ID' },
  { name: 'no fields', text: 'workflows_submit_event my-mac.pr-watch review one', why: 'one JSON object' },
  { name: 'fields that are a list', text: 'workflows_submit_event my-mac.pr-watch review one\n[]', why: 'one JSON object' },
  { name: 'a JSON null', text: 'workflows_submit_event my-mac.pr-watch review one\nnull', why: 'one JSON object' },
  { name: 'two objects', text: 'workflows_submit_event my-mac.pr-watch review one\n{}\n{}', why: 'one JSON object' },
  { name: 'words under the fields', text: SUBMIT + '\nThanks!', why: 'one JSON object' },
])('a command with $name says what is wrong', ({ text, why }) => {
  expect(commandIn(text)).toEqual(Option.some(expect.objectContaining({ malformed: expect.stringContaining(why) })));
});

test.each([
  { name: 'an answer', text: 'I will run workflows_list next.' },
  { name: 'a command under other words', text: 'Listing them now:\nworkflows_list' },
  { name: 'another word', text: 'workflows_delete my-mac.pr-watch' },
  { name: 'an inherited property', text: 'constructor my-mac.pr-watch' },
  { name: 'only code fences', text: '```json\n```' },
  { name: 'only a mention on the first line', text: '<@U123>\nworkflows_list' },
  { name: 'nothing', text: ' \n ' },
])('$name is no command', ({ text }) => {
  expect(commandIn(text)).toEqual(Option.none());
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
  expect(commandIn(text)).toEqual(Option.some(submitted));
  const posted = commandText({ ts: '1.000001', text: SUBMIT.replace('https://github.com/a/b/pull/1', '<https://github.com/a/b/pull/1|github.com/a/b/pull/1>') });
  expect(commandIn(posted)).toEqual(Option.some(submitted));
});

test('the guide gives the syntax of every command', () => {
  for (const usage of [
    '`workflows_list`', '`workflows_describe <workflow ID>`', '`workflows_list_tasks <workflow ID> [how many, from 1 to 100]`',
    '`workflows_get_task <workflow ID> <task ID>`', '`workflows_submit_event <workflow ID> <event> <request ID>`',
  ]) expect(COMMAND_GUIDE).toContain(usage);
});
