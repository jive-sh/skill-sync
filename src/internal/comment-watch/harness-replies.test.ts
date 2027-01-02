import { afterEach, expect, spyOn, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeJev } from './fakes/fake-jev.test';
import { FakeT3 } from './fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from './fakes/fake-writer.test';
import { withModel } from './fakes/model-line.test';
import { authorizeHarnessResult, handOver } from './replies';
import { makeCommentWatch } from './service';
import { ADD_POST_DEFAULTS } from './store/interface';
import { CHANNEL, FakeSlack, MENTION } from './source/slack-channel/fake-slack.test';
import { POST_WORKFLOW } from './workflow/post';

const run = <A, E>(f: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(f));
const result = '- I renamed the tab.';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** Prepare the original delivery and let each test decide when to claim or withdraw it. */
async function fixture(harness = 'reviewer', vote = '+1', t3Project?: string) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-result-'));
  const slack = new FakeSlack();
  const channels = [{ kind: 'slack-channel', channel: CHANNEL }] as const;
  const source = slack.source(path.join(folder, 'tokens'), channels);
  const sources = [source];
  const told = new FakeT3();
  const jev = new FakeJev();
  const now = () => Date.now() / 1000;
  const watch = await makeCommentWatch({
    folder, sources, told, tag: 'clanker', now, jev, writer: new FakeWriter(), writerModel: 'fake',
    handOverFeedback: refinementIntake(path.join(folder, 'refinement')).handOver,
    harness: { name: harness, home: folder, harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } } }, t3Project,
  });
  cleanup.push(async () => { await watch.stop(); fs.rmSync(folder, { recursive: true, force: true }); });
  const { store } = watch;
  const first = await run(() => source.newSince(Option.none()));
  const root = slack.say({ text: MENTION + ' rename the tab' });
  const request = await run(() => source.newSince(Option.some(first.cursor)));
  await run(() => source.reply(Option.getOrThrow(EffectArray.head(request.events)).event, '🤖: **Plan**\n- I will rename the tab.'));
  slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: vote }).add('UPERSON');
  const listing = await run(() => source.newSince(Option.some(request.cursor)));
  const event = Option.getOrThrow(EffectArray.head(listing.events)).event;
  expect(event.kind).toBe(vote === '+1' ? 'plan approved' : 'plan rejected');
  const { key, target } = event;
  await run(() => store.take({ source: source.id, listing, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(), at: now() }));
  const queue = Option.getOrThrow(EffectArray.head(await run(() => store.toDeliver())));
  const prepare = (post?: string) => run(() => store.prepare({
    queue: Option.some(queue), target, events: post ? [] : [key], sentBack: post ? [post] : [], message: '', at: now(),
  }));
  const { id } = await prepare();
  const claim = (delivery = id) => run(() => store.recordDispatch({ id: delivery, at: now(), exclusive: true }));
  const give = (text = result, delivery = id) => Effect.runPromise(handOver({ store, sources, tag: 'clanker', now })({ key, text: withModel(text), harnessDelivery: delivery }));
  const post = async () => {
    await watch.post();
    const deadline = Date.now() + 10_000;
    while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(POST_WORKFLOW))) {
      if (Date.now() > deadline) throw new Error('Post reply did not finish');
      await Bun.sleep(10);
    }
  };
  return { slack, store, watch, told, jev, now, key, root, queue, id, claim, prepare, give, post };
}

test('only a claimed, matching, still authorized delivery can submit a named approval result', async () => {
  const { key, watch, store, give, claim, id, now } = await fixture();
  expect(await give()).toHaveProperty('refused');
  await claim();
  expect(await give(result, 'unknown')).toHaveProperty('refused');
  expect(await watch.reply({ key, text: result })).toHaveProperty('refused');
  expect(await watch.reply({ key, text: '{"attempt":1,"task":{},"thread":{}}' })).toEqual({ refused: expect.stringContaining('assigned Slack harness') });
  expect(await Effect.runPromise(handOver({ store, sources: [], tag: 'clanker', now })({ key, text: result, harnessDelivery: id }))).toHaveProperty('refused');
  for (const text of [
    'Done.', '**Plan**\n- I will rename it.', '- One. Two. Three.',
    JSON.stringify({ text: result, threadTitle: 'New title' }),
    JSON.stringify({ parts: [{ text: result }, { path: 'private.png', alt: 'Picture' }] }),
  ]) expect(await give(text)).toHaveProperty('refused');
  expect(await run(() => store.toPost(now()))).toEqual([]);
  await run(() => store.withdraw({ id, keys: [key], whole: true, at: now() }));
  expect(await give()).toHaveProperty('refused');
  expect(await run(() => store.toPost(now()))).toEqual([]);
});

