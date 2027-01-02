import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeJev } from '../fakes/fake-jev.test';
import { FakeT3 } from '../fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from '../fakes/fake-writer.test';
import { withModel } from '../fakes/model-line.test';
import { watchHeld } from '../paths';
import { handOver } from '../replies';
import { makeCommentWatch } from '../service';
import { NO_NEW_SINCE_OPTIONS, type ICommentSource } from '../source/interface';
import { CHANNEL, FakeSlack, MENTION } from '../source/slack-channel/fake-slack.test';
import { ADD_POST_DEFAULTS, THREAD_SHOWS_A_POST_AFTER_SECONDS } from '../store/interface';
import { POST_WORKFLOW } from './post';
import { postOnce } from './post-once';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const result = '- I renamed the tab.';

async function approvedReply(harness = 'reviewer') {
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
    const first = yield* source.newSince(Option.none(), NO_NEW_SINCE_OPTIONS);
    slack.say({ text: MENTION + ' rename the tab' });
    const request = yield* source.newSince(Option.some(first.cursor), NO_NEW_SINCE_OPTIONS);
    yield* source.reply(Option.getOrThrow(EffectArray.head(request.events)).event, '🤖: **Plan**\n- I will rename the tab.', []);
    slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
    const listing = yield* source.newSince(Option.some(request.cursor), NO_NEW_SINCE_OPTIONS);
    const { key, target, kind } = Option.getOrThrow(EffectArray.head(listing.events)).event;
    expect(kind).toBe('plan approved');
    yield* store.take({ source: source.id, listing, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(), at: now() });
    const queue = Option.getOrThrow(EffectArray.head(yield* store.toDeliver()));
    const delivery = yield* store.prepare({ queue: Option.some(queue), target, events: [key], sentBack: [], message: '', at: now() });
    yield* store.recordDispatch({ id: delivery.id, at: now(), exclusive: true });
    if (harness === 't3') {
      // A worker can submit images, while a named harness only submits Markdown.
      const directory = join(watchHeld(folder), 'images', key, 'draft');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, 'tab.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      return yield* store.addPost({ ...ADD_POST_DEFAULTS, key, purpose: 'reply', text: '🤖: ' + result, at: now(),
        images: Option.some([{ path: 'draft/tab.png', alt: 'The tab', after: 1 }]) });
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
    edit() { slack.messages[0] = { ...Option.getOrThrow(EffectArray.head(slack.messages)), text: 'Unrelated request' }; },
    settle() { time += THREAD_SHOWS_A_POST_AFTER_SECONDS + 1; },
    attempt: () => Effect.runPromise(postOnce({ sources, store, now })(id)),
    read: () => Effect.runPromise(Effect.gen(() => store.post({ id, now: now() }))),
  };
}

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
  expect(Option.getOrThrow((await read()).refused)).toContain('no longer valid');
}, 30_000);

test('an unavailable Slack authorization leaves a new send retryable', async () => {
  const { slack, attempt, read } = await approvedReply();
  slack.faults.push({ on: request => new URL(request.url).pathname === '/api/reactions.get', does: 'unreachable' });
  await expect(attempt()).rejects.toMatchObject({ _tag: 'OutsideServiceUnavailable' });
  expect(slack.posts).toHaveLength(1);
  expect(await read()).toMatchObject({ refused: Option.none(), mayHaveJustLanded: false });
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
    expect(post.refused).toEqual(Option.none());
    expect(Option.getOrThrow(post.posted).url).toContain(Option.getOrThrow(EffectArray.last(slack.messages)).ts.replace('.', ''));
    expect((await attempt()).outcome).toBe('already there');
    expect(slack.posts).toHaveLength(2);
  } else {
    expect(Option.getOrThrow(post.refused)).toContain('no longer valid');
    expect(slack.posts).toHaveLength(1);
  }
}, 30_000);

test('each prepared part needs fresh approval, and a retry keeps the first receipt', async () => {
  const { source, slack, attempt, settle } = await approvedReply();
  Object.assign(source, {
    prepareReply: Option.some(function* (event: Parameters<ICommentSource['reply']>[0]) {
      return {
        parts: ({ text, footer }: { readonly text: string; readonly footer: string }) => [text, footer],
        *send(text: string) {
          const sent = yield* source.reply(event, text, []);
          if (slack.posts.length === 2) {
            slack.faults.push({ on: request => new URL(request.url).pathname === '/api/reactions.get', does: 'unreachable' });
          }
          return sent;
        },
      };
    }),
  });
  await expect(attempt()).rejects.toMatchObject({ _tag: 'OutsideServiceUnavailable' });
  expect(slack.posts).toHaveLength(2);
  const first = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  settle();
  expect((await attempt()).url).toContain(first.replace('.', ''));
  expect(slack.posts).toHaveLength(3);
  expect(slack.posts.filter(post => post.text.includes(result))).toHaveLength(1);
});

test('an edit during image upload prevents publication of the worker reply', async () => {
  const { source, slack, attempt, edit } = await approvedReply('t3');
  Object.assign(source, {
    images: Option.some(function* () {
      return { reference: Option.none(), *upload() { edit(); return 'F123'; }, *verify() {} };
    }),
  });
  expect(await attempt()).toMatchObject({ outcome: 'refused', why: expect.stringContaining('no longer valid') });
  expect(slack.posts).toHaveLength(1);
});

test('a lost image reply is recovered after an edit without another upload or message', async () => {
  const { source, slack, attempt, edit, settle } = await approvedReply('t3');
  let uploads = 0;
  Object.assign(source, {
    images: Option.some(function* () {
      return { reference: Option.none(), *upload() { uploads++; return 'F123'; }, *verify() {} };
    }),
  });
  slack.faults.push({ on: request => new URL(request.url).pathname === '/api/chat.postMessage', does: 'lost' });
  await expect(attempt()).rejects.toMatchObject({ _tag: 'OutsideServiceUnavailable' });
  const reply = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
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
