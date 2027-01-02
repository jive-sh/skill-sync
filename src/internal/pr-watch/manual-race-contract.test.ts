import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePrWatch, type Callbacks } from './engine';
import type { GitHub, Pull } from './github';
import { reviewScans } from './service';
import { prSettings } from './settings';

const destination = { id: 'reviews', kind: 'slack-channel', channel: 'CREVIEWS' } as const;
const direct = {
  id: 'direct', organization: 'acme', needsMyReview: true, destination: destination.id,
  brief: { skill: 'pr-brief', harness: 'reviewer' },
};
const automatic = { ...direct, id: 'automatic', onFirstRun: 'includeExisting', brief: { ...direct.brief, harness: 't3' } };
const removed = { ...direct, id: 'old' };
const request = { channel: destination.channel, assignment: 'slack:reviewer', url: 'https://work.slack.com/archives/CREVIEWS/p1000000' };
function pull(number: number): Pull {
  return { number, id: 'P' + number, title: 'Change', repository: 'acme/repo', head: 'abc', url: 'https://github.com/acme/repo/pull/' + number };
}
const first = pull(41);
const second = pull(42);
const linked = { url: first.url, thread: '41.000001' };

const NONE = Option.getOrNull(Option.none());
const cleanup: (() => void | Promise<void>)[] = [];
const crash = '--crash-before-second-root';
const crashExit = 73;
if (import.meta.main && process.argv[2] === crash) {
  const { start, io, opened, published } = fixture(Option.getOrThrow(EffectArray.get(process.argv, 3)));
  const open = io.openThread;
  const blocked = Promise.withResolvers<string>();
  io.openThread = job => job.pr.number === second.number ? blocked.promise : open(job);
  const watch = await start([direct]);
  await watch.scan();
  const receipts = await watch.approve(direct, first, second);
  expect(Option.isNone(Option.fromNullOr(Option.getOrThrow(EffectArray.get(receipts, 1)).thread))).toBe(true);
  const deadline = Date.now() + 5000;
  while (!published.length && Date.now() < deadline) await Bun.sleep(1);
  expect(opened).toEqual([41]);
  expect(published).toEqual(['reviewer brief for 41']);
  expect(await watch.context()).toContain(first.url + ' (review requested, brief published)');
  expect(await watch.context()).toContain(second.url + ' (review requested, thread pending)');
  process.exit(crashExit);
}

afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
function folder() {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-race-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function fixture(home: string) {
  const gh: GitHub = {
    viewer: async () => 'alice', reviews: async () => [first, second],
    lookup: async ref => Option.getOrNull(EffectArray.findFirst([first, second], pr => pr.number === ref.number)),
  };
  const opened: number[] = [];
  const published: string[] = [];
  const posts = new Set<string>();
  const io: Callbacks = {
    readIntake: async () => ({ texts: [], cursor: '0' }),
    async openThread({ pr }) { opened.push(pr.number); return pr.number + '.000001'; },
    async draft({ rule, pr }) { return rule.brief.harness + ' brief for ' + pr.number; },
    async publish({ key, brief }) {
      if (posts.has(key)) return;
      posts.add(key);
      published.push(brief);
    },
  };
  async function start(rules: (typeof direct)[], url = request.url) {
    const settings = prSettings({
      pullRequestWatch: { rules },
    }, { channels: [destination], harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' }, t3: { kind: 't3', project: 'project' } } });
    const reviews = reviewScans(settings);
    const watch = await makePrWatch({
      home, ...settings.watch, ...io,
      destinationKey: () => 'slack-channel/' + destination.channel, onScan: reviews.onScan,
    }, gh);
    cleanup.push(watch.stop);
    return {
      ...watch,
      scan: async () => { await watch.poll(); await watch.idle(); },
      context: () => reviews.context(request.channel, url),
      approve: (rule: typeof direct, ...pulls: Pull[]) =>
        watch.enqueueReviews(rule.id, pulls.map(p => p.url), url),
    };
  }
  return { start, gh, io, opened, published };
}

test.each([{ lostResponse: false }, { lostResponse: true }])(
  'Slack cannot take ownership during automatic publication (lost response = $lostResponse)', async ({ lostResponse }) => {
    const { start, gh, io, opened, published } = fixture(folder());
    gh.reviews = async () => [first];
    const sending = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const attempts: { harness: string; thread: string; brief: string }[] = [];
    const publish = io.publish;
    io.publish = async job => {
      attempts.push({ harness: job.rule.brief.harness, thread: job.thread, brief: job.brief });
      if (attempts.length === 1) {
        sending.resolve();
        await resume.promise;
      }
      await publish(job);
      if (attempts.length === 1 && lostResponse) throw new Error('Lost Slack response');
    };
    const watch = await start([automatic, direct]);
    await watch.poll();
    await sending.promise;
    try {
      expect(await watch.context()).toContain('thread opened, brief pending');
      const answer = await watch.approve(direct, first);
      expect(answer).toEqual([linked]);
    } finally { resume.resolve(); await watch.idle(); }
    expect(await watch.context()).toContain(lostResponse ? 'brief pending' : 'brief published');
    await watch.stop();
    const next = await start([automatic, direct]);
    await next.scan();
    await next.scan();
    const sent = { harness: 't3', thread: '41.000001', brief: 't3 brief for 41' };
    expect(attempts).toEqual(lostResponse ? [sent, sent] : [sent]);
    expect(opened).toEqual([41]);
    expect(published).toEqual(['t3 brief for 41']);
    expect(await next.context()).toContain('brief published');
    expect(await next.approve(direct, first)).toEqual([linked]);
  },
);

test('retry after a crash links the published thread and identifies the revoked request', async () => {
  const home = folder();
  const child = Bun.spawnSync([process.execPath, import.meta.path, crash, home], { timeout: 10_000 });
  expect(child.exitCode, child.stderr.toString()).toBe(crashExit);
  const { start, gh, opened, published } = fixture(home);
  gh.reviews = async () => [first];
  const next = await start([direct]);
  const answer = await next.approve(direct, first, second);
  await next.scan();
  expect(await next.approve(direct, first, second)).toEqual(answer);
  expect(opened).toEqual([]);
  expect(published).toEqual([]);
  expect(answer).toEqual([linked, { url: second.url, thread: NONE, unavailable: 'revoked' }]);
  await next.stop();

  // A later request for review does not change the outcome of the original approval.
  gh.reviews = async () => [first, second];
  const restarted = await start([direct]);
  expect(await restarted.approve(direct, first, second)).toEqual(answer);
  await restarted.idle();
  expect(opened).toEqual([]);
  expect(published).toEqual([]);
}, 15_000);

test('a pending job from a removed rule blocks the whole new selection with a terminal reply', async () => {
  const { start, io, opened, published } = fixture(folder());
  const open = io.openThread;
  io.openThread = async () => { throw new Error('Slack unavailable'); };
  const old = await start([removed], 'https://work.slack.com/archives/CREVIEWS/p900000');
  await old.scan();
  expect(await old.approve(removed, first)).toEqual([{ url: first.url, thread: NONE }]);
  await old.idle();
  expect(await old.context()).toContain(first.url + ' (review requested, thread pending)');
  await old.stop();

  io.openThread = open;
  const current = await start([direct]);
  await current.scan();
  // Put the new PR first so even a late conflict must roll back its registration.
  await expect(current.approve(direct, second, first)).rejects.toThrow('Another rule owns');
  await current.scan();
  await expect(current.approve(direct, second, first)).rejects.toThrow('Another rule owns');
  expect(await current.context()).toContain(second.url + ' (review requested, recorded on first scan without a thread)');
  await current.stop();
  const restarted = await start([direct]);
  await expect(restarted.approve(direct, second, first)).rejects.toThrow('Another rule owns');
  await restarted.scan();
  expect(opened).toEqual([]);
  expect(published).toEqual([]);
  await restarted.stop();

  // Restoring the original rule must still recover its job, and only its job.
  const restored = await start([direct, removed]);
  await restored.scan();
  await expect(restored.approve(direct, second, first)).rejects.toThrow('Another rule owns');
  await restored.idle();
  expect(opened).toEqual([41]);
  expect(published).toEqual(['reviewer brief for 41']);
});
