import { Database } from 'bun:sqlite';
import { expect, mock, spyOn, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IDispatcher } from '../comment-watch/dispatch/interface';
import { send } from '../comment-watch/dispatch/send';
import { channelDispatch } from '../comment-watch/dispatch/slack';
import { T3Dispatcher } from '../comment-watch/dispatch/t3';
import { FakeT3 } from '../comment-watch/fakes/fake-t3.test';
import { keyOf } from '../comment-watch/key';
import { planBlockId } from '../comment-watch/source/slack-channel/messages';
import { postOnce } from '../comment-watch/workflow/post-once';
import { heldIn } from '../comment-watch/held';
import { approvedReview } from '../comment-watch/service';
import { SlackApi, type Message } from '../comment-watch/source/slack-channel/api';
import { CHANNEL, FakeSlack, tokens } from '../comment-watch/source/slack-channel/fake-slack.test';
import { SqliteCommentStore } from '../comment-watch/store/impl';
import type { KnownEvent } from '../comment-watch/store/interface';
import type { Delivery } from '../comment-watch/t3';
import { makePrWatch } from './engine';
import type { GitHub, Pull } from './github';
import { delivery, reviewScans } from './service';
import { prSettings } from './settings';
import * as harness from './slack-harness';

const sources = [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL, project: 'project', harness: 'reviewer' }] as const;
const settings = prSettings({
  harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } },
  pullRequestWatch: { rules: [{
    id: 'direct', organization: 'acme', needsMyReview: true, onFirstRun: 'recordExisting',
    destination: 'reviews', brief: { skill: 'pr-brief', harness: 'reviewer' },
  }] },
}, { tag: 'clanker', sources });
const pulls: Pull[] = [41, 42, 43].map(number => ({
  id: 'P' + number, number, repository: 'acme/repo', title: 'Change ' + number,
  head: 'abc' + number, url: 'https://github.com/acme/repo/pull/' + number,
}));
const selected = pulls.slice(0, 2);
const gh: GitHub = {
  viewer: async () => 'alice', reviews: async () => pulls,
  lookup: async ref => pulls.find(p => p.number === ref.number) ?? null,
};
function seed(slack: FakeSlack) {
  const root = slack.say({ text: '<@UAGENT> open review threads for #41 and #42' });
  const text = '🤖: **Plan**\n- Open review threads for rule direct: ' + selected.map(p => p.url).join(' ');
  const message = slack.say({
    thread_ts: root, text, user: 'UAGENT', bot_id: 'BAGENT',
    blocks: [{ type: 'section', block_id: planBlockId({ project: 'project', request: root, text }), text: { type: 'plain_text', text } }],
  });
  slack.reactors({ ts: message, name: '+1' }).add('UPERSON');
  const approved = keyOf({ of: 'slack-plan', id: text });
  return {
    key: 'approved', kind: 'plan approved', post: 'plan', target: { kind: 'project', id: 'project' },
    ref: JSON.stringify({ team: 'TONE', channel: CHANNEL, root, message, bot: 'UAGENT', project: 'project', approved }),
    url: 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + message.replace('.', ''), text,
    opening: null, acknowledgementLine: null, title: 'Review', where: null, conversation: null,
  } as const;
}
const run = <A, E>(fn: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(fn));

function start(home: string, slack: FakeSlack, crashAtRoot?: () => void, github = gh) {
  const db = new Database(join(home, 'comments.db'), { create: true });
  const store = new SqliteCommentStore(db, heldIn(home), { *assignmentOf() { return 'slack:reviewer' as const; } });
  const activeSources = [slack.source(join(home, 'tokens'), 'project', sources)];
  const invoke = spyOn(harness, 'runSlackHarness').mockImplementation(async ({ prompt }) => {
    const pr = selected.find(p => prompt.includes(p.url) && prompt.includes(p.head));
    if (!pr) throw new Error('Unexpected harness request');
    return 'Brief for change ' + pr.number;
  });
  const channel = channelDispatch({ home, folder: home, sources, activeSources, harnesses: settings.harnesses });
  const router = new T3Dispatcher(new FakeT3());
  const routed = spyOn(router, 'dispatch');
  const variants = new Map<string, IDispatcher>([['t3', router], ...channel.variants.map(({ name, route }) => [name, route] as const)]);
  const transport = mock(() => { throw new Error('Unexpected PR Watch call to Comment Router'); });
  let clock = 0;
  const api = new SlackApi({ client: slack.client(), tokens, now: () => clock += 5000 });
  const io = delivery({ home, settings, transport: { send: transport }, slack: api });
  const reviews = reviewScans(settings);
  const prs = makePrWatch({
    home, ...settings.watch, ...io, onScan: reviews.onScan,
    openThread: reviews.trackThreads(async job => {
      if (!crashAtRoot) return io.openThread(job);
      // Slack accepts one root. Neither job gets a timestamp back before process loss.
      if (job.pr.number === selected[0]!.number) {
        await io.openThread(job);
        crashAtRoot();
      }
      return new Promise<string>(() => {});
    }),
  }, github);
  const enqueue = mock(prs.enqueueReviews);
  reviews.onReady(enqueue);
  const reviewAction = mock((event: KnownEvent) => approvedReview(store, reviews, event));
  const dispatch = send({
    store, sources: activeSources, tag: 'clanker', now: () => 12, reviewAction,
    routes: { variants, unavailable: new Map() },
  });
  const attempt = async (request: Delivery) => {
    const events = await run(() => store.deliveryEvents(request.id));
    return Effect.runPromise(dispatch(request, events, () => {}));
  };
  const noRouter = () => {
    expect(routed).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  };
  const stop = () => {
    prs.stop();
    channel.stop();
    db.close();
    invoke.mockRestore();
    routed.mockRestore();
  };
  const post = postOnce({ store, sources: activeSources, now: () => 15 });
  return { prs, store, attempt, reviewAction, enqueue, invoke, noRouter, stop, post };
}

