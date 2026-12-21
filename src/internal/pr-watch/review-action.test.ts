import { Database } from 'bun:sqlite';
import { afterEach, expect, mock, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heldIn } from '../comment-watch/held';
import { replyRefusal } from '../comment-watch/protocol';
import { approvedReview, startCommentWatch } from '../comment-watch/service';
import { SqliteCommentStore } from '../comment-watch/store/impl';
import { makePrWatch, type Job } from './engine';
import { reviewPlanInstructions } from './review-plan';
import { ReviewPending, reviewScans } from './service';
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
const plan = (id: string, choices: string) => '🤖: **Plan**\n- Open review threads for rule ' + id + ': ' + choices;
const input = {
  assignment: 'slack:reviewer', channel: destination.channel, url: 'https://work.slack.com/archives/CDEST/p1000000',
  text: plan(rule.id, first),
};
const dirs: string[] = [];
function folder() {
  const home = mkdtempSync(join(tmpdir(), 'review-action-'));
  dirs.push(home);
  return home;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test('only a current named Slack route can propose opening threads for an eligible rule', () => {
  const { context } = reviewScans(settings);
  const text = context(input.channel, input.assignment)!;
  expect(text).toContain(reviewPlanInstructions);
  expect(text).toContain('Rule direct in acme');
  expect(text).not.toContain('Rule other');
  expect(text.match(/This rule is selectable/g)).toHaveLength(1);
  expect(context('CUNKNOWN', input.assignment)).toBeUndefined();
  for (const route of ['t3', 'custom', 'slack:previous']) expect(context(input.channel, route)).not.toContain(reviewPlanInstructions);
});

test('invalid, changed, intake-only, wrong-channel and T3 selections never enqueue or fall through to ordinary execution', async () => {
  const { action, onReady } = reviewScans(settings);
  const enqueue = mock(async () => []);
  onReady(enqueue);
  for (const text of [plan('removed', first), plan('other', first), plan('intake', first), plan('router', first),
    plan('direct', ''), plan('direct', first + ' and others'), plan('direct', first) + '\n' + plan('other', second)]) {
    const reply = await action({ ...input, text });
    expect(reply).toMatch(/could not identify|unavailable/);
    expect(replyRefusal(reply!)).toBeNull();
  }
  expect(await action({ ...input, assignment: 'slack:previous' })).toContain('unavailable');
  expect(await action({ ...input, text: '**Plan**\n- I will explain the change.' })).toBeUndefined();
  expect(enqueue).not.toHaveBeenCalled();
});

test('the selected PRs come only from the claimed Slack plan, even if other text names a different selection', async () => {
  const db = new Database(':memory:');
  const store = new SqliteCommentStore(db, heldIn(folder()), { *assignmentOf() { return 'slack:reviewer' as const; } });
  const reviews = reviewScans(settings);
  const enqueue = mock(async (_rule: string, _urls: readonly string[], _message?: string) => [{ url: first, thread: '2.000003' }]);
  reviews.onReady(enqueue);
  const ref = JSON.stringify({ team: 'TTEAM', channel: input.channel, root: '1.000000', bot: 'UAGENT' });
  const event = {
    key: 'approved', kind: 'plan approved', text: input.text, ref, post: 'plan', url: input.url,
    target: { kind: 'project', id: destination.project }, opening: null, acknowledgementLine: null,
    title: 'Review', where: null, conversation: [{ author: 'other', text: plan('direct', second) }],
  } as const;
  try {
    const claimed = await Effect.runPromise(Effect.gen(function* () {
      yield* store.take({ source: 'slack', at: 10, classify: () => 'queued', listing: {
        cursor: '1', notes: [], watched: [], settles: [], events: [{ before: false, conversation: ref, event }],
      } });
      const [queue] = yield* store.toDeliver();
      const { id } = yield* store.prepare({ queue: queue!, target: event.target, events: [event.key], sentBack: [], message: plan('direct', second), at: 11 });
      yield* store.recordDispatch({ id, at: 12, exclusive: true });
      return (yield* store.deliveryEvents(id))[0]!;
    }));
    expect(await approvedReview(store, reviews, { ...claimed, source: 'discord' })).toBeUndefined();
    expect(await approvedReview(store, reviews, { ...claimed, kind: 'plan rejected' })).toBeUndefined();
    expect(await approvedReview(store, reviews, { ...claimed, ref: ref + ' ' })).toContain('could not verify');
    const outcome = await approvedReview(store, reviews, claimed);
    expect(enqueue.mock.calls).toEqual([[rule.id, [first], input.url]]);
    expect(outcome).toContain('https://work.slack.com/archives/CDEST/p2000003');
    expect(outcome).not.toContain(second);
    expect(replyRefusal(outcome!)).toBeNull();
  } finally { db.close(); }
});

test('a newly queued root gets a real Slack link before the brief finishes, and later context retains that link', async () => {
  const reviews = reviewScans(settings);
  const draft = Promise.withResolvers<string>();
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  const open = mock(async () => '3.000004');
  const watch = makePrWatch({
    home: folder(), rules: [settings.watch.rules[0]!], pollSeconds: 60, onScan: reviews.onScan,
    openThread: reviews.trackThreads(open), draft: () => draft.promise, publish: async () => {},
    readIntake: async () => ({ texts: [], cursor: '0' }),
  }, { viewer: async () => 'alice', reviews: async () => [pull], lookup: async () => pull });
  reviews.onReady(watch.enqueueReviews);
  try {
    await watch.poll();
    const ineligible = await reviews.action({ ...input, text: plan('direct', first + ' ' + second) });
    expect(ineligible).toContain('did not queue');
    expect(replyRefusal(ineligible!)).toBeNull();
    expect(open).not.toHaveBeenCalled();
    const link = 'https://work.slack.com/archives/CDEST/p3000004';
    const reply = await reviews.action(input);
    expect(reply).toContain(link);
    expect(reply).not.toContain('published');
    expect(reviews.context(input.channel, input.assignment, input.url)).toContain(link);
    expect(await reviews.action(input)).toEqual(reply);
    expect(open).toHaveBeenCalledTimes(1);
  } finally { draft.resolve('Brief'); await watch.idle(); watch.stop(); }
});

test('incomplete batches and failed searches keep the approval pending without exposing diagnostics', async () => {
  const { action, onReady } = reviewScans(settings);
  const batch = { ...input, text: plan(rule.id, first + ' ' + second) };
  await expect(action(batch)).rejects.toBeInstanceOf(ReviewPending);
  onReady(async () => [{ url: first, thread: null }, { url: second, thread: '4.000005' }]);
  await expect(action(batch)).rejects.toBeInstanceOf(ReviewPending);
  onReady(async () => { throw new Error('private diagnostic'); });
  await expect(action(batch)).rejects.toMatchObject({ name: 'ReviewPending', message: 'PR Watch has not confirmed all review threads yet' });
});

test('a delayed Slack root holds the whole result until a retry can read every link after restart', async () => {
  const home = folder();
  const batch = { ...input, text: plan(rule.id, second + ' ' + first) };
  const pulls = [first, second].map((url, i) => ({
    url, id: 'P' + i, number: i + 1, repository: 'acme/repo', title: 'Change', head: 'abc',
  }));
  const delayed = Promise.withResolvers<string>();
  const open = mock(async ({ pr }: Job) => pr.url === first ? delayed.promise : '4.000005');
  const draft = mock(async () => 'Brief');
  const publish = mock(async () => {});
  const start = () => {
    const reviews = reviewScans(settings);
    const watch = makePrWatch({
      home, rules: [settings.watch.rules[0]!], pollSeconds: 60, onScan: reviews.onScan,
      openThread: reviews.trackThreads(open), draft, publish,
      readIntake: async () => ({ texts: [], cursor: '0' }),
    }, { viewer: async () => 'alice', reviews: async () => pulls, lookup: async ref => pulls[ref.number - 1]! });
    reviews.onReady(watch.enqueueReviews);
    return { ...watch, action: reviews.action };
  };
  let watch = start();
  try {
    await watch.poll();
    // Leave Slack unresolved through multiple delivery attempts. Neither attempt can wait for it.
    await expect(watch.action(batch)).rejects.toBeInstanceOf(ReviewPending);
    await expect(watch.action(batch)).rejects.toBeInstanceOf(ReviewPending);
    expect(open).toHaveBeenCalledTimes(2);
    delayed.resolve('3.000004');
    await watch.idle();
    watch.stop();
    watch = start();
    // No scan sample or in-memory root promises survive. Only the job receipts do.
    const result = await watch.action(batch);
    expect(result).toEqual([
      '- [acme/repo#2](' + second + ') has a [review thread](https://work.slack.com/archives/CDEST/p4000005).',
      '- [acme/repo#1](' + first + ') has a [review thread](https://work.slack.com/archives/CDEST/p3000004).',
    ].join('\n'));
    expect(await watch.action(batch)).toBe(result);
    await watch.idle();
    expect(open).toHaveBeenCalledTimes(2);
    expect(draft).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(2);
  } finally { delayed.resolve('3.000004'); watch.stop(); }
});

test('only the original approval recovers its links when a PR URL now identifies a different pull request', async () => {
  const home = folder();
  const original = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  let current = original;
  const open = mock(async ({ pr }: Job) => pr === original ? '2.000003' : '3.000004');
  const start = () => {
    const reviews = reviewScans(settings);
    const watch = makePrWatch({
      home, rules: [settings.watch.rules[0]!], pollSeconds: 60,
      openThread: reviews.trackThreads(open), draft: async () => 'Brief', publish: async () => {},
      readIntake: async () => ({ texts: [], cursor: '0' }),
    }, { viewer: async () => 'alice', reviews: async () => [current], lookup: async () => current });
    reviews.onReady(watch.enqueueReviews);
    return { ...watch, action: reviews.action };
  };
  let watch = start();
  try {
    const reply = await watch.action(input);
    expect(reply).toContain('/p2000003');
    await watch.idle();
    watch.stop();
    current = { ...original, id: 'replacement' };
    watch = start();
    expect(await watch.action(input)).toBe(reply);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await watch.action({ ...input, url: input.url + '1' })).toContain('/p3000004');
    await watch.idle();
    expect(open).toHaveBeenCalledTimes(2);
  } finally { watch.stop(); }
});

