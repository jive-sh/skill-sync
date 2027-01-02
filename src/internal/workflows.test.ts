import { afterEach, expect, mock, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { writerModels } from './workflow-activity';
import { commentWatchPlatform } from './comment-watch/platform';
import { workflowDirectory, workflowReply, type WorkflowEvent, type WorkflowRequest } from './workflows';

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
const input = z.strictObject({ title: z.string(), records: z.array(z.number()) });
const event: WorkflowEvent = {
  workflow: name, event: 'submit', description: 'Submit a change.', schema: async () => z.toJSONSchema(input),
  validate: fields => input.parse(fields),
  submit: async ({ requestId, arrived }) => ({ requestId, arrived }),
};
const NONE = Option.getOrNull(Option.none());

function fixture(folder = temporary(), names = [name], events = [event]) {
  const platform = commentWatchPlatform(folder);
  for (const current of names) platform.steps.defineWorkflow({
    at: import.meta.path, item: NONE, description: 'A declaration.', steps: () => [], graph: () => [],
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
  expect(Option.isNone(Option.fromUndefinedOr(await workflowReply(directory, { ...describe, workflow: 'panda.publish-change-2' })))).toBe(true);
  expect(Option.isNone(Option.fromUndefinedOr(await workflowReply(directory, { ...describe, workflow: 'my-mac-2/publish' })))).toBe(true);
});

test('the announcement draws every non-system declaration without granting access to graph-only workflows', async () => {
  const { host } = fixture(temporary(), [name, 'Publish-change 2']);
  const { platform } = fixture(temporary(), []);
  const { defineStep, defineWorkflow, defineWorkflowStep } = platform.steps;
  const at = import.meta.path;
  const options = { payload: { run: Schema.String }, idempotencyKey: ({ run }: { run: string }) => run, success: Schema.Void, error: Schema.String };
  const write = defineStep({ name: 'Écrire', at, description: 'Draft a change.', runs: 'agentic', success: Schema.String,
    model: 'private model', writes: ['private file'] });
  defineWorkflow({ at, item: NONE, description: 'Draft.', steps: () => [write] })('Draft change', options);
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
  defineWorkflow({ at, item: NONE, description: 'Prepare.', steps: () => [draft, check],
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
      { name: 'Draft change', description: 'Draft.', steps: [{ name: 'Écrire', description: 'Draft a change.', kind: 'agentic', workflow: NONE }],
        edges: [{ from: 'run starts', to: 'Écrire', when: '' }, { from: 'Écrire', to: 'run ends', when: '' }] },
      { name: 'Prepare', description: 'Prepare.', steps: [
        { name: 'Write', description: 'Draft.', kind: 'agentic', workflow: 'Draft change' },
        { name: 'Review', description: 'Check it.', kind: 'code', workflow: NONE },
      ], edges },
      { name: 'Answer harness command', description: 'A declaration.', steps: [], edges: [] },
    ],
  });
  await expect(directory.execute({ ...describe, workflow: 'answer-harness-command' })).rejects.toThrow('Unknown');
  const request = { type: 'workflowActivityRequest', id: 'call', workflow: 'Prepare' };
  const snapshot = JSON.parse(Option.getOrThrow(Option.fromUndefinedOr(await directory.activityMessage(request))));
  expect(snapshot.workflow.inputs).toMatchObject([
    { name: 'event', resource: 'workflow.run', eventTypes: ['started'] },
    { name: 'event', resource: 'workflow.step', eventTypes: ['failed'] },
  ]);
  expect(snapshot.workflow.steps).toMatchObject([
    { kind: 'subworkflow', workflow: 'Draft change' }, { kind: 'decision', models: [] },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain('private');
  const graphOnly = { ...request, workflow: 'Answer harness command' };
  expect(JSON.parse(Option.getOrThrow(Option.fromUndefinedOr(await directory.activityMessage(graphOnly, harness.platform)))).workflow.id).toBe(graphOnly.workflow);
  expect(JSON.parse(Option.getOrThrow(Option.fromUndefinedOr(await directory.activityMessage(graphOnly))))).toEqual({ type: 'workflowActivityUnavailable', id: 'call' });
  expect(Option.isNone(Option.fromUndefinedOr(await directory.activityMessage({ ...request, id: '' })))).toBe(true);
  expect(Option.isNone(Option.fromUndefinedOr(await directory.activityMessage({ ...request, workflow: 'a'.repeat(257) })))).toBe(true);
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
    at: import.meta.path, item: NONE, description: 'A second declaration.', steps: () => [],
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

test('listing and reading tasks never return the private queue item or cross workflows', async () => {
  const { platform, directory } = fixture(temporary(), [name, 'Other']);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: name, work: { lines: [{ label: 'queue', items: ['private input'] }], waits: [] }, everyItem: false }));
  const tasks = await directory.execute({ ...describe, operation: 'listTasks' }) as { task: string }[];
  expect(tasks).toHaveLength(1);
  expect(JSON.stringify(tasks)).not.toContain('private');
  const firstTask = Option.getOrThrow(EffectArray.head(tasks));
  const get = { ...describe, operation: 'getTask' as const, args: { task: firstTask.task } };
  expect(await directory.execute(get)).toEqual(firstTask);
  await expect(directory.execute({ ...get, workflow: 'other' })).rejects.toThrow('No such task');
});

test('a validated request recovers after a restart, and its request ID takes no other event', async () => {
  const folder = temporary();
  const { directory } = fixture(folder);
  for (const changes of [{ event: 'internal' }, { fields: {} }, { approval: 'approval' }]) {
    await expect(directory.execute({ ...submit, args: { ...args, ...changes } })).rejects.toThrow();
  }
  const result = await directory.execute(submit);
  const resumed = fixture(folder).directory;
  expect(await resumed.execute({ ...submit, args: { ...args, fields: { records: [1, 2], title: 'title' } } })).toEqual(result);
  await expect(resumed.execute({ ...submit, args: { ...args, fields: { ...fields, records: [2, 1] } } })).rejects.toThrow('already bound');
  // Another request ID, or another client's, is another request.
  for (const other of [{ ...submit, args: { ...args, requestId: 'two' } }, { ...submit, clientId: 'other' }]) {
    expect((await resumed.execute(other) as { requestId: string }).requestId).not.toBe((result as { requestId: string }).requestId);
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
    const response = Option.getOrThrow(Option.fromUndefinedOr(await workflowReply(fixture(temporary(), [name], [{ ...event, submit: handler }]).directory, submit)));
    expect(response.ok).toBeFalse();
    expect(JSON.stringify(response)).not.toContain('secret');
  }
});