const crashExit = 73;
if (import.meta.main && process.argv[2] === '--crash-at-root') {
  const home = process.argv[3]!;
  const slack = new FakeSlack();
  const approval = seed(slack);
  const accepted = Promise.withResolvers<void>();
  const first = start(home, slack, accepted.resolve);
  await first.prs.poll();
  await first.prs.idle();
  expect(slack.posts).toHaveLength(0);
  const request = await run(function* () {
    yield* first.store.take({ source: 'slack', at: 10, classify: () => 'queued', listing: {
      cursor: '1', notes: [], watched: [], settles: [], events: [{ before: false, conversation: approval.ref, event: approval }],
    } });
    const [queue] = yield* first.store.toDeliver();
    return yield* first.store.prepare({ queue: queue!, target: approval.target, events: [approval.key], sentBack: [], message: '', at: 11 });
  });
  await Promise.race([
    accepted.promise,
    first.attempt(request).then(outcome => {
      expect(outcome).toBe('waiting');
      return accepted.promise;
    }),
  ]);
  expect(first.reviewAction).toHaveBeenCalledTimes(1);
  expect(first.enqueue.mock.calls).toEqual([['direct', selected.map(p => p.url), approval.url]]);
  expect(first.invoke).not.toHaveBeenCalled();
  first.noRouter();
  expect(slack.posts).toHaveLength(1);
  expect(slack.posts[0]!.channel).toBe(CHANNEL);
  writeFileSync(join(home, 'root.json'), JSON.stringify(slack.messages.at(-1)));
  process.exit(crashExit);
} else {
  test.each([{ revoked: false }, { revoked: true }])('recover Slack roots after a crash before the first timestamp was saved (revoked = $revoked)', async ({ revoked }) => {
    const home = mkdtempSync(join(tmpdir(), 'approval-crash-'));
    let restarted: ReturnType<typeof start> | undefined;
    try {
      const child = Bun.spawnSync([process.execPath, import.meta.path, '--crash-at-root', home], { timeout: 10_000 });
      expect(child.exitCode, child.stderr.toString()).toBe(crashExit);
      // Only fake Slack's history and the real on-disk stores survive the crash.
      const slack = new FakeSlack();
      const approval = seed(slack);
      const { ts, ...root }: Message = await Bun.file(join(home, 'root.json')).json();
      expect(slack.say(root)).toBe(ts);
      let eligible = !revoked;
      restarted = start(home, slack, undefined, { ...gh, reviews: async () => eligible ? pulls : [] });
      const { store, prs, attempt, reviewAction, enqueue, invoke, noRouter } = restarted;
      const [queue] = await run(() => store.toDeliver());
      const request = Option.getOrThrow(await run(() => store.untold(queue!)));
      const claim = Option.getOrThrow(await run(() => store.dispatch.original(request.id)));
      expect(claim).toMatchObject({ key: approval.key, assignment: 'slack:reviewer', dispatched: 12, answered: null });

      // PR Watch resumes both jobs from its own ledger. Tell rechecks just this pending selection.
      await prs.poll();
      await prs.idle();
      expect(await attempt(request)).toBe('accepted');
      expect(await attempt(request)).toBe('accepted');
      expect(reviewAction).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls).toEqual([['direct', selected.map(p => p.url), approval.url]]);
      await run(() => store.recordTold({ id: request.id, at: 13 }));
      const posts = await run(() => store.toPost(14));
      expect(posts).toHaveLength(1);
      const post = restarted.post(posts[0]!);
      expect((await Effect.runPromise(post)).outcome).toBe('posted');
      expect((await Effect.runPromise(post)).outcome).toBe('already there');
      expect(store.isAnswered(approval.key)).toBe(true);
      await prs.poll();
      await prs.idle();
      noRouter();
      const replies = slack.posts.filter(p => p.thread_ts === slack.messages[0]!.ts);
      expect(replies).toHaveLength(1);
      expect(replies[0]!.text).not.toContain(pulls[2]!.url);
      expect(slack.posts.every(p => p.channel === CHANNEL)).toBe(true);
      if (revoked) {
        expect(invoke).not.toHaveBeenCalled();
        expect(replies[0]!.text).toContain('/archives/' + CHANNEL + '/p' + ts.replace('.', ''));
        expect(replies[0]!.text).toContain(selected[1]!.url + ') was queued, but it no longer matches');
        expect(slack.posts).toHaveLength(1);
        eligible = true;
        await prs.poll();
        await prs.idle();
        expect(slack.posts.every(p => p.thread_ts)).toBe(true);
        return;
      }
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(slack.messages).toHaveLength(7);
      const roots = slack.messages.slice(2).filter(m => !m.thread_ts);
      expect(roots).toHaveLength(2);
      expect(new Set(roots.map(m => m.ts)).size).toBe(2);
      for (const { url, number } of selected) {
        const thread = roots.find(m => m.text?.includes(url))!;
        expect(thread).toBeDefined();
        const link = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + thread.ts.replace('.', '');
        expect(replies[0]!.text).toContain(`[acme/repo#${number}](${url}) has a [review thread](${link})`);
        expect(slack.messages.filter(m => m.thread_ts === thread.ts).map(m => m.text)).toEqual(['Brief for change ' + number]);
      }
    } finally {
      restarted?.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);
}