test('a source whose listing confirms what it covers accepts a named result only while it does', async () => {
  const { store, key } = await fixture();
  const slack = Option.getOrThrow(await run(() => store.event(key)));
  const discord = { ...slack, source: 'discord' };
  const source = { id: 'discord', authorize: Option.none(), awaitsListing: () => false };
  expect(Result.isSuccess(await Effect.runPromise(Effect.result(authorizeHarnessResult(Option.some(source), discord))))).toBe(true);
  await expect(Effect.runPromise(authorizeHarnessResult(Option.some({ ...source, awaitsListing: () => true }), discord)))
    .rejects.toMatchObject({ _tag: 'ServiceUnavailable' });
  await expect(Effect.runPromise(authorizeHarnessResult(Option.some({ ...source, id: 'slack' }), discord)))
    .rejects.toMatchObject({ _tag: 'Refused' });
});

test('the claimed run must match both the approval key and the assigned harness', async () => {
  const { store, id, claim, give, now } = await fixture();
  await claim();
  const original = Option.getOrThrow(await run(() => store.dispatch.original(id)));
  const read = spyOn(store.dispatch, 'original');
  try {
    for (const mismatch of [{ key: 'other' }, { assignment: 'slack:other' }, { assignment: 't3' }] as const) {
      read.mockImplementationOnce(function* () { return Option.some({ ...original, ...mismatch }); });
      expect(await give()).toHaveProperty('refused');
    }
    expect(await run(() => store.toPost(now()))).toEqual([]);
  } finally { read.mockRestore(); }
});

test('a failed style check returns to the same named approval and only its corrected Markdown posts', async () => {
  const { key, slack, store, told, jev, root, queue, id, claim, give, prepare, post, now } = await fixture();
  await claim();
  jev.fragmentsIn.add('Tab renamed.');
  const draft = await give('- Tab renamed.');
  if (!('id' in draft)) throw new Error(JSON.stringify(draft));
  await run(() => store.recordTold({ id, at: now() }));
  await post();
  expect(slack.posts).toHaveLength(1);
  expect(await run(() => store.toDeliver())).toEqual([queue]);
  expect(await run(() => store.sentBack(queue))).toMatchObject([{ post: draft.id, draft: '🤖: - Tab renamed.', event: { key } }]);
  const correction = await prepare(draft.id);
  await claim(correction.id);
  expect(await give()).toHaveProperty('refused');
  expect(await give(result, correction.id)).toHaveProperty('id');
  await run(() => store.recordTold({ id: correction.id, at: now() }));
  await post();
  await post();
  expect(jev.asked).toEqual(['- Tab renamed.', result]);
  expect(slack.posts).toHaveLength(2);
  const reply = Option.getOrThrow(EffectArray.get(slack.posts, 1));
  expect(reply.thread_ts).toBe(root);
  expect(reply.text).toContain(result);
  expect(reply.text).toContain('slack:reviewer');
  expect(await run(() => store.toDeliver())).toEqual([]);
  expect(told.posts).toEqual([]);
}, 30_000);

test('an approval revoked after handover never reaches the style judge or posts', async () => {
  const { claim, give, slack, store, jev, now, post } = await fixture();
  await claim();
  const draft = await give();
  if (!('id' in draft)) throw new Error(JSON.stringify(draft));
  slack.messages[0] = { ...Option.getOrThrow(EffectArray.head(slack.messages)), text: 'Unrelated request' };
  await post();
  expect(Option.isSome((await run(() => store.post({ id: draft.id, now: now() }))).refused)).toBe(true);
  expect(jev.asked).toEqual([]);
  expect(slack.posts).toHaveLength(1);
}, 30_000);

test('a named rejection never accepts a reply, even with a dispatch claim', async () => {
  const { claim, give, store, now, key, queue, post, jev, slack } = await fixture('reviewer', '-1');
  await claim();
  expect(await give()).toEqual({ refused: expect.stringContaining('plan was rejected') });
  expect(await run(() => store.toPost(now()))).toEqual([]);
  // A previously queued draft cannot turn a rejection into a post or a request to rewrite it.
  const stale = await run(() => store.addPost({ ...ADD_POST_DEFAULTS, key, text: '🤖: - Stale.', purpose: 'reply', at: now() }));
  await run(() => store.recordStyle({ id: stale, style: { verdict: 'sent back', reasons: ['unclear'] }, at: now() }));
  expect(await run(() => store.sentBack(queue))).toEqual([]);
  await run(() => store.addPost({ ...ADD_POST_DEFAULTS, key, text: '🤖: - Another draft.', purpose: 'reply', at: now() }));
  await post();
  expect(jev.asked).toEqual([]);
  expect(slack.posts).toHaveLength(1);
});

test('a delivery ID cannot turn a T3 approval into a Markdown reply', async () => {
  const { claim, give, watch, key } = await fixture('t3', '+1', 'project');
  await claim();
  expect(await give()).toHaveProperty('refused');
  expect(await watch.reply({ key, text: result })).toEqual({ refused: expect.stringContaining('structured task') });
});

test('a worker report is refused where the settings define no T3 harness to hold the worker', async () => {
  const { claim, watch, key } = await fixture('t3');
  await claim();
  expect(await watch.reply({ key, text: '{"attempt":1,"task":{},"thread":{}}' })).toEqual({ refused: expect.stringContaining('no harness of kind "t3"') });
});
