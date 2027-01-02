import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { Option } from 'effect';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyOf } from '../key';
import { makePrWatch, type Callbacks } from './engine';
import type { GitHub, Pull } from './github';
import type { Rule } from './settings';

const named: Rule = {
  id: 'named', organization: 'org', needsMyReview: true, needsTeamReview: false, intakeChannels: ['CIN'],
  onFirstRun: 'recordExisting', destination: 'reviews', brief: { skill: 'pr-brief', harness: 'claude' }, draftReview: false,
};
const automatic: Rule = { ...named, id: 'automatic', brief: { ...named.brief, harness: 't3' } };
const pull: Pull = { id: 'P1', number: 1, repository: 'org/repo', url: 'https://github.com/org/repo/pull/1', title: 'PR', head: 'abc' };
const destination = 'slack-channel/COUT';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-owner-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const gh: GitHub = {
    viewer: async () => 'alice', reviews: async () => [pull], lookup: async () => pull,
  };
  const io: Callbacks = {
    async readIntake() { return { texts: [], cursor: '1.0' }; },
    async openThread({ rule }) { calls.push('open ' + rule.id); return 'root'; },
    async draft({ rule }) { calls.push('draft ' + rule.id + ' ' + rule.brief.harness); return 'brief'; },
    async publish({ rule, thread, brief }) { calls.push('publish ' + rule.id + ' ' + thread + ' ' + brief); },
  };
  const start = async (rules: Rule[], channel = destination) => {
    const watch = await makePrWatch({ home, ...io, rules, pollSeconds: 60, destinationKey: () => channel }, gh);
    cleanup.push(watch.stop);
    return { ...watch, run: async () => { await watch.poll(); await watch.idle(); } };
  };
  return { home, start, calls, io, gh };
}

test('a lost automatic publish response cannot transfer the retry to a manual rule after restart', async () => {
  const { start, io, calls } = fixture();
  const publish = io.publish;
  const attempts: { key: string; rule: string }[] = [];
  io.publish = async job => {
    attempts.push({ key: job.key, rule: job.rule.id });
    if (attempts.length > 1) return;
    await publish(job);
    throw new Error('lost receipt');
  };
  const watch = await start([{ ...automatic, onFirstRun: 'includeExisting' }, named]);
  await watch.run();
  await watch.stop();

  const next = await start([named, automatic]);
  expect(await next.enqueueReviews(named.id, [pull.url])).toEqual([{ url: pull.url, thread: 'root' }]);
  await next.idle();
  await next.run();
  const sent = { key: keyOf({ of: destination, id: pull.id }), rule: automatic.id };
  expect(attempts).toEqual([sent, sent]);
  expect(calls).toEqual(['open automatic', 'draft automatic t3', 'publish automatic root brief']);
});

test('the selected rule owns the retry even when an automatic rule scans the destination first', async () => {
  const { start, io, calls } = fixture();
  const draft = io.draft;
  io.draft = async job => { await draft(job); return Option.getOrNull(Option.none()); };
  const first = await start([automatic, named]);
  await first.run();
  await first.enqueueReviews(named.id, [pull.url]);
  await first.idle();
  await first.stop();
  io.draft = draft;
  const next = await start([automatic, named]);
  await next.run();
  await next.run();
  expect(calls).toEqual(['open named', 'draft named claude', 'draft named claude', 'publish named root brief']);
});

test('intake cannot revive a saved manual brief after revocation, even across a restart', async () => {
  const { start, io, calls, gh } = fixture();
  const first = await start([named]);
  await first.run();
  let searches = 0;
  gh.reviews = async () => ++searches === 1 ? [pull] : [];
  await first.enqueueReviews(named.id, [pull.url]);
  await first.idle();
  await first.stop();

  io.readIntake = async () => ({ texts: [pull.url], cursor: '2.0' });
  const next = await start([named]);
  await next.run();
  expect(calls).toEqual(['open named', 'draft named claude']);
  // Even when both sources match, recheck the request immediately before posting.
  searches = 0;
  await next.run();
  expect(searches).toBe(2);
  expect(calls).toEqual(['open named', 'draft named claude']);
  gh.reviews = async () => [pull];
  await next.run();
  expect(calls).toEqual(['open named', 'draft named claude', 'publish named root brief']);
});

test('a different rule, brief route or review filter cannot inherit or reassign a pending selection', async () => {
  const { start, io, calls } = fixture();
  const draft = io.draft;
  io.draft = async () => Option.getOrNull(Option.none());
  const first = await start([named]);
  await first.enqueueReviews(named.id, [pull.url]);
  await first.idle();
  await first.stop();

  io.draft = draft;
  for (const changed of [
    { ...named, id: 'other' },
    { ...named, brief: automatic.brief },
    { ...named, brief: { ...named.brief, skill: 'other' } },
    { ...named, needsMyReview: false, needsTeamReview: true },
    { ...named, destination: 'alias' },
  ]) {
    const watch = await start([changed]);
    await watch.run();
    expect(await watch.enqueueReviews(changed.id, [pull.url])).toEqual([{ url: pull.url, thread: 'root' }]);
    await watch.idle();
    await watch.stop();
  }
  const elsewhere = await start([named], 'slack-channel/COTHER');
  await elsewhere.run();
  await elsewhere.stop();
  expect(calls).toEqual(['open named']);
  await (await start([named])).run();
  expect(calls).toEqual(['open named', 'draft named claude', 'publish named root brief']);
});

