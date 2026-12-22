import { afterEach, expect, mock, test } from 'bun:test';
import { Effect, Schema } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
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

test('listing and reading tasks never return the private queue item or cross workflows', async () => {
  const { platform, directory } = fixture(temporary(), [name, 'Other']);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: name, work: { lines: [{ label: 'queue', items: ['private input'] }], waits: [] }, everyItem: false }));
  const tasks = await directory.execute({ ...describe, operation: 'listTasks' }) as { task: string }[];
  expect(tasks).toHaveLength(1);
  expect(JSON.stringify(tasks)).not.toContain('private');
  const get = { ...describe, operation: 'getTask' as const, args: { task: tasks[0]!.task } };
  expect(await directory.execute(get)).toEqual(tasks[0]!);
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
    const response = await workflowReply(fixture(temporary(), [name], [{ ...event, submit: handler }]).directory, submit);
    expect(response?.ok).toBeFalse();
    expect(JSON.stringify(response)).not.toContain('secret');
  }
});
