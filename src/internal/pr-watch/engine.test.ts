import { afterEach, expect, test } from 'bun:test';
import { Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePrWatch, type Callbacks } from './engine';
import type { GitHub, Pull } from './github';
import type { Rule } from './settings';

const rule: Rule = {
  id: 'test', organization: 'org', needsMyReview: true, needsTeamReview: false, intakeChannels: [],
  onFirstRun: 'includeExisting', destination: 'reviews', brief: { skill: 'pr-brief', harness: 't3' }, draftReview: false,
};
const pull: Pull = { repository: 'org/repo', number: 1, title: 'Test', url: 'https://github.com/org/repo/pull/1', head: 'abc', id: 'P1' };
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const errors: string[] = [];
  const gh: GitHub = {
    viewer: async () => 'alice', reviews: async () => [pull], lookup: async () => pull,
  };
  const io: Callbacks = {
    async readIntake({ after }) {
      calls.push('intake ' + String(after));
      return { texts: after ? [] : [pull.url], cursor: '1.0' };
    },
    async openThread({ pr }) { calls.push('open ' + pr.number); return 'thread'; },
    async draft({ pr, thread }) { calls.push('draft ' + thread); return 'brief ' + pr.head; },
    async publish({ brief, thread }) { calls.push('post ' + thread + ' ' + brief); },
  };
  const start = async (overrides: Partial<Rule> = {}, destination = 'one') => {
    const watch = await makePrWatch({
      home, rules: [{ ...rule, ...overrides }], pollSeconds: 60, ...io,
      destinationKey: () => destination, report: msg => errors.push(msg),
    }, gh);
    cleanup.push(watch.stop);
    return { ...watch, run: async () => { await watch.poll(); await watch.idle(); } };
  };
  return { gh, io, start, calls, errors };
}

test('seeds a complete scan once, never on a failed scan, and remembers seen PRs across restarts', async () => {
  const { gh, start, calls, errors } = fixture();
  const first = await start({ onFirstRun: 'recordExisting' });
  gh.reviews = async () => { throw Error('private failure'); };
  await first.run();
  expect(errors).toHaveLength(1);
  expect(errors[0]).not.toContain('private failure');
  gh.reviews = async () => [pull];
  await first.run();
  expect(calls).toEqual([]);
  await first.stop();
  const second = await start({ onFirstRun: 'recordExisting' });
  const next = { ...pull, id: 'P2', number: 2 };
  gh.reviews = async () => [pull, next];
  gh.lookup = async () => next;
  await second.run();
  await second.run();
  expect(calls).toEqual(['open 2', 'draft thread', 'post thread brief abc']);
});

test('same PR joins Slack and GitHub matches, recovers durable thread and draft after failure', async () => {
  const { io, start, calls, gh } = fixture();
  const config = { intakeChannels: ['C1'] };
  const post = io.publish;
  const keys: string[] = [];
  io.publish = async ({ key }) => { keys.push(key); throw Error('lost response'); };
  const first = await start(config);
  await first.run();
  await first.stop();
  io.publish = async input => { keys.push(input.key); await post(input); };
  gh.reviews = async () => [];
  const second = await start(config);
  await second.run();
  await second.run();
  expect(calls).toEqual(['intake null', 'open 1', 'draft thread', 'intake 1.0', 'post thread brief abc', 'intake 1.0']);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
});

test('aborting a stale watch while a draft runs cannot publish it or recreate the thread', async () => {
  const { io, start, calls } = fixture();
  const drafting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const draft = io.draft;
  io.draft = async () => { drafting.resolve(); return release.promise; };
  const first = await start();
  await first.poll();
  await drafting.promise;
  await first.poll();
  await first.stop();
  release.resolve('stale brief');
  await first.idle();
  expect(calls).toEqual(['open 1']);
  io.draft = draft;
  await (await start()).run();
  expect(calls).toEqual(['open 1', 'draft thread', 'post thread brief abc']);
});

test('stale head and withdrawn requests block posting, a new head refreshes draft in the same thread', async () => {
  const { gh, start, calls } = fixture();
  let reviews = 0;
  gh.reviews = async () => ++reviews === 1 ? [pull] : [];
  const watch = await start();
  await watch.run();
  expect(calls).toEqual(['open 1', 'draft thread']);
  const updated = { ...pull, head: 'def' };
  gh.reviews = async () => [pull];
  gh.lookup = async () => updated;
  await watch.run();
  expect(calls).toEqual(['open 1', 'draft thread']);
  gh.reviews = async () => [updated];
  await watch.run();
  expect(calls).toEqual(['open 1', 'draft thread', 'draft thread', 'post thread brief def']);
});

test('deduplication follows the actual destination and stops on a changed account', async () => {
  const { start, calls, gh, errors } = fixture();
  const first = await start();
  await first.run();
  await first.stop();
  const second = await start({ id: 'another-rule' });
  await second.run();
  await second.stop();
  expect(calls.length).toBe(3);
  const third = await start({}, 'two');
  await third.run();
  expect(calls.length).toBe(6);
  gh.viewer = async () => 'someoneelse';
  await third.run();
  expect(errors).toHaveLength(1);
  expect(calls.length).toBe(6);
});

test('a pending harness resumes from the same thread, persisting across polls', async () => {
  const { io, start, calls } = fixture();
  let ready = false;
  const draft = io.draft;
  io.draft = async input => ready ? draft(input) : Option.getOrNull(Option.none());
  const watch = await start();
  await watch.run();
  expect(calls).toEqual(['open 1']);
  ready = true;
  await watch.run();
  expect(calls).toEqual(['open 1', 'draft thread', 'post thread brief abc']);
});

test('a failed Slack read during seeding does not advance its cursor or seed existing reviews', async () => {
  const { start, io, calls, errors } = fixture();
  let fail = true;
  const read = io.readIntake;
  io.readIntake = async input => { if (fail) throw Error(); return read(input); };
  const watch = await start({ onFirstRun: 'recordExisting', intakeChannels: ['C1'] });
  await watch.run();
  expect(errors).toHaveLength(1);
  fail = false;
  await watch.run();
  await watch.run();
  expect(calls).toEqual(['intake null', 'intake 1.0']);
});

test('Slack link lookup can fail without losing a link after cursor commit and restart', async () => {
  const { start, gh, errors, calls } = fixture();
  gh.reviews = async () => [];
  gh.lookup = async () => { throw Error('retry later'); };
  const config = { needsMyReview: false, intakeChannels: ['C1'] };
  const first = await start(config);
  await first.run();
  await first.stop();
  expect(errors).toHaveLength(1);
  gh.lookup = async () => pull;
  await (await start(config)).run();
  expect(calls).toEqual(['intake null', 'intake 1.0', 'open 1', 'draft thread', 'post thread brief abc']);
});

test('a pending batch cannot start unlimited agent calls or starve new PRs', async () => {
  const { start, gh, io, calls } = fixture();
  gh.reviews = async () => Array.from({ length: 6 }, (_, i) => ({ ...pull, id: 'P' + (i + 1), number: i + 1 }));
  io.draft = async () => Option.getOrNull(Option.none());
  const watch = await start();
  await watch.run();
  expect(calls.length).toBe(4);
  await watch.run();
  expect(calls).toEqual(['open 1', 'open 2', 'open 3', 'open 4', 'open 5', 'open 6']);
});
