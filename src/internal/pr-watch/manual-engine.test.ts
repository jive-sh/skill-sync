import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePrWatch, type Callbacks, type ReviewScan } from './engine';
import type { GitHub, Pull } from './github';
import type { Rule } from './settings';

const rule: Rule = {
  id: 'team', organization: 'org', needsMyReview: false, needsTeamReview: true, intakeChannels: ['C1'],
  onFirstRun: 'recordExisting', destination: 'reviews', brief: { skill: 'pr-brief', harness: 't3' }, draftReview: false,
};
function pull(number: number): Pull {
  return { id: 'P' + number, number, url: 'https://github.com/org/repo/pull/' + number, repository: 'org/repo', head: 'abc', title: 'PR' };
}
const NONE = Option.getOrNull(Option.none());
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-manual-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const scans: ReviewScan[] = [];
  const gh: GitHub = {
    viewer: async () => 'alice', reviews: async () => [pull(1), pull(2)], lookup: async ref => pull(ref.number),
  };
  const io: Callbacks = {
    async readIntake({ after }) { return { texts: after ? [] : [pull(3).url], cursor: '1.0' }; },
    async openThread({ pr }) { calls.push('open ' + pr.number); return 'thread-' + pr.number; },
    async draft({ thread }) { calls.push('draft ' + thread); return 'brief'; },
    async publish({ thread }) { calls.push('publish ' + thread); },
  };
  const start = async (configured = rule) => {
    const watcher = await makePrWatch({
      home, ...io, rules: [configured], pollSeconds: 60, destinationKey: () => 'slack/C2',
      onScan: (_, scan) => { if (scan) scans.push(scan); },
    }, gh);
    cleanup.push(watcher.stop);
    return watcher;
  };
  return { start, calls, scans, gh, io, home };
}

test('only selected baselines reopen, and published threads survive retries and rule aliases', async () => {
  const { start, scans, calls } = fixture();
  const watch = await start();
  await watch.poll();
  const url = pull(2).url;
  expect(await watch.enqueueReviews(rule.id, [url])).toEqual([{ url, thread: NONE }]);
  await watch.idle();
  expect((await Option.getOrThrow(EffectArray.head(scans)).sample()).map(row => row.receipt)).toEqual([
    { thread: NONE, done: true }, { thread: 'thread-2', done: true }, { thread: NONE, done: true },
  ]);
  await watch.stop();
  const next = await start({ ...rule, id: 'other', destination: 'alias' });
  await next.poll();
  expect(await next.enqueueReviews('other', [url])).toEqual([{ url, thread: 'thread-2' }]);
  await next.idle();
  expect(calls).toEqual(['open 2', 'draft thread-2', 'publish thread-2']);
});

test('every URL must match the configured rule’s current canonical review search, including known threads', async () => {
  const { start, calls, gh, scans } = fixture();
  const watch = await start();
  await watch.poll();
  const url = pull(1).url;
  await watch.enqueueReviews(rule.id, [pull(2).url]);
  await watch.idle();
  calls.length = 0;
  gh.reviews = async (configured, login) => {
    expect(configured).toBe(rule);
    expect(login).toBe('alice');
    return [pull(1)];
  };
  await expect(watch.enqueueReviews('other', [url])).rejects.toThrow();
  await expect(watch.enqueueReviews(rule.id, [])).rejects.toThrow();
  for (const bad of [pull(2).url, pull(3).url, url + '/files', url + '?q', '<' + url + '>', url.replace('org', 'ORG')]) {
    await expect(watch.enqueueReviews(rule.id, [url, bad])).rejects.toThrow('current review requests');
  }
  gh.viewer = async () => 'bob';
  await expect(watch.enqueueReviews(rule.id, [url])).rejects.toThrow('account changed');
  expect(Option.getOrThrow(EffectArray.head(await Option.getOrThrow(EffectArray.head(scans)).sample())).receipt).toEqual({ thread: NONE, done: true });
  expect(calls).toEqual([]);
  await watch.stop();
  const intake = await start({ ...rule, needsTeamReview: false });
  await expect(intake.enqueueReviews(rule.id, [url])).rejects.toThrow('rule');
});

