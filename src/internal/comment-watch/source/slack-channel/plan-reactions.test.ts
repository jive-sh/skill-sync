import { afterAll, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { DELAY_NOTICE, EYES_REPLY } from '../../protocol';
import { firstBlockId } from '../../../slack/api';
import { FakeSlack, MENTION } from './fake-slack.test';

const folder = path.join(import.meta.dir, '../../../../../.synctest', 'slack-plans-' + crypto.randomUUID());
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));
const run = <A, E>(effect: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(effect));
const plan = '🤖: **Plan**\n- I will rename the tab.';
const done = '🤖: - Done in https://example.com/commit/123. I renamed it.';

const proposed = async () => {
  const slack = new FakeSlack();
  const file = path.join(folder, crypto.randomUUID());
  let source = slack.source(file);
  let cursor = Option.none<string>();
  const list = async () => {
    const listing = await run(() => source.newSince(cursor));
    cursor = Option.some(listing.cursor);
    return listing;
  };
  const read = async () => (await list()).events.map(item => item.event);
  await read();
  const root = slack.say({ text: MENTION + ' rename the tab' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  const post = async (text: string) => {
    await run(() => source.reply(request, text));
    return Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  };
  const ts = await post(plan);
  const reply = (text: string, user = 'UPERSON') => slack.say({ thread_ts: root, text, user });
  const vote = (name = '+1', at = ts) => slack.reactors({ ts: at, name });
  return { slack, source, list, read, post, reply, vote, restart: () => { source = slack.source(file); } };
};

test.each([EYES_REPLY, '...', '🤖: ' + DELAY_NOTICE])('a typed approval past %s beats a simultaneous veto and does not replay', async receipt => {
  const { read, post, reply, vote, restart } = await proposed();
  await post(receipt);
  reply('clanker APPROVED', 'UOTHER');
  reply(MENTION + ' :+1::skin-tone-2:');
  vote('-1').add('UOTHER');
  expect(await read()).toMatchObject([{ kind: 'plan approved', text: plan }]);
  restart();
  expect(await read()).toEqual([]);
});

test.each(['🤖: **Blocked**\n- Which name?', done])('a tagged answer after %s does not refine the approved plan', async update => {
  const { read, post, reply, vote, restart } = await proposed();
  vote().add('UPERSON');
  expect(await read()).toMatchObject([{ kind: 'plan approved' }]);
  vote().clear();
  await post(update);
  restart();
  reply(MENTION + ' Use Totals.');
  const events = await read();
  expect(events).toMatchObject([{ kind: 'comment', text: '@clanker Use Totals.' }]);
  expect(Option.fromUndefinedOr(Option.getOrThrow(EffectArray.head(events)).pendingPlan)).toEqual(Option.none());
});

test('a veto also decides the plan for feedback in the same read and later reads', async () => {
  const { read, reply, vote, restart } = await proposed();
  vote().add('UPERSON');
  vote('thumbsdown::skin-tone-4').add('UOTHER');
  reply(MENTION + ' Another question.');
  const events = await read();
  expect(events.map(e => e.kind)).toEqual(['comment', 'plan rejected']);
  expect(Option.fromUndefinedOr(Option.getOrThrow(EffectArray.head(events)).pendingPlan)).toEqual(Option.none());
  restart();
  vote('thumbsdown::skin-tone-4').clear();
  reply(MENTION + ' One more.');
  const later = await read();
  expect(later.map(e => e.kind)).toEqual(['comment']);
  expect(Option.fromUndefinedOr(Option.getOrThrow(EffectArray.head(later)).pendingPlan)).toEqual(Option.none());
});

test.each(['reaction', 'typed'])('deleting the newer plan cannot revive an older one by %s', async via => {
  const { slack, read, post, reply, vote, restart } = await proposed();
  await post(plan + ' Then move it.');
  expect(await read()).toEqual([]);
  slack.messages.pop();
  restart();
  if (via === 'typed') reply('clanker APPROVED');
  else vote().add('UPERSON');
  expect(await read()).toEqual([]);
  reply(MENTION + ' What next?');
  const later = await read();
  expect(later).toMatchObject([{ kind: 'comment' }]);
  expect(Option.fromUndefinedOr(Option.getOrThrow(EffectArray.head(later)).pendingPlan)).toEqual(Option.none());
});

test('a changed plan cannot authorize work or capture feedback for the old wording', async () => {
  const { slack, read, reply, vote } = await proposed();
  const sent = Option.getOrThrow(Option.fromUndefinedOr(slack.messages.pop()));
  slack.messages.push({ ...sent, blocks: [{ type: 'section', block_id: Option.getOrThrow(firstBlockId(sent)),
    text: { type: 'plain_text', text: plan + ' And move it.' } }] });
  vote().add('UPERSON');
  reply('clanker APPROVED');
  reply(MENTION + ' A separate request.');
  const events = await read();
  expect(events).toMatchObject([{ kind: 'comment', text: '@clanker A separate request.' }]);
  expect(Option.fromUndefinedOr(Option.getOrThrow(EffectArray.head(events)).pendingPlan)).toEqual(Option.none());
});

test('an edited approval cannot displace a human veto', async () => {
  const { slack, read, reply, vote } = await proposed();
  reply('clanker APPROVED');
  const sent = Option.getOrThrow(Option.fromUndefinedOr(slack.messages.pop()));
  slack.messages.push({ ...sent, edited: { user: sent.user, ts: sent.ts } });
  vote('-1').add('UOTHER');
  expect(await read()).toMatchObject([{ kind: 'plan rejected' }]);
});

test('a reaction rejection after Done still allows settlement after restart and a late approval', async () => {
  const { list, read, post, reply, vote, restart } = await proposed();
  reply('clanker APPROVED');
  await read();
  await post(done);
  const later = await post(plan + ' Again.');
  vote('-1', later).add('UOTHER');
  expect(await read()).toMatchObject([{ kind: 'plan rejected' }]);
  restart();
  vote('-1', later).clear();
  reply('clanker APPROVED');
  reply('clanker COMPLETE');
  const replay = await list();
  expect(replay.events).toEqual([]);
  expect(replay.settles).toMatchObject([{ said: 'clanker COMPLETE' }]);
});

test('editing the request after the proposal requires a fresh plan', async () => {
  const { slack, read, reply, vote, post } = await proposed();
  const root = Option.getOrThrow(EffectArray.head(slack.messages));
  slack.messages[0] = { ...root, text: MENTION + ' move it instead', edited: { ts: reply('clarification') } };
  vote().add('UPERSON');
  reply('clanker APPROVED');
  expect(await read()).toEqual([]);
  await post(plan + ' And move it.');
  reply('clanker APPROVED');
  expect(await read()).toMatchObject([{ kind: 'plan approved', text: plan + ' And move it.' }]);
});

test.each(['edit', 'delete', 'remove request'])('an approval is rechecked before dispatch after %s', async change => {
  const { slack, source, read, vote } = await proposed();
  vote().add('UPERSON');
  const approval = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => Option.getOrThrow(source.authorize)(approval));
  if (change === 'delete') slack.messages.pop();
  else if (change === 'remove request') slack.messages.shift();
  else slack.messages[1] = { ...Option.getOrThrow(EffectArray.get(slack.messages, 1)), edited: { user: 'UAGENT' } };
  const result = await Effect.runPromise(Effect.result(Effect.gen(() => Option.getOrThrow(source.authorize)(approval))));
  expect(Result.isFailure(result) && result.failure._tag).toBe('Refused');
});