test('an approval during an automatic draft reuses the root and fences the late result', async () => {
  const { start, io, calls } = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const draft = io.draft;
  io.draft = async job => {
    const brief = await draft(job);
    if (job.rule.id === named.id) return brief;
    started.resolve();
    return release.promise;
  };
  const watch = await start([{ ...automatic, onFirstRun: 'includeExisting' }, named]);
  await watch.poll();
  await started.promise;
  expect(await watch.enqueueReviews(named.id, [pull.url])).toEqual([{ url: pull.url, thread: 'root' }]);
  release.resolve('late draft');
  await watch.idle();
  await watch.run();
  await watch.run();
  expect(calls).toEqual(['open automatic', 'draft automatic t3', 'draft named claude', 'publish named root brief']);
});

test('a manual claim during an intake draft requires a fresh review check from the same rule', async () => {
  const { start, io, calls, gh } = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  io.readIntake = async () => ({ texts: [pull.url], cursor: '1.0' });
  io.draft = async () => { calls.push('draft'); started.resolve(); return release.promise; };
  gh.reviews = async () => [];
  const watch = await start([{ ...named, onFirstRun: 'includeExisting' }]);
  await watch.poll();
  await started.promise;
  gh.reviews = async () => [pull];
  await watch.enqueueReviews(named.id, [pull.url]);
  gh.reviews = async () => [];
  release.resolve('brief');
  await watch.idle();
  await watch.run();
  expect(calls).toEqual(['open named', 'draft']);
  gh.reviews = async () => [pull];
  await watch.run();
  expect(calls).toEqual(['open named', 'draft', 'publish named root brief']);
});

test('upgrading old jobs preserves published receipts and roots without adopting an unowned draft', async () => {
  const { start, home, calls, gh } = fixture();
  const folder = join(home, '.jive', 'pr-watch');
  mkdirSync(folder, { recursive: true });
  const db = new Database(join(folder, 'watch.db'), { create: true });
  const published = { ...pull, id: 'P2', number: 2, url: 'https://github.com/org/repo/pull/2' };
  try {
    db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, thread TEXT, revision TEXT, brief TEXT, done INTEGER NOT NULL)');
    db.run('INSERT INTO jobs VALUES (?, ?, ?, ?, 0)', [
      keyOf({ of: destination, id: pull.id }), 'old-root', JSON.stringify([pull.head, 'claude', 'pr-brief']), 'unowned',
    ]);
    db.run('INSERT INTO jobs VALUES (?, ?, NULL, NULL, 1)', [keyOf({ of: destination, id: published.id }), 'published']);
  } finally { db.close(); }
  gh.reviews = async () => [pull, published];
  const watch = await start([named]);
  expect(await watch.enqueueReviews(named.id, [pull.url, published.url])).toEqual([
    { url: pull.url, thread: 'old-root' }, { url: published.url, thread: 'published' },
  ]);
  await watch.idle();
  await watch.stop();
  await (await start([automatic, named])).run();
  expect(calls).toEqual(['draft named claude', 'publish named old-root brief']);
});

test('a claim while an automatic job checks the head stops the old publication', async () => {
  const { start, io, calls, gh } = fixture();
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Pull>();
  gh.lookup = async () => { checking.resolve(); return release.promise; };
  const watch = await start([{ ...automatic, onFirstRun: 'includeExisting' }, named]);
  await watch.poll();
  await checking.promise;
  await watch.enqueueReviews(named.id, [pull.url]);
  release.resolve(pull);
  await watch.idle();
  expect(calls).toEqual(['open automatic', 'draft automatic t3']);
  await watch.stop();

  // A newer head found by intake alone cannot become the requested revision.
  io.readIntake = async () => ({ texts: [pull.url], cursor: '2.0' });
  const heads: string[] = [];
  io.draft = async ({ pr }) => { heads.push(pr.head); return 'brief'; };
  const updated = { ...pull, head: 'def' };
  gh.lookup = async () => updated;
  const next = await start([automatic, named]);
  await next.run();
  expect(heads).toEqual(['abc']);
  expect(calls).toEqual(['open automatic', 'draft automatic t3']);
  gh.reviews = async () => [updated];
  await next.run();
  expect(heads).toEqual(['abc', 'def']);
  expect(calls).toEqual(['open automatic', 'draft automatic t3', 'publish named root brief']);
});