test('a withdrawal closes every approval waiting for the same missing thread and a fresh approval can open it', async () => {
  const pull = { id: 'P1', number: 1, repository: 'acme/repo', url: first, title: 'Change', head: 'abc' };
  let eligible = true;
  let available = false;
  const reviews = reviewScans(settings);
  const open = mock(async () => {
    if (!available) throw new Error('offline');
    return '2.000003';
  });
  const watch = makePrWatch({
    home: folder(), rules: [settings.watch.rules[0]!], pollSeconds: 60,
    openThread: reviews.trackThreads(open), draft: async () => 'Brief', publish: async () => {},
    readIntake: async () => ({ texts: [], cursor: '0' }),
  }, { viewer: async () => 'alice', reviews: async () => eligible ? [pull] : [], lookup: async () => pull });
  reviews.onReady(watch.enqueueReviews);
  const other = { ...input, url: input.url + '1' };
  try {
    for (const plan of [input, other]) {
      await expect(reviews.action(plan)).rejects.toBeInstanceOf(ReviewPending);
      await watch.idle();
    }
    eligible = false;
    const reply = await reviews.action(input);
    expect(reply).toContain('no longer matches');
    available = eligible = true;
    await watch.poll();
    await watch.idle();
    expect(await reviews.action(other)).toBe(reply);
    expect(open).toHaveBeenCalledTimes(2);
    expect(await reviews.action({ ...input, url: input.url + '2' })).toContain('/p2000003');
    await watch.idle();
    expect(await reviews.action(other)).toBe(reply);
  } finally { watch.stop(); }
});

test('a transient verification failure retries, while a revoked request or changed account ends the action', async () => {
  const { action, onReady } = reviewScans(settings);
  onReady(async () => { throw new Error('Cannot verify GitHub review requests'); });
  await expect(action(input)).rejects.toBeInstanceOf(ReviewPending);
  onReady(async () => { throw new Error('Selection includes a PR outside the current review requests'); });
  expect(await action(input)).toContain('does not match the current review requests');
  onReady(async () => { throw new Error('GitHub account changed'); });
  expect(await action(input)).toContain('GitHub account has changed');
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
