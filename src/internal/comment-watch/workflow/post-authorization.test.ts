import { afterEach, expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeJev } from '../fakes/fake-jev.test';
import { FakeT3 } from '../fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from '../fakes/fake-writer.test';
import { TEST_MODEL, withModel } from '../fakes/model-line.test';
import { watchHeld } from '../paths';
import { PROGRESS_EVERY_SECONDS } from '../progress';
import { handOver } from '../replies';
import { makeCommentWatch } from '../service';
import type { ICommentSource } from '../source/interface';
import { CHANNEL, FakeSlack, MENTION } from '../source/slack-channel/fake-slack.test';
import { THREAD_SHOWS_A_POST_AFTER_SECONDS, WatchStoreError } from '../store/interface';
import type { Worker, WorkerReport } from '../worker';
import { POST_WORKFLOW } from './post';
import { postOnce } from './post-once';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const result = '- I renamed the tab.';

type Update = 'check-in' | 'Blocked post';

async function approvedReply(harness = 'reviewer', update?: Update) {
  const folder = mkdtempSync(join(tmpdir(), 'post-authorization-'));
  const slack = new FakeSlack();
  const channels = [{ kind: 'slack-channel', channel: CHANNEL }] as const;
  const source: ICommentSource = slack.source(join(folder, 'tokens'), channels);
  const sources = [source];
  const jev = new FakeJev();
  let time = Date.now() / 1000;
  const now = () => time;
  const watch = await makeCommentWatch({
    folder, sources, told: new FakeT3(), tag: 'clanker', now, jev, writer: new FakeWriter(), writerModel: 'fake',
    handOverFeedback: refinementIntake(join(folder, 'refinement')).handOver,
    harness: { name: harness, home: folder, harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } } },
  });
  cleanup.push(async () => { await watch.stop(); rmSync(folder, { recursive: true, force: true }); });
  const { store } = watch;
  const id = await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none());
    slack.say({ text: MENTION + ' rename the tab' });
    const request = yield* source.newSince(Option.some(first.cursor));
    yield* source.reply(request.events[0]!.event, '🤖: **Plan**\n- I will rename the tab.');
    slack.reactors({ ts: slack.messages.at(-1)!.ts, name: '+1' }).add('UPERSON');
    const listing = yield* source.newSince(Option.some(request.cursor));
    const { key, target, kind } = listing.events[0]!.event;
    expect(kind).toBe('plan approved');
    yield* store.take({ source: source.id, listing, *classify() { return 'queued'; }, at: now() });
    const [queue] = yield* store.toDeliver();
    const delivery = yield* store.prepare({ queue: queue!, target, events: [key], sentBack: [], message: '', at: now() });
    yield* store.recordDispatch({ id: delivery.id, at: now(), exclusive: true });
    if (update !== undefined) {
      yield* store.recordTold({ id: delivery.id, at: now() });
      const worker: Worker = { attempt: 1, owner: 'owner', task: 'task', node: 'node', provider: 'provider', thread: 'child', run: 'first', state: 'running' };
      const report = { worker, firstRun: worker.run };
      const start = yield* store.reportWorker({ key, tag: 'clanker', report, at: now() });
      if (!('id' in start)) return yield* Effect.fail(new WatchStoreError({ reason: JSON.stringify(start) }));
      yield* store.recordPosted({ id: start.id, post: 'start', url: 'https://example.invalid/start', at: now() });
      if (update === 'check-in') {
        time += PROGRESS_EVERY_SECONDS;
        const request = yield* store.askForProgress({ key, now: now() });
        if (Option.isNone(request)) return yield* Effect.fail(new WatchStoreError({ reason: 'No check-in requested at the hour' }));
      }
      const words = '- Done: Tab renamed.\n- Remaining: I need a date format.';
      const draft: WorkerReport = update === 'check-in' ? { ...report, progress: words }
        : { ...report, worker: { ...worker, state: 'completed' }, blocked: words + '\n- Which format should I use?\n  - Keep ISO dates (recommended).\n  - Use local dates.' };
      const kept = yield* store.reportWorker({ key, tag: 'clanker', report: { ...draft, statedModel: Option.some(TEST_MODEL) }, at: now() });
      if (!('id' in kept)) return yield* Effect.fail(new WatchStoreError({ reason: JSON.stringify(kept) }));
      return kept.id;
    }
    if (harness === 't3') {
      // A worker can submit images, while a named harness only submits Markdown.
      const directory = join(watchHeld(folder), 'images', key, 'draft');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, 'tab.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      return yield* store.addPost({ key, purpose: 'reply', text: '🤖: ' + result, at: now(),
        images: [{ path: 'draft/tab.png', alt: 'The tab', after: 1 }] });
    }
    const draft = yield* handOver({ store, sources, tag: 'clanker', now })({ key, text: withModel(result), harnessDelivery: delivery.id });
    if (!('id' in draft)) throw new Error(JSON.stringify(draft));
    yield* store.recordTold({ id: delivery.id, at: now() });
    return draft.id;
  }));
  const publish = async () => {
    await watch.post();
    const deadline = Date.now() + 10_000;
    while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(POST_WORKFLOW))) {
      if (Date.now() > deadline) throw new Error('Post reply did not finish');
      await Bun.sleep(10);
    }
  };
  return {
    slack, jev, publish, source,
    edit() { slack.messages[0] = { ...slack.messages[0]!, text: 'Unrelated request' }; },
    settle() { time += THREAD_SHOWS_A_POST_AFTER_SECONDS + 1; },
    attempt: () => Effect.runPromise(postOnce({ sources, store, now })(id)),
    read: () => Effect.runPromise(Effect.gen(() => store.post({ id, now: now() }))),
  };
}

