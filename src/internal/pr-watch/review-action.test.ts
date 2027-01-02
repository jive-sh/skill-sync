import { Database } from 'bun:sqlite';
import { afterEach, expect, mock, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workflowDirectory } from '../workflows';
import { makePrWatch, type Job } from './engine';
import { hostReviews } from './host';
import { prWatchDatabase, prWatchFolder } from './paths';
import { defineReviews } from './workflow';
import { reviewScans } from './service';
import { prSettings } from './settings';
const destination = { kind: 'slack-channel', channel: 'CDEST', id: 'reviews' } as const;
const harnesses = { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' }, t3: { kind: 't3', project: 'project' } } as const;
const rule = { id: 'direct', organization: 'acme', needsMyReview: true, destination: destination.id, brief: { skill: 'pr-brief', harness: 'reviewer' } };
const settings = prSettings({ pullRequestWatch: { rules: [
  rule, { ...rule, id: 'other', destination: 'other' },
  { ...rule, id: 'intake', needsMyReview: false, intakeChannels: ['CIN'] },
  { ...rule, id: 'router', brief: { ...rule.brief, harness: 't3' } },
] } }, { channels: [destination, { ...destination, id: 'other', channel: 'COTHER' }], harnesses });
const first = 'https://github.com/acme/repo/pull/1';
const second = 'https://github.com/acme/repo/pull/2';
const input = { url: 'https://work.slack.com/archives/CDEST/p1000000' };
const dirs: string[] = [];
function folder() {
  const home = mkdtempSync(join(tmpdir(), 'review-action-'));
  dirs.push(home);
  return home;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function fixture(home = folder()) {
  const scans = reviewScans(settings, async () => 'https://work.slack.com');
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  const github = { viewer: async () => 'alice', reviews: mock(async () => [pull]), lookup: async () => pull };
  const open = mock(async () => '3.000004');
  const sent = Promise.withResolvers<void>();
  const { platform, reviews, stop } = await hostReviews(home, (own) => defineReviews(own, settings, scans, startBrief => makePrWatch({
    home, ...settings.watch, onScan: scans.onScan, startBrief, openThread: open, draft: async () => 'Brief',
    readIntake: async () => ({ texts: [], cursor: '0' }), publish: async () => { sent.resolve(); },
  }, github)));
  const event = reviews.events[0]!;
  const submit = (fields: Record<string, unknown>) => event.submit({ fields, requestId: 'user-request', arrived: Date.now() });
  return { submit, github, event, reviews, platform, open, sent, stop };
}

test('a selection requires validated fields, a rule that watches review requests and a current one', async () => {
  const f = await fixture();
  const fields = { ruleId: 'direct', urls: [first] };
  try {
    await f.reviews.turn();
    const schema = await f.event.schema();
    expect(schema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false,
      required: ['ruleId', 'urls'], properties: {
        ruleId: { type: 'string', pattern: '^[\\w-]+$' },
        urls: {
          type: 'array', minItems: 1, maxItems: 20,
          items: { type: 'string', maxLength: 512, pattern: /^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*$/u.source },
        },
      },
    });
    expect(JSON.stringify(schema)).toContain(first);
    expect(JSON.stringify(schema)).not.toContain('Change');
    const urls = Array.from({ length: 20 }, (_, n) => first + n);
    expect(() => f.event.validate?.({ ...fields, urls })).not.toThrow();
    expect(() => f.event.validate?.({ ...fields, urls: [...urls, second] })).toThrow('Invalid request arguments.');
    expect(() => f.event.validate?.({ ...fields, ruleId: 'diréct' })).toThrow('Invalid request arguments.');
    expect(() => f.event.validate?.({ ...fields, urls: ['https://github.com/acme/répo/pull/1'] })).toThrow('Invalid request arguments.');
    const longest = first.padEnd(512, '1');
    expect(() => f.event.validate?.({ ...fields, urls: [longest] })).not.toThrow();
    expect(() => f.event.validate?.({ ...fields, urls: [longest + '1'] })).toThrow('Invalid request arguments.');
    for (const id of ['removed', 'intake']) {
      await expect(f.submit({ ...fields, ruleId: id })).rejects.toThrow();
    }
    for (const urls of [[], [first, first], [first, 'and others'], [first, second]]) {
      await expect(f.submit({ ...fields, urls })).rejects.toThrow();
    }
    await expect(f.submit({ ...fields, extra: true })).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled();
  } finally { await f.stop(); }
});

test('a retry after failed verification yields a real platform task and one publication, with a stable receipt', async () => {
  const f = await fixture();
  const fields = { ruleId: 'direct', urls: [first] };
  try {
    await f.reviews.turn();
    f.github.reviews.mockRejectedValueOnce(Error('private diagnostic'));
    await expect(f.submit(fields)).rejects.toThrow('Could not queue');
    const response = await f.submit(fields);
    await f.sent.promise;
    const reply = await f.submit(fields);
    expect(response).toMatchObject({ destination: 'CDEST' });
    expect(reply).toMatchObject({ reviews: [{ url: first, link: 'https://work.slack.com/archives/CDEST/p3000004' }] });
    expect(reply).toMatchObject({ taskId: (response as { taskId: string }).taskId });
    const tasks = await Effect.runPromise(f.platform.tasks.taskSummaries({ workflow: 'PR Watch' }));
    expect(tasks.some(t => String(t.id) === (response as { taskId: string }).taskId)).toBe(true);
    expect(f.open).toHaveBeenCalledTimes(1);
    const directory = workflowDirectory('test', [{ platform: f.platform, events: f.reviews.events }]);
    for (const workflow of ['PR Watch', 'Publish PR brief']) {
      const frame = (await directory.activityMessage({ type: 'workflowActivityRequest', id: 'read', workflow }))!;
      expect(frame).not.toContain('CDEST');
      expect(frame).not.toContain(first);
      expect(frame).not.toContain('private diagnostic');
      const snapshot = JSON.parse(frame);
      expect(snapshot.workflow.id).toBe(workflow);
      if (workflow === 'PR Watch') {
        expect(snapshot.workflow.inputs).toContainEqual(expect.objectContaining({ name: 'event', eventTypes: ['requestReviews'] }));
        expect(snapshot.workflow.steps[0].effects).toEqual([{ op: 'enqueue', target: 'Publish PR brief' }]);
        expect(snapshot.runtime.steps['Queue selected reviews'].windows[1].completed).toBeGreaterThanOrEqual(1);
      } else {
        expect(snapshot.workflow.steps[0]).toMatchObject({ kind: 'agent', effects: [{ op: 'action' }, { op: 'action' }] });
        expect(snapshot.workflow.steps[0].models).toBeUndefined();
      }
    }
  } finally { await f.stop(); }
});

test('a pre-platform receipt is adopted once without reopening the thread or requiring a new review', async () => {
  const home = folder();
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  const legacy = await makePrWatch({
    home, ...settings.watch, openThread: async () => '5.000006', draft: async () => 'Brief',
    readIntake: async () => ({ texts: [], cursor: '0' }), publish: async () => {},
  }, { viewer: async () => 'alice', reviews: async () => [pull], lookup: async () => pull });
  await legacy.enqueueReviews(rule.id, [first], 'urn:skill-sync:user-request');
  await legacy.idle();
  await legacy.stop();
  const db = new Database(prWatchDatabase(prWatchFolder(home)));
  db.run('ALTER TABLE review_selections DROP COLUMN task');
  db.run('DROP TABLE review_jobs_migrations');
  db.close();
  const f = await fixture(home);
  try {
    const fields = { ruleId: rule.id, urls: [first] };
    const receipt = await f.submit(fields);
    expect(receipt).toMatchObject({ taskId: expect.any(String), reviews: [{ url: first, thread: '5.000006' }] });
    expect(await f.submit(fields)).toEqual(receipt);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.github.reviews).not.toHaveBeenCalled();
  } finally { await f.stop(); }
});

