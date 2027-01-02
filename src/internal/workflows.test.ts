import { afterEach, expect, mock, test } from 'bun:test';
import { Effect, Schema } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writerModels } from './workflow-activity';
import { commentWatchPlatform } from './comment-watch/platform';
import { noEventFields, workflowDirectory, workflowEventFields, workflowReply, type WorkflowEvent, type WorkflowRequest } from './workflows';

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
const temporary = () => {
  const folder = mkdtempSync(join(tmpdir(), 'workflow-directory-'));
  folders.push(folder);
  return folder;
};
const name = 'Publish change 2';
const workflow = 'publish-change-2';
const machineKey = 'A'.repeat(43);
const describe: WorkflowRequest = { type: 'workflowRequest', id: 'call', operation: 'describe', workflow, clientId: 'client', args: {} };
const fields = { title: 'title', records: [1, 2] };
const args = { event: 'submit', fields, requestId: 'one' };
const submit: WorkflowRequest = { ...describe, operation: 'submitEvent', direct: true, args };
const event: WorkflowEvent = {
  workflow: name, event: 'submit', description: 'Submit a change.',
  ...workflowEventFields(Schema.Struct({ title: Schema.String, records: Schema.Array(Schema.Finite) })),
  submit: async ({ requestId, arrived }) => ({ requestId, arrived }),
};
function fixture(folder = temporary(), names = [name], events = [event]) {
  const platform = commentWatchPlatform(folder);
  for (const current of names) platform.steps.defineWorkflow({
    at: import.meta.path, item: null, description: 'A declaration.', steps: () => [], graph: () => [],
  })(current, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
  const host = { platform, events };
  return { platform, host, directory: workflowDirectory(machineKey, [host]) };
}

test('the catalog names each workflow by its slug alone, and excludes collisions and private handlers', async () => {
  const { directory } = fixture();
  expect(directory.catalog).toEqual([{ workflow, name, description: 'A declaration.' }]);
  const data = await directory.execute(describe);
  expect(data).toEqual({ name, description: 'A declaration.', events: [{ event: event.event, description: event.description, schema: await event.schema() }] });
  expect(fixture(temporary(), [name, 'Publish-change 2']).directory.catalog).toEqual([]);
  await expect(directory.execute({ ...describe, workflow: 'another-publish-change-2' })).rejects.toThrow('Unknown');
  // The hub routes by key and sends the slug: a machine-qualified ID is not one of this daemon's workflows.
  expect(await workflowReply(directory, { ...describe, workflow: 'panda.publish-change-2' })).toBeUndefined();
  expect(await workflowReply(directory, { ...describe, workflow: 'my-mac-2/publish' })).toBeUndefined();
});

test('malformed workflow envelopes are ignored before dispatch', async () => {
  const { directory } = fixture();
  const execute = mock(directory.execute);
  const { args: _, ...withoutArgs } = describe;
  const { clientId: _client, ...withoutClient } = describe;
  for (const input of [
    null, [], {}, withoutArgs, withoutClient, { ...describe, type: 'workflowResult' },
    { ...describe, operation: 'other' }, { ...describe, extra: true },
    { ...describe, workflow: 'publish--change' }, { ...describe, workflow: ' publish' },
    { ...describe, workflow: 'a'.repeat(129) }, { ...describe, workflow: 'Publish' },
    ...['', '   ', 'x'.repeat(257), 1].flatMap(value => [{ ...describe, id: value }, { ...describe, clientId: value }]),
    ...[false, 'true', 1, null].map(direct => ({ ...submit, direct })),
    ...[[], null, 'args', new Date()].map(args => ({ ...describe, args })),
  ]) {
    expect(await workflowReply({ ...directory, execute }, input)).toBeUndefined();
  }
  expect(execute).not.toHaveBeenCalled();
  await expect(directory.execute({ ...describe, id: ' ' })).rejects.toThrow('Invalid request arguments.');
});

test('describe accepts only empty arguments and correlates the reply with the trimmed ID', async () => {
  const { directory } = fixture();
  const id = 'x'.repeat(256);
  expect(await workflowReply(directory, { ...describe, id: ' ' + id + ' ', clientId: id })).toEqual({
    type: 'workflowResult', id, ok: true,
    value: { name, description: 'A declaration.', events: [{ event: event.event, description: event.description, schema: await event.schema() }] },
  });
  expect(await workflowReply(directory, { ...describe, workflow: 'a'.repeat(128) })).toMatchObject({
    ok: false, error: 'Unknown or ambiguous workflow on this machine.',
  });
});

test('an event with no fields advertises and enforces a closed empty object', async () => {
  const expected = {
    $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: {}, additionalProperties: false,
  };
  expect(await noEventFields.schema()).toEqual(expected);
  expect(noEventFields.validate({})).toEqual({});
  expect(() => noEventFields.validate({ extra: true })).toThrow('Invalid request arguments.');
});

test('bad operation arguments return a correlated error without submitting or reserving a request ID', async () => {
  const submitted = mock(event.submit);
  const { directory } = fixture(temporary(), [name], [{ ...event, submit: submitted }]);
  for (const input of [
    { ...describe, args: { extra: true } },
    ...[{}, { task: '1', extra: true }, { task: 1 }, { task: ' ' }, { task: 'x'.repeat(257) }]
      .map(args => ({ ...describe, operation: 'getTask', args })),
    { ...describe, operation: 'listTasks', args: { limit: 1, task: '1' } },
    ...[0, -1, 101, 1.5, '1', null, NaN, Infinity].map(limit => ({ ...describe, operation: 'listTasks', args: { limit } })),
    ...[{}, { event: 'submit', fields }, { requestId: 'one', fields }, { event: 'submit', requestId: 'one' },
      { ...args, extra: true }, { ...args, fields: [] }, { ...args, fields: null }, { ...args, fields: 'fields' },
      { ...args, fields: { ...fields, extra: true } }, { ...args, fields: { ...fields, records: ['private'] } },
      ...['', '  ', 'x'.repeat(257), 1].flatMap(value => [{ ...args, event: value }, { ...args, requestId: value }]),
    ].map(args => ({ ...submit, args })),
  ]) {
    expect(await workflowReply(directory, input)).toEqual({
      type: 'workflowResult', id: describe.id, ok: false, error: 'Invalid request arguments.',
    });
  }
  const { direct: _, ...readOnly } = submit;
  expect(await workflowReply(directory, { ...readOnly, args: {} })).toMatchObject({
    ok: false, error: 'This client can only read workflows.',
  });
  expect(submitted).not.toHaveBeenCalled();
  expect(await workflowReply(directory, submit)).toMatchObject({ ok: true });
  expect(submitted).toHaveBeenCalledTimes(1);
});

test('submitEvent normalizes identifiers before binding and passes the original field values', async () => {
  const eventName = 'e'.repeat(256);
  const requestId = 'r'.repeat(256);
  const submitted = mock(event.submit);
  const { directory } = fixture(temporary(), [name], [{ ...event, event: eventName, submit: submitted }]);
  const values = { title: '  title  ', records: [2, 1] };
  const request = { ...submit, args: { event: eventName, requestId, fields: values } };
  const first = await workflowReply(directory, request);
  expect(first).toMatchObject({ type: 'workflowResult', id: submit.id, ok: true });
  expect(await workflowReply(directory, {
    ...request, clientId: ' client ', args: {
      event: ' ' + eventName, requestId: requestId + ' ', fields: { ...values, ['__proto__']: 'ignored' },
    },
  })).toEqual(first);
  expect(submitted).toHaveBeenCalledTimes(2);
  expect(submitted.mock.calls.map(([input]) => input.fields)).toEqual([values, values]);
});


test('the announcement draws every non-system declaration without granting access to graph-only workflows', async () => {
  const { host } = fixture(temporary(), [name, 'Publish-change 2']);
  const { platform } = fixture(temporary(), []);
  const { defineStep, defineWorkflow, defineWorkflowStep } = platform.steps;
  const at = import.meta.path;
  const options = { payload: { run: Schema.String }, idempotencyKey: ({ run }: { run: string }) => run, success: Schema.Void, error: Schema.String };
  const write = defineStep({ name: 'Écrire', at, description: 'Draft a change.', runs: 'agentic', success: Schema.String,
    model: 'private model', writes: ['private file'] });
  defineWorkflow({ at, item: null, description: 'Draft.', steps: () => [write] })('Draft change', options);
  const { runsOnItsOwnTrigger: _, ...waiting } = defineWorkflowStep('Draft change');
  const draft = { ...waiting, name: 'Write' };
  const check = defineStep({ name: 'Review', at, description: 'Check it.', runs: 'classification', success: Schema.Void });
  const edges = [
    { from: 'run starts', to: draft.name, when: 'ready' },
    { from: draft.name, to: check.name, when: 'written' },
    { from: check.name, to: draft.name, when: 'needs work' },
    { from: check.name, to: 'run ends', when: 'approved' },
    { from: 'a step fails', to: 'run ends', when: 'retry' },
  ];
  defineWorkflow({ at, item: null, description: 'Prepare.', steps: () => [draft, check],
    graph: () => edges.map(edge => ({ ...edge, private: 'local metadata' })) })('Prepare', options);
  const directory = workflowDirectory(machineKey, [host, { platform, events: [] }]);
  const harness = fixture(temporary(), ['Answer harness command']);
  const announcement = JSON.parse(directory.catalogMessage(harness.platform.steps.declaredWorkflows));
  expect(announcement).toEqual({
    type: 'workflowCatalog', workflowActivity: true,
    workflows: [
      { workflow: 'draft-change', name: 'Draft change', description: 'Draft.' },
      { workflow: 'prepare', name: 'Prepare', description: 'Prepare.' },
    ],
    graphs: [
      { name, description: 'A declaration.', steps: [], edges: [] },
      { name: 'Publish-change 2', description: 'A declaration.', steps: [], edges: [] },
      { name: 'Draft change', description: 'Draft.', steps: [{ name: 'Écrire', description: 'Draft a change.', kind: 'agentic', workflow: null }],
        edges: [{ from: 'run starts', to: 'Écrire', when: '' }, { from: 'Écrire', to: 'run ends', when: '' }] },
      { name: 'Prepare', description: 'Prepare.', steps: [
        { name: 'Write', description: 'Draft.', kind: 'agentic', workflow: 'Draft change' },
        { name: 'Review', description: 'Check it.', kind: 'code', workflow: null },
      ], edges },
      { name: 'Answer harness command', description: 'A declaration.', steps: [], edges: [] },
    ],
  });
  await expect(directory.execute({ ...describe, workflow: 'answer-harness-command' })).rejects.toThrow('Unknown');
  const request = { type: 'workflowActivityRequest', id: 'call', workflow: 'Prepare' };
  const snapshot = JSON.parse((await directory.activityMessage(request))!);
  expect(snapshot.workflow.inputs).toMatchObject([
    { name: 'event', resource: 'workflow.run', eventTypes: ['started'] },
    { name: 'event', resource: 'workflow.step', eventTypes: ['failed'] },
  ]);
  expect(snapshot.workflow.steps).toMatchObject([
    { kind: 'subworkflow', workflow: 'Draft change' }, { kind: 'decision', models: [] },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain('private');
  const graphOnly = { ...request, workflow: 'Answer harness command' };
  expect(JSON.parse((await directory.activityMessage(graphOnly, harness.platform))!).workflow.id).toBe(graphOnly.workflow);
  expect(JSON.parse((await directory.activityMessage(graphOnly))!)).toEqual({ type: 'workflowActivityUnavailable', id: 'call' });
  expect(await directory.activityMessage({ ...request, id: '' })).toBeUndefined();
  expect(await directory.activityMessage({ ...request, workflow: 'a'.repeat(257) })).toBeUndefined();
});

test('model preferences keep their order without copying private paths or unknown labels', () => {
  expect(writerModels([
    { provider: 'codex', account: '/secret/path', model: 'gpt-6.2-sol' },
    { provider: 'claude', account: '.claude-alex', model: 'private identifier' },
    { provider: 'claude', account: '/secret/path', model: 'claude-opus-5-5' },
    { provider: 'codex', account: '.codex', model: 'gpt-6.2-someone@example.org' },
  ])).toEqual([{ icon: 'openai', name: 'gpt-6.2-sol' }, { icon: 'anthropic', name: 'claude-opus-5-5' }]);
});

test('a failing graph or a message over 64 KiB in UTF-8 leaves the original catalog available', () => {
  const { platform } = fixture();
  let failing = true;
  platform.steps.defineWorkflow({
    at: import.meta.path, item: null, description: 'A second declaration.', steps: () => [],
    graph: () => {
      if (failing) throw new Error('private diagnostic');
      return [{ from: 'run starts', to: 'run ends', when: 'é'.repeat(32_768) }];
    },
  })('Other', { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
  const directory = workflowDirectory(machineKey, [{ platform, events: [] }]);
  const original = { type: 'workflowCatalog', workflows: directory.catalog };
  expect(JSON.parse(directory.catalogMessage())).toEqual(original);
  failing = false;
  expect(JSON.parse(directory.catalogMessage())).toEqual(original);
});

test('listTasks applies its default and bounds, and getTask trims its ID without crossing workflows', async () => {
  const { platform, directory } = fixture(temporary(), [name, 'Other']);
  const items = Array.from({ length: 101 }, (_, index) => 'private input ' + index);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: name, work: { lines: [{ label: 'queue', items }], waits: [] }, everyItem: false }));
  const list: WorkflowRequest = { ...describe, operation: 'listTasks' };
  const tasks = await directory.execute({ ...list, args: { limit: 100 } });
  expect(tasks).toHaveLength(100);
  expect(JSON.stringify(tasks)).not.toContain('private');
  const page = await workflowReply(directory, list);
  expect(page?.ok && page.value).toHaveLength(25);
  expect(await directory.execute({ ...list, args: { limit: undefined } })).toHaveLength(25);
  expect(await directory.execute({ ...list, args: { limit: 1 } })).toHaveLength(1);
  const [first] = Schema.decodeUnknownSync(Schema.NonEmptyArray(Schema.Struct({ task: Schema.String })))(tasks);
  const get: WorkflowRequest = { ...describe, operation: 'getTask', args: { task: ' ' + first.task + ' ' } };
  expect(await workflowReply(directory, get)).toMatchObject({ ok: true, value: { task: first.task } });
  expect(await directory.execute({ ...list, args: { limit: 1 } })).toEqual([await directory.execute(get)]);
  await expect(directory.execute({ ...get, workflow: 'other' })).rejects.toThrow('No such task');
  await expect(directory.execute({ ...get, args: { task: 'x'.repeat(256) } })).rejects.toThrow('No such task');
});

test('a validated request recovers after a restart, and its request ID takes no other event', async () => {
  const folder = temporary();
  const { directory } = fixture(folder);
  for (const changes of [{ event: 'internal' }, { fields: {} }, { approval: 'approval' }]) {
    await expect(directory.execute({ ...submit, args: { ...args, ...changes } })).rejects.toThrow();
  }
  const receipt = Schema.decodeUnknownSync(Schema.Struct({ requestId: Schema.String, arrived: Schema.Number }));
  const result = receipt(await directory.execute(submit));
  const resumed = fixture(folder).directory;
  expect(await resumed.execute({ ...submit, args: { ...args, fields: { records: [1, 2], title: 'title' } } })).toEqual(result);
  await expect(resumed.execute({ ...submit, args: { ...args, fields: { ...fields, records: [2, 1] } } })).rejects.toThrow('already bound');
  // Another request ID, or another client's, is another request.
  for (const other of [{ ...submit, args: { ...args, requestId: 'two' } }, { ...submit, clientId: 'other' }]) {
    expect(receipt(await resumed.execute(other)).requestId).not.toBe(result.requestId);
  }
});

test('only a client the hub marks as submitting starts anything, and diagnostics and oversized results never leak', async () => {
  const submitted = mock(event.submit);
  const { directory } = fixture(temporary(), [name], [{ ...event, submit: submitted }]);
  const { direct: _, ...reading } = submit;
  await expect(directory.execute(reading)).rejects.toThrow('can only read');
  await expect(directory.execute({ ...reading, args: { ...args, direct: true } })).rejects.toThrow('can only read');
  expect(submitted).not.toHaveBeenCalled();
  for (const handler of [async () => { throw new Error('secret'); }, async () => 'secret'.repeat(12000)]) {
    const response = await workflowReply(fixture(temporary(), [name], [{ ...event, submit: handler }]).directory, submit);
    expect(response?.ok).toBeFalse();
    expect(JSON.stringify(response)).not.toContain('secret');
  }
});