test.each<{ update: Update }>([{ update: 'check-in' }, { update: 'Blocked post' }])('Check style sends back a failed $update before publication', async ({ update }) => {
  const { slack, jev, publish, read } = await approvedReply('t3', update);
  jev.fragmentsIn.add('Tab renamed.');
  await publish();
  expect(jev.asked).toHaveLength(1);
  expect((await read()).style).toEqual({ verdict: 'sent back', reasons: ['Bullet 1 ("Tab renamed."): rewrite this fragment as a complete sentence'] });
  expect(slack.posts).toHaveLength(1);
});

test('editing the approved Slack request while the style judge runs prevents publication', async () => {
  const { slack, jev, publish, edit, read } = await approvedReply();
  const ask = jev.ask.bind(jev);
  jev.ask = function* (input) {
    yield* Effect.yieldNow;
    edit();
    return yield* ask(input);
  };
  await publish();
  expect(jev.asked).toEqual([result]);
  expect(slack.posts).toHaveLength(1);
  expect((await read()).refused).toContain('no longer valid');
}, 30_000);

test('an unavailable Slack authorization leaves a new send retryable', async () => {
  const { slack, attempt, read } = await approvedReply();
  slack.faults.push({ on: request => new URL(request.url).pathname === '/api/reactions.get', does: 'unreachable' });
  await expect(attempt()).rejects.toMatchObject({ _tag: 'OutsideServiceUnavailable' });
  expect(slack.posts).toHaveLength(1);
  expect(await read()).toMatchObject({ refused: null, mayHaveJustLanded: false });
  expect((await attempt()).outcome).toBe('posted');
  expect((await attempt()).outcome).toBe('already there');
  expect(slack.posts).toHaveLength(2);
});

test.each(['lost', 'unreachable'] as const)('after an edit, reconcile the previous Slack send before retrying (%s)', async fault => {
  const { slack, publish, settle, edit, read, attempt } = await approvedReply();
  slack.faults.push({ on: request => new URL(request.url).pathname === '/api/chat.postMessage', does: fault });
  await publish();
  expect((await read()).mayHaveJustLanded).toBeTrue();
  edit();
  settle();
  await publish();
  const post = await read();
  if (fault === 'lost') {
    expect(post.refused).toBeNull();
    expect(Option.getOrThrow(post.posted).url).toContain(slack.messages.at(-1)!.ts.replace('.', ''));
    expect((await attempt()).outcome).toBe('already there');
    expect(slack.posts).toHaveLength(2);
  } else {
    expect(post.refused).toContain('no longer valid');
    expect(slack.posts).toHaveLength(1);
  }
}, 30_000);

test('each prepared part needs fresh approval, and a retry keeps the first receipt', async () => {
  const { source, slack, attempt, settle } = await approvedReply();
  source.prepareReply = function* (event) {
    return {
      parts: ({ text, footer }) => [text, footer],
      *send(text) {
        const sent = yield* source.reply(event, text);
        if (slack.posts.length === 2) {
          slack.faults.push({ on: request => new URL(request.url).pathname === '/api/reactions.get', does: 'unreachable' });
        }
        return sent;
      },
    };
  };
  await expect(attempt()).rejects.toMatchObject({ _tag: 'OutsideServiceUnavailable' });
  expect(slack.posts).toHaveLength(2);
  const first = slack.messages.at(-1)!.ts;
  settle();
  expect((await attempt()).url).toContain(first.replace('.', ''));
  expect(slack.posts).toHaveLength(3);
  expect(slack.posts.filter(post => post.text.includes(result))).toHaveLength(1);
});

test('an edit during image upload prevents publication of the worker reply', async () => {
  const { source, slack, attempt, edit } = await approvedReply('t3');
  source.images = function* () {
    return { *upload() { edit(); return 'F123'; }, *verify() {} };
  };
  expect(await attempt()).toMatchObject({ outcome: 'refused', why: expect.stringContaining('no longer valid') });
  expect(slack.posts).toHaveLength(1);
});

test('a lost image reply is recovered after an edit without another upload or message', async () => {
  const { source, slack, attempt, edit, settle } = await approvedReply('t3');
  let uploads = 0;
  source.images = function* () {
    return { *upload() { uploads++; return 'F123'; }, *verify() {} };
  };
  slack.faults.push({ on: request => new URL(request.url).pathname === '/api/chat.postMessage', does: 'lost' });
  await expect(attempt()).rejects.toMatchObject({ _tag: 'OutsideServiceUnavailable' });
  const reply = slack.messages.at(-1)!.ts;
  edit();
  settle();
  const recovered = await attempt();
  expect(recovered.outcome).toBe('already there');
  expect(recovered.url).toContain(reply.replace('.', ''));
  expect((await attempt()).post).toBe(recovered.post);
  expect(uploads).toBe(1);
  expect(slack.posts.filter(post => post.text.includes(result))).toHaveLength(1);
  expect(slack.posts).toHaveLength(2); // The plan and the reply.
});
