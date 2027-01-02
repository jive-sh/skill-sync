import { afterAll, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { CHANNEL, FakeSlack, MENTION } from './fake-slack.test';
import { NO_NEW_SINCE_OPTIONS, type HistoryWindow } from '../interface';

const folder = path.join(import.meta.dir, '../../../../../.synctest', 'slack-sweep-' + crypto.randomUUID());
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));
const run = <A, E>(fn: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(fn));
const plan = '🤖: **Plan**\n- I will check the build.';
const fixture = () => {
  const slack = new FakeSlack();
  const file = path.join(folder, crypto.randomUUID());
  let source = slack.source(file);
  let cursor = Option.none<string>();
  const scan = async (known?: HistoryWindow['known']) => {
    const current = await run(() => source.newSince(cursor, {
      ...NO_NEW_SINCE_OPTIONS,
      history: known ? Option.some({ known, since: 0, dueBefore: 0, now: 0 }) : Option.none(),
    }));
    cursor = Option.some(current.cursor);
    return current;
  };
  return { slack, scan, source, restart: () => { source = slack.source(file); } };
};
const conversation = (root: string) => 'TONE/' + CHANNEL + '/' + root;

test('a stale receipt visible after cleanup is checked again without replaying the request', async () => {
  const { slack, source, scan } = fixture();
  await scan();
  const ts = slack.say({ text: MENTION + ' root' });
  const request = Option.getOrThrow(EffectArray.head((await scan()).events)).event;
  await run(() => source.reply(request, '🤖: - I checked the build.'));
  const clear = () => run(() => source.showReceived({
    *desired(key) { return key === request.key ? 'clear' : 'ignore'; },
    requested: () => function* () { throw new Error('an answered request must never get another receipt'); },
  }));
  await clear();
  await scan(function* () { return true; });
  const reactors = slack.reactors({ ts, name: 'eyes' });
  reactors.add('UAGENT');
  reactors.add('UOTHER');
  slack.messages[0] = { ...Option.getOrThrow(EffectArray.head(slack.messages)), reactions: [{ name: 'eyes', users: [...reactors] }] };
  expect((await scan(function* () { return true; })).events).toEqual([]);
  expect((await clear()).changed).toBe(1);
  expect([...reactors]).toEqual(['UOTHER']);
});

test('a scheduled scan observes every page and unchanged thread, including a late vote past the first eight', async () => {
  const { slack, source, scan, restart } = fixture();
  const old = slack.say({ text: 'Before this watch.' });
  slack.say({ thread_ts: old, text: MENTION + ' old mention' });
  for (let i = 0; i < 6; i++) slack.say({ text: 'Standalone ' + i });
  const baseline = await scan();
  expect(baseline.events).toEqual([]);
  expect(baseline.threads).toHaveLength(7);
  const roots = Array.from({ length: 11 }, (_, i) => slack.say({ text: MENTION + ' request ' + i }));
  const requests = await scan();
  expect(requests.events).toHaveLength(11);
  const request = Option.getOrThrow(EffectArray.last(requests.events)).event;
  const target = Option.getOrThrow(EffectArray.last(roots));
  const reply = await run(() => source.reply(request, plan));
  const ts = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  slack.say({ thread_ts: target, user: 'UOTHER', text: 'A comment.' });
  slack.say({ thread_ts: target, user: 'UROBOT', bot_id: 'BOTHER', text: 'Another bot.' });
  expect((await scan()).events).toEqual([]);
  restart();
  slack.reactors({ ts, name: '+1' }).add('UPERSON');
  slack.requests.length = 0;
  const voted = await scan();
  expect(voted.events.map(e => e.event.kind)).toEqual(['plan approved']);
  const approvalKey = Option.getOrThrow(EffectArray.head(voted.events)).event.key;
  const urls = slack.requests.map(r => new URL(r.url));
  expect(urls.filter(url => url.pathname.endsWith('/conversations.history'))).toHaveLength(9);
  expect(new Set(urls.filter(url => url.pathname.endsWith('/conversations.replies')).map(url => url.searchParams.get('ts'))))
    .toEqual(new Set([old, ...roots]));
  const saved = Option.getOrThrow(EffectArray.findFirst(voted.threads, t => t.conversation === conversation(target)));
  const expected = await run(() => source.thread(request));
  expect(saved.posts).toEqual(expected.map(p => p.post === reply.post ? { ...p, approvalKey: Option.some(approvalKey) } : p));
  const repeated = await scan();
  expect(repeated.events).toEqual([]);
  expect(repeated.threads.find(t => t.conversation === conversation(target))).toEqual(saved);
  slack.reactors({ ts, name: '+1' }).clear();
  expect((await scan()).threads.flatMap(t => t.posts.filter(p => Option.isSome(p.approvalKey)))).toEqual([]);
  slack.say({ thread_ts: old, text: MENTION + ' new mention' });
  expect((await scan()).events.map(e => e.event.text)).toEqual(['@clanker new mention']);
});

