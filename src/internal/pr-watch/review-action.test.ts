import { Database } from 'bun:sqlite';
import { afterEach, expect, mock, test } from 'bun:test';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCommentWatch } from '../comment-watch/service';
import { commentWatchPlatform } from '../comment-watch/platform';
import { watchEngineDatabase } from '../comment-watch/paths';
import { runner } from '../local-platform';
import type { Origin } from '../workflows';
import { makePrWatch, type Job } from './engine';
import { defineReviews } from './workflow';
import { reviewScans } from './service';
import { prSettings } from './settings';
const destination = { kind: 'slack-channel', channel: 'CDEST', id: 'reviews', project: 'project', harness: 'reviewer' } as const;
const harnesses = { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } };
const rule = { id: 'direct', organization: 'acme', needsMyReview: true, destination: destination.id, brief: { skill: 'pr-brief', harness: 'reviewer' } };
const settings = prSettings({ harnesses, pullRequestWatch: { rules: [
  rule, { ...rule, id: 'other', destination: 'other' },
  { ...rule, id: 'intake', needsMyReview: false, intakeChannels: ['CIN'] },
  { ...rule, id: 'router', brief: { ...rule.brief, harness: 't3' } },
] } }, { tag: 'clanker', sources: [destination, { ...destination, id: 'other', channel: 'COTHER' }] });
const first = 'https://github.com/acme/repo/pull/1';
const second = 'https://github.com/acme/repo/pull/2';
const input = { assignment: 'slack:reviewer', channel: destination.channel, url: 'https://work.slack.com/archives/CDEST/p1000000' };
const dirs: string[] = [];
function folder() {
  const home = mkdtempSync(join(tmpdir(), 'review-action-'));
  dirs.push(home);
  return home;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(home = folder()) {
  const platform = commentWatchPlatform(home);
  const scans = reviewScans(settings);
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  const github = { viewer: async () => 'alice', reviews: mock(async () => [pull]), lookup: async () => pull };
  const open = mock(async () => '3.000004');
  const sent = Promise.withResolvers<void>();
  const reviews = defineReviews(platform, settings, scans, startBrief => makePrWatch({
    home, ...settings.watch, onScan: scans.onScan, startBrief, openThread: open, draft: async () => 'Brief',
    readIntake: async () => ({ texts: [], cursor: '0' }), publish: async () => { sent.resolve(); },
  }, github));
  const runtime = ManagedRuntime.make(reviews.layer.pipe(Layer.provideMerge(runner('test', watchEngineDatabase(home)))));
  reviews.bind((name, payload, wait) => runtime.runPromise(platform.steps.declaredWorkflows().find(d => d.name === name)!.startOn(payload, { wait })));
  const event = reviews.events[0]!;
  const submit = (fields: Record<string, unknown>, origin: Origin = input) => event.submit({ fields, requestId: 'user-request', arrived: Date.now(), origin });
  return { submit, github, event, reviews, platform, open, sent, async stop() {
    reviews.stop();
    await runtime.dispose();
  } };
}

test('a selection requires validated fields, a matching destination and a current review request', async () => {
  const f = fixture();
  const fields = { ruleId: 'direct', urls: [first] };
  try {
    await f.reviews.turn();
    expect(JSON.stringify(f.event.schema)).toContain(first);
    expect(JSON.stringify(f.event.schema)).not.toContain('Change');
    for (const id of ['removed', 'other', 'router', 'intake']) {
      await expect(f.submit({ ...fields, ruleId: id })).rejects.toThrow();
    }
    for (const urls of [[], [first, first], [first, 'and others'], [first, second]]) {
      await expect(f.submit({ ...fields, urls })).rejects.toThrow();
    }
    await expect(f.submit({ ...fields, extra: true })).rejects.toThrow();
    await expect(f.submit(fields, { ...input, assignment: 'slack:previous' })).rejects.toThrow();
    await expect(f.submit(fields, { ...input, channel: 'COTHER' })).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled();
  } finally { await f.stop(); }
});

test('a retry after failed verification yields a real platform task and one publication, with a stable receipt', async () => {
  const f = fixture();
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
  } finally { await f.stop(); }
});

