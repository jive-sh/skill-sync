import { afterEach, expect, test } from 'bun:test';
import { Option } from 'effect';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCommentWatch } from '../comment-watch/service';
import { noSkillSyncService } from '../fakes/fake-fetch.test';
import { readPrSettings } from '../watch-settings';
import { startPrWatch } from './host';
import { prWatchFolder } from './paths';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' };
const channel = { id: 'reviews', kind: 'slack-channel', channel: 'CDEST' };
const rule = { id: 'direct', organization: 'acme', needsMyReview: true, destination: 'reviews', brief: { skill: 'pr-brief', harness: 'reviewer' } };

const stopWatch = (watch: { readonly stop?: () => Promise<void> }) =>
  Option.match(Option.fromUndefinedOr(watch.stop), { onNone: () => Promise.resolve(), onSome: (stop) => stop() });

/** A machine whose settings file holds these rules, and what the daemon starts each watch with. */
function machine(rules?: ReadonlyArray<object>) {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-host-'));
  dirs.push(home);
  const settingsFile = join(home, 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({
    harnesses: { reviewer, t3: { kind: 't3', project: 'project' } }, commentWatch: { harness: 'reviewer', sources: [channel] }, ...(rules && { pullRequestWatch: { rules } }),
  }));
  const input = { home, settingsFile, claudeCommand: Option.getOrUndefined(Option.none()) };
  return {
    home,
    reviews: () => startPrWatch({ ...input, settings: readPrSettings(settingsFile) }),
    comments: () => startCommentWatch({ ...input, handOverFeedback: async () => '', skillSync: noSkillSyncService }),
  };
}

test('without a rule PR Watch runs nothing and makes no folder', async () => {
  const { home, reviews } = machine();
  const watch = await reviews();
  expect(watch.watching()).toEqual({ state: 'nothing set up' });
  expect(Option.isNone(Option.fromUndefinedOr(watch.workflows))).toBe(true);
  expect(existsSync(prWatchFolder(home))).toBe(false);
});

test.each([
  { rules: [{ ...rule, destination: 'missing' }], why: 'destination missing' },
  { rules: [{ ...rule, brief: { ...rule.brief, harness: 't3' } }], why: 'Comment Router' },
])('PR Watch says why it cannot start ($why), and comment watch starts all the same', async ({ rules, why }) => {
  const { reviews, comments } = machine(rules);
  const watch = await reviews();
  expect(watch.watching()).toEqual({ state: 'not watching', reason: expect.stringContaining(why) });
  expect(Option.isNone(Option.fromUndefinedOr(watch.workflows))).toBe(true);
  const beside = await comments();
  try {
    expect(Option.isNone(Option.fromNullOr(beside.notWatching))).toBe(true);
  } finally { await stopWatch(beside); }
});

test('a PR Watch that cannot open its records says so instead of failing the daemon', async () => {
  const { home, reviews } = machine([rule]);
  // A file where its folder belongs.
  mkdirSync(join(home, '.jive'));
  writeFileSync(prWatchFolder(home), '');
  expect((await reviews()).watching()).toEqual({ state: 'not watching', reason: expect.stringContaining('it could not start') });
});

test('PR Watch and comment watch run beside each other, each with only its own workflows', async () => {
  // A rule's first scan only records the reviews already waiting, so nothing is opened here.
  const { reviews, comments } = machine([rule]);
  const watch = await reviews();
  const beside = await comments();
  try {
    expect(watch.watching()).toMatchObject({ state: 'watching', rules: [{ id: 'direct', organization: 'acme' }] });
    const names = (host: typeof watch.workflows) => Option.getOrThrow(Option.fromUndefinedOr(host)).platform.steps.declaredWorkflows().map(({ name }) => name);
    expect(names(watch.workflows)).toContain('PR Watch');
    expect(names(beside.workflows)).not.toContain('PR Watch');
    expect(names(beside.workflows)).toContain('Find comments');
    expect(Option.getOrThrow(Option.fromUndefinedOr(watch.workflows)).events.map(({ event }) => event)).toEqual(['requestReviews']);
    expect(Option.getOrThrow(Option.fromUndefinedOr(beside.workflows)).events.map(({ event }) => event)).not.toContain('requestReviews');
  } finally {
    await stopWatch(watch);
    await stopWatch(beside);
  }
});

test('a comment watch on a named harness needs no Comment Router, and one on T3 does', async () => {
  const { home, comments } = machine();
  const named = await comments();
  try { expect(Option.isNone(Option.fromNullOr(named.notWatching))).toBe(true); } finally { await stopWatch(named); }
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ harnesses: { reviewer, t3: { kind: 't3', project: 'project' } }, commentWatch: { harness: 't3', sources: [channel] } }));
  expect((await comments()).notWatching).toContain('Comment Router');
});