test('a task saved while comment watch kept the records is replaced once, and its thread is not opened again', async () => {
  const home = folder();
  const fields = { ruleId: 'direct', urls: [first] };
  const before = await fixture(home);
  await before.submit(fields);
  await before.sent.promise;
  await before.stop();
  const db = new Database(prWatchDatabase(prWatchFolder(home)));
  db.run("UPDATE review_selections SET task='old-records-1'");
  db.run('DROP TABLE review_jobs_migrations');
  db.close();

  const f = await fixture(home);
  let task: unknown;
  try {
    const receipt = await f.submit(fields);
    expect(receipt).toMatchObject({ taskId: expect.any(String), reviews: [{ url: first, thread: '3.000004' }] });
    task = (receipt as { taskId: string }).taskId;
    expect(task).not.toBe('old-records-1');
    expect(f.open).not.toHaveBeenCalled();
  } finally { await f.stop(); }

  const again = await fixture(home);
  try {
    expect(await again.submit(fields)).toMatchObject({ taskId: task });
  } finally { await again.stop(); }
});

test('a task saved by the last version that kept no record of its migrations is still the one named', async () => {
  const home = folder();
  const fields = { ruleId: 'direct', urls: [first] };
  const before = await fixture(home);
  const { taskId } = await before.submit(fields) as { taskId: string };
  await before.sent.promise;
  await before.stop();
  const db = new Database(prWatchDatabase(prWatchFolder(home)));
  db.run('DROP TABLE review_jobs_migrations');
  db.run('PRAGMA user_version = 1');
  db.close();

  const f = await fixture(home);
  try {
    expect(await f.submit(fields)).toMatchObject({ taskId, reviews: [{ url: first, thread: '3.000004' }] });
  } finally { await f.stop(); }
});