test('a pre-platform receipt is adopted once without reopening the thread or requiring a new review', async () => {
  const home = folder();
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  const legacy = makePrWatch({
    home, ...settings.watch, openThread: async () => '5.000006', draft: async () => 'Brief',
    readIntake: async () => ({ texts: [], cursor: '0' }), publish: async () => {},
  }, { viewer: async () => 'alice', reviews: async () => [pull], lookup: async () => pull });
  await legacy.enqueueReviews(rule.id, [first], input.url);
  await legacy.idle();
  legacy.stop();
  const db = new Database(join(home, '.jive', 'pr-watch', 'watch.db'));
  db.run('ALTER TABLE review_selections DROP COLUMN task');
  db.close();
  const f = fixture(home);
  try {
    const fields = { ruleId: rule.id, urls: [first] };
    const receipt = await f.submit(fields);
    expect(receipt).toMatchObject({ taskId: expect.any(String), reviews: [{ url: first, thread: '5.000006' }] });
    expect(await f.submit(fields)).toEqual(receipt);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.github.reviews).not.toHaveBeenCalled();
  } finally { await f.stop(); }
});

test('a directly authorized request uses the configured destination and cannot supply a link origin', async () => {
  const f = fixture();
  const origin = { direct: true, url: 'https://untrusted.slack.com', channel: '', assignment: '' };
  try {
    const fields = { ruleId: 'direct', urls: [first] };
    await f.submit(fields, origin);
    await f.sent.promise;
    const receipt = await f.submit(fields, origin);
    expect(receipt).toMatchObject({ destination: 'CDEST', reviews: [{ url: first, thread: '3.000004' }] });
    expect(JSON.stringify(receipt)).not.toContain('untrusted');
  } finally { await f.stop(); }
});

test('only the original approval recovers its links when a PR URL now identifies a different pull request', async () => {
  const home = folder();
  const original = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  let current = original;
  const open = mock(async ({ pr }: Job) => pr === original ? '2.000003' : '3.000004');
  const start = () => {
    const watch = makePrWatch({
      home, rules: [settings.watch.rules[0]!], pollSeconds: 60,
      openThread: open, draft: async () => 'Brief', publish: async () => {},
      readIntake: async () => ({ texts: [], cursor: '0' }),
    }, { viewer: async () => 'alice', reviews: async () => [current], lookup: async () => current });
    return { ...watch, action: ({ url }: { url: string }) => watch.enqueueReviews(rule.id, [first], url) };
  };
  let watch = start();
  try {
    await watch.action(input);
    await watch.idle();
    const reply = await watch.action(input);
    expect(reply).toEqual([{ url: first, thread: '2.000003' }]);
    await watch.idle();
    watch.stop();
    current = { ...original, id: 'replacement' };
    watch = start();
    expect(await watch.action(input)).toEqual(reply);
    expect(open).toHaveBeenCalledTimes(1);
    await watch.action({ url: input.url + '1' });
    await watch.idle();
    expect(await watch.action({ url: input.url + '1' })).toEqual([{ url: first, thread: '3.000004' }]);
    await watch.idle();
    expect(open).toHaveBeenCalledTimes(2);
  } finally { watch.stop(); }
});

test('a withdrawal closes every approval waiting for the same missing thread and a fresh approval can open it', async () => {
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  let eligible = true;
  let available = false;
  const open = mock(async () => {
    if (!available) throw new Error('offline');
    return '2.000003';
  });
  const watch = makePrWatch({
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
  } finally { watch.stop(); }
});

test('a named Slack watch can start without router settings while a T3 route still requires them', async () => {
  const home = folder();
  const settingsFile = join(home, 'settings.json');
  for (const harness of ['t3', 'reviewer']) {
    writeFileSync(settingsFile, JSON.stringify({ harnesses, commentWatch: { sources: [{ ...destination, harness }] } }));
    const watch = await startCommentWatch({ home, settingsFile, claudeCommand: undefined, handOverFeedback: async () => '' });
    try {
      if (harness === 't3') expect(watch.notWatching).toContain('Comment Router');
      else expect(watch.notWatching).toBeNull();
    } finally { await watch.stop?.(); }
  }
});