test('a scheduled scan recovers only missing, unanswered requests from within the watch boundary', async () => {
  const { slack, scan, source, restart } = fixture();
  slack.say({ text: MENTION + ' historical' });
  await scan();
  const root = slack.say({ text: MENTION + ' root' });
  const initial = await scan();
  await run(() => source.reply(Option.getOrThrow(EffectArray.head(initial.events)).event, '🤖: - I checked the build.'));
  slack.say({ text: MENTION + ' edited', edited: { ts: root } });
  slack.say({ thread_ts: root, text: MENTION + ' dropped reply' });
  slack.say({ text: MENTION + ' dropped root' });
  const keys = (await scan()).events.map(e => e.event.key);
  restart();
  const recovered = await scan(function* () { return false; });
  expect(recovered.events.map(e => e.event.text).sort()).toEqual(['@clanker dropped reply', '@clanker dropped root']);
  expect((await scan(function* (key) { return keys.includes(key); })).events).toEqual([]);
});

test('typed approval stays attached to its plan only until superseded, edited, or rejected', async () => {
  const { slack, source, scan } = fixture();
  await scan();
  const root = slack.say({ text: MENTION + ' test' });
  const request = Option.getOrThrow(EffectArray.head((await scan()).events)).event;
  await run(() => source.reply(request, plan));
  slack.say({ thread_ts: root, text: 'clanker APPROVED' });
  const approved = await scan();
  const keys = async () => (await scan()).threads.flatMap(t => t.posts.flatMap(p => Option.isSome(p.approvalKey) ? [p.approvalKey.value] : []));
  expect(await keys()).toEqual([Option.getOrThrow(EffectArray.head(approved.events)).event.key]);
  await run(() => source.reply(request, plan + ' I will also check CI.'));
  expect(await keys()).toEqual([]);
  const ts = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  slack.reactors({ ts, name: '+1' }).add('UPERSON');
  slack.reactors({ ts, name: '-1' }).add('UOTHER');
  expect(await keys()).toEqual([]);
  slack.reactors({ ts, name: '-1' }).clear();
  expect(await keys()).toEqual([]);
  await run(() => source.reply(request, plan));
  const message = Option.getOrThrow(EffectArray.last(slack.messages));
  slack.reactors({ ts: message.ts, name: '+1' }).add('UPERSON');
  expect(await keys()).toHaveLength(1);
  slack.messages[slack.messages.length - 1] = { ...message, edited: { ts: message.ts } };
  expect(await keys()).toEqual([]);
});

test('a tracked thread missing from channel history is still read and a refused read leaves no partial snapshot', async () => {
  const { slack, source, scan } = fixture();
  await scan();
  const root = slack.say({ text: MENTION + ' check' });
  const request = Option.getOrThrow(EffectArray.head((await scan()).events)).event;
  await run(() => source.reply(request, plan));
  slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
  slack.faults.push({
    on: r => r.url.includes('conversations.replies'),
    does: { answer: () => Response.json({ ok: false, error: 'missing_scope' }) },
  });
  const refused = await scan();
  expect(refused.events).toEqual([]);
  expect(refused.threads).toEqual([]);
  slack.faults.push({
    on: r => r.url.includes('conversations.history'),
    does: { answer: () => Response.json({ ok: true, messages: [] }) },
  });
  const retry = await scan();
  expect(retry.threads.map(t => t.conversation)).toEqual([conversation(root)]);
  expect(retry.events.map(e => e.event.kind)).toEqual(['plan approved']);
});