test('only the original approval recovers its links when a PR URL now identifies a different pull request', async () => {
  const home = folder();
  const original = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  let current = original;
  const open = mock(async ({ pr }: Job) => pr === original ? '2.000003' : '3.000004');
  const start = async () => {
    const watch = await makePrWatch({
      home, rules: [settings.watch.rules[0]!], pollSeconds: 60,
      openThread: open, draft: async () => 'Brief', publish: async () => {},
      readIntake: async () => ({ texts: [], cursor: '0' }),
    }, { viewer: async () => 'alice', reviews: async () => [current], lookup: async () => current });
    return { ...watch, action: ({ url }: { url: string }) => watch.enqueueReviews(rule.id, [first], url) };
  };
  let watch = await start();
  try {
    await watch.action(input);
    await watch.idle();
    const reply = await watch.action(input);
    expect(reply).toEqual([{ url: first, thread: '2.000003' }]);
    await watch.idle();
    await watch.stop();
    current = { ...original, id: 'replacement' };
    watch = await start();
    expect(await watch.action(input)).toEqual(reply);
    expect(open).toHaveBeenCalledTimes(1);
    await watch.action({ url: input.url + '1' });
    await watch.idle();
    expect(await watch.action({ url: input.url + '1' })).toEqual([{ url: first, thread: '3.000004' }]);
    await watch.idle();
    expect(open).toHaveBeenCalledTimes(2);
  } finally { await watch.stop(); }
});

test('a withdrawal closes every approval waiting for the same missing thread and a fresh approval can open it', async () => {
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  let eligible = true;
  let available = false;
  const open = mock(async () => {
    if (!available) throw new Error('offline');
    return '2.000003';
  });
  const watch = await makePrWatch({
    home: folder(), rules: [settings.watch.rules[0]!], pollSeconds: 60,
    openThread: open, draft: async () => 'Brief', publish: async () => {},
    readIntake: async () => ({ texts: [], cursor: '0' }),
  }, { viewer: async () => 'alice', reviews: async () => eligible ? [pull] : [], lookup: async () => pull });
  const select = ({ url }: { url: string }) => watch.enqueueReviews(rule.id, [first], url);
  const other = { ...input, url: input.url + '1' };
  try {
    for (const plan of [input, other]) {
      expect(await select(plan)).toEqual([{ url: first, thread: null }]);
      await watch.idle();
    }
    eligible = false;
    const reply = await select(input);
    expect(reply).toEqual([{ url: first, thread: null, unavailable: 'revoked' }]);
    available = eligible = true;
    await watch.poll();
    await watch.idle();
    expect(await select(other)).toEqual(reply);
    expect(open).toHaveBeenCalledTimes(2);
    await select({ url: input.url + '2' });
    await watch.idle();
    expect(await select({ url: input.url + '2' })).toEqual([{ url: first, thread: '2.000003' }]);
    await watch.idle();
    expect(await select(other)).toEqual(reply);
  } finally { await watch.stop(); }
});
