import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replyRefusal } from '../comment-watch/protocol';
import { makePrWatch, type Callbacks } from './engine';
import type { GitHub, Pull } from './github';
import { ReviewPending, reviewScans } from './service';
import { prSettings } from './settings';

const destination = { id: 'reviews', kind: 'slack-channel', channel: 'CREVIEWS', project: 'project', harness: 'reviewer' } as const;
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
const link = 'https://work.slack.com/archives/CREVIEWS/p41000001';

const cleanup: (() => void)[] = [];
const crash = '--crash-before-second-root';
const crashExit = 73;
if (import.meta.main && process.argv[2] === crash) {
  const { start, io, opened, published } = fixture(process.argv[3]!);
  const open = io.openThread;
  const blocked = Promise.withResolvers<string>();
  io.openThread = job => job.pr.number === second.number ? blocked.promise : open(job);
  const watch = start([direct]);
  await watch.scan();
  await expect(watch.approve(direct, first, second)).rejects.toBeInstanceOf(ReviewPending);
  expect(opened).toEqual([41]);
  expect(published).toEqual(['reviewer brief for 41']);
  expect(watch.context()).toContain(first.url + ' (review requested, brief published)');
  expect(watch.context()).toContain(second.url + ' (review requested, thread pending)');
  process.exit(crashExit);
}

afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function folder() {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-race-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function fixture(home: string) {
  const gh: GitHub = {
    viewer: async () => 'alice', reviews: async () => [first, second],
    lookup: async ref => [first, second].find(pr => pr.number === ref.number) ?? null,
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
  function start(rules: (typeof direct)[], url = request.url) {
    const settings = prSettings({
      harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } },
      pullRequestWatch: { rules },
    }, { tag: 'clanker', sources: [destination] });
    const reviews = reviewScans(settings);
    const watch = makePrWatch({
      home, ...settings.watch, ...io, openThread: reviews.trackThreads(io.openThread),
      destinationKey: () => 'slack-channel/' + destination.channel, onScan: reviews.onScan,
    }, gh);
    cleanup.push(watch.stop);
    reviews.onReady(watch.enqueueReviews);
    return {
      ...watch,
      scan: async () => { await watch.poll(); await watch.idle(); },
      context: () => reviews.context(request.channel, request.assignment, url),
      approve: (rule: typeof direct, ...pulls: Pull[]) => reviews.action({
        ...request, url, text: '🤖: **Plan**\n- Open review threads for rule ' + rule.id + ': ' + pulls.map(p => p.url).join(' '),
      }),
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
    const watch = start([automatic, direct]);
    await watch.poll();
    await sending.promise;
    try {
      expect(watch.context()).toContain('thread opened, brief pending');
      const answer = await watch.approve(direct, first);
      expect(answer).toContain(link);
      expect(replyRefusal(answer!)).toBeNull();
      expect(answer).not.toMatch(/brief published|queued for reviewer/i);
    } finally { resume.resolve(); await watch.idle(); }
    expect(watch.context()).toContain(lostResponse ? 'brief pending' : 'brief published');
    watch.stop();
    const next = start([automatic, direct]);
    await next.scan();
    await next.scan();
    const sent = { harness: 't3', thread: '41.000001', brief: 't3 brief for 41' };
    expect(attempts).toEqual(lostResponse ? [sent, sent] : [sent]);
    expect(opened).toEqual([41]);
    expect(published).toEqual(['t3 brief for 41']);
    expect(next.context()).toContain('brief published');
    expect(await next.approve(direct, first)).toContain(link);
  },
);

test('retry after a crash links the published thread and identifies the revoked request', async () => {
  const home = folder();
  const child = Bun.spawnSync([process.execPath, import.meta.path, crash, home], { timeout: 10_000 });
  expect(child.exitCode, child.stderr.toString()).toBe(crashExit);
  const { start, gh, opened, published } = fixture(home);
  gh.reviews = async () => [first];
  const next = start([direct]);
  const answer = await next.approve(direct, first, second);
  await next.scan();
  expect(await next.approve(direct, first, second)).toBe(answer);
  expect(opened).toEqual([]);
  expect(published).toEqual([]);
  expect(replyRefusal(answer!)).toBeNull();
  const lines = answer!.split('\n');
  expect(lines).toHaveLength(2);
  expect(lines.find(line => line.includes(first.url))).toContain(link);
  const revoked = lines.find(line => line.includes(second.url));
  expect(revoked).toContain('was queued');
  expect(revoked).toContain('no longer matches the current review requests');
  expect(revoked).toContain('could not confirm a review thread');
  expect(revoked).not.toContain('/archives/');
  expect(answer).not.toContain('I did not queue new threads');
  next.stop();

  // A later request for review does not change the outcome of the original approval.
  gh.reviews = async () => [first, second];
  const restarted = start([direct]);
  expect(await restarted.approve(direct, first, second)).toBe(answer);
  await restarted.idle();
  expect(opened).toEqual([]);
  expect(published).toEqual([]);
}, 15_000);

test('a pending job from a removed rule blocks the whole new selection with a terminal reply', async () => {
  const { start, io, opened, published } = fixture(folder());
  const open = io.openThread;
  io.openThread = async () => { throw new Error('Slack unavailable'); };
  const old = start([removed], 'https://work.slack.com/archives/CREVIEWS/p900000');
  await old.scan();
  await expect(old.approve(removed, first)).rejects.toBeInstanceOf(ReviewPending);
  await old.idle();
  expect(old.context()).toContain(first.url + ' (review requested, thread pending)');
  old.stop();

  io.openThread = open;
  const current = start([direct]);
  await current.scan();
  // Put the new PR first so even a late conflict must roll back its registration.
  const answer = await current.approve(direct, second, first);
  await current.scan();
  expect(await current.approve(direct, second, first)).toBe(answer);
  expect(replyRefusal(answer!)).toBeNull();
  expect(answer).toContain('Another rule owns a pending review thread');
  expect(answer).toContain('did not queue new threads');
  expect(answer).not.toContain('/archives/');
  expect(current.context()).toContain(second.url + ' (review requested, recorded on first scan without a thread)');
  current.stop();
  const restarted = start([direct]);
  expect(await restarted.approve(direct, second, first)).toBe(answer);
  await restarted.scan();
  expect(opened).toEqual([]);
  expect(published).toEqual([]);
  restarted.stop();

  // Restoring the original rule must still recover its job, and only its job.
  const restored = start([direct, removed]);
  await restored.scan();
  expect(await restored.approve(direct, second, first)).toBe(answer);
  await restored.idle();
  expect(opened).toEqual([41]);
  expect(published).toEqual(['reviewer brief for 41']);
});