test('a database failure rolls back the entire selection before any delivery starts', async () => {
  const { start, home, calls, scans } = fixture();
  const watch = await start();
  await watch.poll();
  const db = new Database(join(home, '.jive', 'pr-watch', 'watch.db'));
  try {
    db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE OF done ON jobs
      WHEN EXISTS (SELECT 1 FROM jobs WHERE done=0) BEGIN SELECT RAISE(ABORT, 'batch failure'); END`);
    await expect(watch.enqueueReviews(rule.id, [pull(1).url, pull(2).url])).rejects.toThrow('batch failure');
    expect((await Option.getOrThrow(EffectArray.head(scans)).sample()).every(row => Option.exists(Option.fromNullishOr(row.receipt), r => r.done))).toBe(true);
    expect(calls).toEqual([]);
  } finally { db.close(); }
});

test('manual requests and polls share active jobs and return an existing thread during drafting', async () => {
  const { start, calls, io } = fixture();
  const release = Promise.withResolvers<string>();
  const drafting = Promise.withResolvers<void>();
  io.draft = async () => { drafting.resolve(); return release.promise; };
  const watch = await start();
  const url = pull(1).url;
  await Promise.all([watch.enqueueReviews(rule.id, [url, url]), watch.enqueueReviews(rule.id, [url]), watch.poll()]);
  await drafting.promise;
  expect(await watch.enqueueReviews(rule.id, [url])).toEqual([{ url, thread: 'thread-1' }]);
  await watch.poll();
  release.resolve('brief');
  await watch.idle();
  expect(calls).toEqual(['open 1', 'publish thread-1']);
});

test('the delivery cap also applies to manual batches and overflow survives restart', async () => {
  const { start, calls, gh } = fixture();
  const requests = [1, 2, 4, 5, 6, 7].map(pull);
  gh.reviews = async () => requests;
  const watch = await start();
  await watch.poll();
  await watch.enqueueReviews(rule.id, requests.map(p => p.url));
  await watch.idle();
  expect(calls.filter(c => c.startsWith('open'))).toHaveLength(4);
  await watch.stop();
  const next = await start();
  await next.poll();
  await next.idle();
  expect(calls.filter(c => c.startsWith('open'))).toEqual(requests.map(p => 'open ' + p.number));
});

test('a reload while verifying a selection leaves the baseline untouched', async () => {
  const { start, calls, gh } = fixture();
  const watch = await start();
  await watch.poll();
  const searching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Pull[]>();
  const reviews = gh.reviews;
  gh.reviews = async () => { searching.resolve(); return release.promise; };
  const pending = watch.enqueueReviews(rule.id, [pull(1).url]);
  await searching.promise;
  await watch.stop();
  release.resolve([pull(1)]);
  await expect(pending).rejects.toThrow();
  gh.reviews = reviews;
  const next = await start();
  await next.poll();
  await next.idle();
  expect(calls).toEqual([]);
});

test('a first scan that completes during manual verification pins the GitHub account', async () => {
  const { start, gh, calls } = fixture();
  const watch = await start();
  const searching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Pull[]>();
  const reviews = gh.reviews;
  gh.reviews = async () => { searching.resolve(); return release.promise; };
  const pending = watch.enqueueReviews(rule.id, [pull(1).url]);
  await searching.promise;
  gh.viewer = async () => 'bob';
  gh.reviews = reviews;
  await watch.poll();
  release.resolve([pull(1)]);
  await expect(pending).rejects.toThrow('account changed');
  expect(calls).toEqual([]);
});

test('a PR also linked in intake must still be review eligible before manual publication', async () => {
  const { start, gh, calls } = fixture();
  const watch = await start();
  const request = pull(3);
  gh.reviews = async () => [request];
  await watch.poll();
  let searches = 0;
  gh.reviews = async () => ++searches === 1 ? [request] : [];
  await watch.enqueueReviews(rule.id, [request.url]);
  await watch.idle();
  expect(calls).toEqual(['open 3', 'draft thread-3']);
  expect(searches).toBe(2);
});
