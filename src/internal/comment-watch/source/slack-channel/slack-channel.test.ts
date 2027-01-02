import { afterAll, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { changeSettings, readSettings } from '../../settings';
import { watchedPlace, watchingLines } from '../../watched';
import { afterRead } from '../../watching';
import { replaceSlackTokens, slackBotOf } from '../../../slack/bot';
import { readSlackTokens, saveSlackTokens } from '../../../slack/credentials';
import { CHANNEL, FakeSlack, MENTION, tokens } from './fake-slack.test';
import { slackChannelKind } from './kind';
import { slackTokenFile } from '../../../slack/app';
import { isSlackChannel, slackChannelOfLink } from './settings';
import { emojiOf, humanMessage, planRequest, requestPredatesPlan } from './messages';
import { KEPT_OPEN } from '../kept-open';
import { NO_NEW_SINCE_OPTIONS, type SettleSignal } from '../interface';
import { RESOLVING } from '../../protocol';
import type { SlackChannelSource } from './impl';

const NULL = Option.getOrNull(Option.none());
const root = path.join(import.meta.dir, '../../../../../.synctest', 'slack-' + crypto.randomUUID());
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const run = <A, E>(effect: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(effect));
const setup = () => {
  const slack = new FakeSlack();
  const file = path.join(root, crypto.randomUUID());
  let source = slack.source(file);
  let cursor = Option.none<string>();
  const list = async () => {
    const listing = await run(() => source.newSince(cursor));
    cursor = Option.some(listing.cursor);
    return listing;
  };
  const read = async () => (await list()).events.map((l) => l.event);
  return { slack, source, list, read, restart: () => { source = slack.source(file); return source; } };
};

test('Slack checks the workspace and acknowledges the tagged reply before reading just its thread', async () => {
  const { slack, source, list } = setup();
  const root = slack.say({ text: 'discussion' });
  const cursor = Option.some((await list()).cursor);
  const post = slack.say({ text: MENTION + ' help please', thread_ts: root });
  const seen: number[] = [];
  const receive = (tenant: string) => run(() => source.newSince(cursor, {
    ...NO_NEW_SINCE_OPTIONS,
    pickup: Option.some({
      notice: { type: 'commentEvent', id: '1'.repeat(64), platform: 'slack', tenant, resource: CHANNEL, conversation: root, post, kind: 'comment', fallback: false },
      *eligible() { return true; }, requested: (_, at) => function* () { seen.push(at); },
    }),
  }));
  slack.requests.length = 0;
  expect((await receive('TOTHER')).cursor).toBe(Option.getOrThrow(cursor));
  expect(seen).toEqual([]);
  const changed = await receive('TONE');
  expect(changed.events).toHaveLength(1);
  expect(seen).toEqual([Number(post)]);
  const calls = slack.requests.map(r => new URL(r.url).pathname);
  expect(calls).not.toContain('/api/conversations.history');
  expect(calls.indexOf('/api/reactions.add')).toBeGreaterThan(-1);
  expect(calls.indexOf('/api/reactions.add')).toBeLessThan(calls.indexOf('/api/conversations.replies'));
});

test('Slack accepts copied channel links, message links, web client URLs and bare public or private channel IDs', () => {
  for (const link of [CHANNEL, 'https://workspace.slack.com/archives/C123ABC', 'https://workspace.slack.com/archives/C123ABC/p1234?thread_ts=1', 'https://app.slack.com/client/TTEAM/C123ABC']) {
    expect(slackChannelOfLink(link)).toEqual(Option.some(CHANNEL));
  }
  expect(slackChannelOfLink('G123')).toEqual(Option.some('G123'));
  for (const link of ['D123', '123', '#agents', 'http://a.slack.com/archives/C1', 'https://a.slack.com.example.com/archives/C1']) {
    expect(slackChannelOfLink(link)).toEqual(Option.none());
  }
});

test('a private atomic token pair stays out of reports, and the two identities must belong to one workspace', async () => {
  const file = path.join(root, crypto.randomUUID());
  const slack = new FakeSlack();
  const check = () => run(() => slackBotOf({ client: slack.client(), tokenFile: file }));
  expect(await check()).toEqual({ state: 'none' });
  Effect.runSync(saveSlackTokens({ file, tokens }));
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(await check()).toEqual({ state: 'valid', name: 'watch', teamId: 'TONE' });
  const invalid = Effect.runSync(Effect.result(saveSlackTokens({ file, tokens: { ...tokens, userToken: tokens.botToken } })));
  expect(Result.isFailure(invalid)).toBe(true);
  expect(Effect.runSync(readSlackTokens(file))).toEqual(tokens);
  slack.readerTeam = 'TOTHER';
  expect(await check()).toMatchObject({ state: 'invalid' });
  fs.chmodSync(file, 0o644);
  expect(Result.isFailure(Effect.runSync(Effect.result(readSlackTokens(file))))).toBe(true);
  expect(JSON.stringify(await check())).not.toContain('xox');
});

test('Slack checks both candidate tokens in memory and only a valid saved pair restarts the watch', async () => {
  const file = path.join(root, crypto.randomUUID());
  const slack = new FakeSlack();
  Effect.runSync(saveSlackTokens({ file, tokens }));
  const original = fs.statSync(file).ino;
  const candidate = { botToken: tokens.botToken + '2', userToken: tokens.userToken + '2' };
  let restarts = 0;
  const replace = () => run(() => replaceSlackTokens({ file, tokens: candidate, client: slack.client(), restart: async () => {
    expect(Effect.runSync(readSlackTokens(file))).toEqual(candidate);
    restarts++;
  } }));
  const unchanged = () => {
    expect(fs.statSync(file).ino).toBe(original);
    expect(Effect.runSync(readSlackTokens(file))).toEqual(tokens);
    expect(restarts).toBe(0);
  };
  slack.tokens.add(candidate.botToken);
  expect(await replace()).toMatchObject({ state: 'invalid' });
  unchanged();
  slack.tokens.add(candidate.userToken);
  slack.readerTeam = 'TOTHER';
  expect(await replace()).toMatchObject({ state: 'invalid' });
  unchanged();
  slack.readerTeam = 'TONE';
  slack.faults.push({ on: (r) => r.headers.get('authorization') === 'Bearer ' + candidate.userToken, does: 'unreachable' });
  const failed = await replace();
  expect(failed).toMatchObject({ state: 'invalid' });
  expect(JSON.stringify(failed)).not.toContain('xox');
  unchanged();
  slack.faults.push({ on: (r) => r.headers.get('authorization') === 'Bearer ' + candidate.userToken, does: { answer: () => {
    unchanged();
    return Response.json({ ok: true, user: 'reader', user_id: 'UREADER', url: 'https://workspace.slack.com/', team_id: 'TONE' });
  } } });
  expect(await replace()).toEqual({ state: 'valid', name: 'watch', teamId: 'TONE' });
  expect(slack.faults).toHaveLength(0);
  expect(restarts).toBe(1);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

test('unwatching even the last Slack channel invalidates its cursor, pending replies and old thread approvals', async () => {
  const slack = new FakeSlack();
  const file = path.join(root, crypto.randomUUID());
  const settings = file + '.json';
  Effect.runSync(saveSlackTokens({ file, tokens }));
  fs.writeFileSync(settings, JSON.stringify({ harnesses: { t3: { kind: 't3', project: 'project' } }, commentWatch: { harness: 't3', sources: [] } }));
  const watch = { action: 'watch', kind: 'slack', channel: CHANNEL };
  const channels = () => Effect.runSync(readSettings(settings)).sources.filter(isSlackChannel);
  const start = () => slack.source(file, channels());
  Effect.runSync(changeSettings(settings, watch));
  const first = start();
  const baseline = await run(() => first.newSince(Option.none()));
  const rootTs = slack.say({ text: MENTION + ' old request' });
  const old = await run(() => first.newSince(Option.some(baseline.cursor)));
  const event = Option.getOrThrow(EffectArray.head(old.events)).event;
  await run(() => first.reply(event, plan));
  Effect.runSync(changeSettings(settings, { action: 'unwatch', kind: 'slack', channel: CHANNEL }));
  expect(channels()).toEqual([]);
  slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
  slack.say({ text: MENTION + ' while unwatched' });
  Effect.runSync(changeSettings(settings, watch));
  const again = start();
  const resumed = await run(() => again.newSince(Option.some(old.cursor), { ...NO_NEW_SINCE_OPTIONS, unanswered: Option.some(function* () { return [event]; }) }));
  expect(resumed.events).toEqual([]);
  expect(Result.isFailure(await Effect.runPromise(Effect.result(Effect.gen(() => again.thread(event)))))).toBe(true);
  slack.say({ text: 'A follow-up to the old request', thread_ts: rootTs });
  slack.say({ text: MENTION + ' after rewatch' });
  const next = await run(() => start().newSince(Option.some(resumed.cursor), { ...NO_NEW_SINCE_OPTIONS, unanswered: Option.some(function* () { return [event]; }) }));
  expect(next.events.map((e) => e.event.text)).toEqual(['@clanker after rewatch']);
});

test('Slack watches a channel from its first read, paginates, answers the root, and takes a follow-up in the thread only where it tags the agent', async () => {
  const { slack, source, read, restart } = setup();
  slack.say({ text: MENTION + ' old' });
  expect(await read()).toEqual([]);
  const root = slack.say({ text: MENTION + ' build?' });
  slack.say({ text: 'not tagged' });
  slack.say({ text: MENTION, bot_id: 'BOTHER' });
  slack.say({ text: MENTION, subtype: 'channel_join' });
  const events = await read();
  expect(events).toHaveLength(1);
  const event = Option.getOrThrow(EffectArray.head(events));
  expect(event).toMatchObject({ kind: 'comment', text: '@clanker build?', target: { kind: 'project' } });
  const text = '🤖: - It passed. https://example.com/?a=1&b=2';
  const posted = await run(() => source.reply(event, text));
  expect(slack.posts[0]).toMatchObject({ channel: CHANNEL, thread_ts: root, reply_broadcast: false, text });
  restart();
  slack.say({ text: 'ignored', thread_ts: root, bot_id: 'BOTHER' });
  slack.say({ text: 'ignored', thread_ts: root, user: 'UROBOT' });
  slack.say({ text: 'Sam, does that match what you saw?', thread_ts: root });
  slack.say({ text: '@clanker And the tests?', thread_ts: root });
  const followups = await read();
  expect(followups.map((e) => e.text)).toEqual(['@clanker And the tests?']);
  const firstFollowup = Option.getOrThrow(EffectArray.head(followups));
  expect(Option.map(Option.fromNullOr(firstFollowup.conversation), (c) => c.map((p) => p.text))).toEqual(Option.some(['@clanker build?', text, 'Sam, does that match what you saw?', '@clanker And the tests?']));
  expect((await run(() => source.thread(event))).find((p) => p.mine)).toMatchObject({ post: posted.post, text });
  await run(() => source.reply(firstFollowup, '🤖: - The tests passed.'));
  expect(Option.getOrThrow(EffectArray.get(slack.posts, 1)).thread_ts).toBe(root);
  expect(await read()).toEqual([]);
});

test('a new mention inside an existing thread includes earlier context without delivering it', async () => {
  const { slack, read } = setup();
  const root = slack.say({ text: 'earlier' });
  await read();
  slack.say({ text: 'not for the agent', thread_ts: root });
  slack.say({ text: MENTION + ' why?', thread_ts: root });
  expect((await read()).map((e) => e.text)).toEqual(['@clanker why?']);
});

const plan = '🤖: **Plan**\n- I will rename the tab.';

test.each([
  { is_member: false }, { is_archived: true }, { is_mpim: true }, { is_im: true }, { id: 'COTHER' },
])('Slack checks current bot access before reconciliation and retry: %j', async (change) => {
  const { slack, source, read } = setup();
  await read();
  slack.say({ text: MENTION + ' rename' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(request, plan));
  slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
  const decision = Option.getOrThrow(EffectArray.head(await read()));
  const receipt = await run(() => source.reply(decision, '🤖: - I renamed the tab.'));
  const before = slack.requests.length;
  Object.assign(slack.channel, change);
  const refused = async <A, E>(action: () => Effect.fn.Return<A, E>) =>
    expect(Result.isFailure(await Effect.runPromise(Effect.result(Effect.gen(action))))).toBe(true);
  await refused(() => source.thread(decision));
  await refused(() => source.reply(decision, receipt.text));
  expect(slack.requests.slice(before).map((r) => new URL(r.url).pathname)).toEqual(Array(2).fill('/api/conversations.info'));
});

test('Slack checks membership between thread pages and before retrying a rate-limited read', async () => {
  const { slack, source, read } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' rename' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  slack.say({ thread_ts: root, text: 'One' });
  slack.say({ thread_ts: root, text: 'Two' });
  for (const rateLimited of [false, true]) {
    slack.channel.is_member = true;
    const before = slack.requests.length;
    slack.faults.push({ on: (r) => {
      if (!r.url.includes('conversations.replies')) return false;
      slack.channel.is_member = false;
      return true;
    }, does: { answer: () => rateLimited
      ? new Response('', { status: 429, headers: { 'Retry-After': '0' } })
      : Response.json({ ok: true, messages: slack.messages.slice(0, 2), response_metadata: { next_cursor: '2' } }) } });
    const reconcile = () => Effect.runPromise(Effect.result(Effect.gen(() => source.thread(request))));
    expect(Result.isFailure(await reconcile())).toBe(true);
    expect(Result.isFailure(await reconcile())).toBe(true);
    expect(slack.requests.slice(before).filter((r) => r.url.includes('conversations.replies'))).toHaveLength(1);
  }
});

test('only the author of the exact Slack request can approve, even with intervening follow-ups and a restart', async () => {
  const { slack, source, read, restart } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' rename' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  slack.say({ user: 'UOTHER', thread_ts: root, text: MENTION + ' Move the tab too.' });
  const followup = Option.getOrThrow(EffectArray.head(await read()));
  expect(followup).toMatchObject({ kind: 'comment', text: '@clanker Move the tab too.' });
  await run(() => source.reply(request, plan));
  const original = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  const likes = slack.reactors({ ts: original, name: '+1' });
  likes.add('UOTHER');
  slack.say({ user: 'UOTHER', thread_ts: root, text: 'clanker APPROVED' });
  expect(await read()).toEqual([]);
  const resumed = restart();
  likes.add('UPERSON');
  expect((await read()).map((e) => e.kind)).toEqual(['plan approved']);
  await run(() => resumed.reply(followup, plan + ' And move it.'));
  slack.say({ user: 'UPERSON', thread_ts: root, text: 'clanker APPROVED' });
  slack.say({ user: 'UPERSON', thread_ts: root, text: MENTION + ' What about the name?' });
  slack.say({ user: 'UOTHER', thread_ts: root, text: 'clanker APPROVED' });
  slack.say({ user: 'UOTHER', thread_ts: root, text: MENTION + ' One more question.' });
  expect((await read()).map((e) => e.text)).toEqual(['@clanker What about the name?', plan + ' And move it.', '@clanker One more question.']);
  expect(await read()).toEqual([]);
});

test.each([true, false])('a human rejection vetoes conflicting Slack reactions, approval first: %s', async (approvalFirst) => {
  const { slack, source, read, restart } = setup();
  await read();
  slack.say({ text: MENTION + ' rename' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(request, plan));
  const ts = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  for (const name of approvalFirst ? ['+1', '-1'] : ['-1', '+1']) {
    slack.reactors({ ts, name }).add(name === '+1' ? 'UPERSON' : 'UOTHER');
  }
  expect((await read()).map((e) => e.kind)).toEqual(['plan rejected']);
  restart();
  slack.reactors({ ts, name: '-1' }).clear();
  expect(await read()).toEqual([]);
});

test('Slack withholds approval while it omits the identity behind an opposing reaction', async () => {
  const { slack, source, read } = setup();
  await read();
  slack.say({ text: MENTION + ' rename' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(request, plan));
  const ts = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  slack.faults.push({
    on: (r) => r.url.includes('reactions.get') && new URL(r.url).searchParams.get('timestamp') === ts,
    does: { answer: () => Response.json({ ok: true, message: { reactions: [
      { name: '+1', users: ['UPERSON'], count: 1 }, { name: '-1', users: [], count: 1 },
    ] } }) },
  });
  expect(await read()).toEqual([]);
  expect(slack.faults).toHaveLength(0);
});

test('a missing Slack account cannot be mistaken for a bot veto or cached as one', async () => {
  const { slack, source, read } = setup();
  await read();
  slack.say({ text: MENTION + ' rename' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(request, plan));
  const ts = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
  slack.reactors({ ts, name: '+1' }).add('UPERSON');
  slack.reactors({ ts, name: '-1' }).add('UUNKNOWN');
  slack.faults.push({ on: (r) => new URL(r.url).searchParams.get('user') === 'UUNKNOWN',
    does: { answer: () => Response.json({ ok: false, error: 'user_not_found' }) } });
  expect(await read()).toEqual([]);
  expect((await read()).map((e) => e.kind)).toEqual(['plan rejected']);
});

test.each(['reaction', 'clanker APPROVED'])('watching a Slack channel again never revives an old %s vote', async (vote) => {
  const slack = new FakeSlack();
  const file = path.join(root, crypto.randomUUID());
  Effect.runSync(saveSlackTokens({ file, tokens }));
  const settings = file + '.json';
  fs.writeFileSync(settings, JSON.stringify({ harnesses: { t3: { kind: 't3', project: 'project' } }, commentWatch: { harness: 't3', sources: [] } }));
  const watch = () => {
    Effect.runSync(changeSettings(settings, { action: 'watch', kind: 'slack', channel: CHANNEL }));
    return slack.source(file, Effect.runSync(readSettings(settings)).sources.filter(isSlackChannel));
  };
  const first = watch();
  const baseline = await run(() => first.newSince(Option.none()));
  const rootTs = slack.say({ text: MENTION + ' rename' });
  const old = await run(() => first.newSince(Option.some(baseline.cursor)));
  await run(() => first.reply(Option.getOrThrow(EffectArray.head(old.events)).event, plan));
  Effect.runSync(changeSettings(settings, { action: 'unwatch', kind: 'slack', channel: CHANNEL }));
  if (vote === 'reaction') slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
  else slack.say({ thread_ts: rootTs, text: 'clanker APPROVED' });
  const again = watch();
  const restarted = await run(() => again.newSince(Option.some(old.cursor)));
  expect(restarted.events).toEqual([]);
  slack.say({ thread_ts: rootTs, text: MENTION + ' Propose it again' });
  const next = await run(() => again.newSince(Option.some(restarted.cursor)));
  expect(next.events.map((e) => e.event.text)).toEqual(['@clanker Propose it again']);
  await run(() => again.reply(Option.getOrThrow(EffectArray.head(next.events)).event, plan));
  slack.say({ thread_ts: rootTs, text: 'clanker APPROVED' });
  const current = await run(() => again.newSince(Option.some(next.cursor)));
  expect(current.events.map((e) => e.event.kind)).toEqual(['plan approved']);
});

test('a Slack plan without a verifiable request cannot authorize work', async () => {
  const { slack, read } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' rename' });
  await read();
  const ts = slack.say({ thread_ts: root, user: 'UAGENT', bot_id: 'BAGENT', text: plan });
  slack.reactors({ ts, name: '+1' }).add('UPERSON');
  slack.say({ thread_ts: root, text: 'clanker APPROVED' });
  expect(await read()).toEqual([]);
});

test.each([
  { text: 'clanker APPROVED', kind: 'plan approved' }, { text: MENTION + ' :+1::skin-tone-3:', kind: 'plan approved' },
  { text: MENTION + ' :thumbsdown:', kind: 'plan rejected' }, { text: '@clanker 👎🏽', kind: 'plan rejected' },
])('a $text reply takes precedence over reactions on a Slack plan', async ({ text, kind }) => {
  const { slack, source, read } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' rename' });
  const event = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(event, plan));
  slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
  slack.say({ thread_ts: root, text });
  expect((await read()).map((e) => ({ kind: e.kind, text: e.text }))).toEqual([{ kind, text: plan }]);
  expect(await read()).toEqual([]);
});

test.each(['yes', ':thumbsdown:', '👎🏽'])('an untagged %s reply is no verdict and no comment: the requester’s 👍 on the Slack plan decides it', async (text) => {
  const { slack, source, read } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' rename' });
  const event = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(event, plan));
  slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
  slack.say({ thread_ts: root, text });
  expect((await read()).map((e) => ({ kind: e.kind, text: e.text }))).toEqual([{ kind: 'plan approved', text: plan }]);
  expect(await read()).toEqual([]);
});

test.each([{ name: '+1::skin-tone-4', kind: 'plan approved' }, { name: '-1', kind: 'plan rejected' }])('only a person reacting $name on the newest plan decides it, once', async ({ name, kind }) => {
  const { slack, source, read, restart } = setup();
  await read();
  slack.say({ text: MENTION + ' rename' });
  const event = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(event, plan));
  slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name }).add('UPERSON');
  const newest = plan + ' Again.';
  await run(() => source.reply(event, newest));
  const reactors = slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name });
  reactors.add('UROBOT').add('UAGENT');
  expect(await read()).toEqual([]);
  reactors.add('UPERSON');
  expect((await read()).map((e) => ({ kind: e.kind, text: e.text }))).toEqual([{ kind, text: newest }]);
  restart();
  expect(await read()).toEqual([]);
});

test('Slack reports a channel by name, and retries a failed thread read without dropping the mention', async () => {
  const { slack, source, read } = setup();
  const listing = await run(() => source.newSince(Option.none()));
  const place = watchedPlace(afterRead({ kept: NULL, read: Option.getOrThrow(EffectArray.head(listing.watched)), at: 1 }));
  expect(watchingLines({ state: 'watching', places: [place] }, () => 'now')).toEqual(['Slack #agents  read now  https://workspace.slack.com/archives/C123ABC']);
  await read();
  slack.say({ text: MENTION + ' retry' });
  slack.faults.push({ on: (r) => r.url.includes('conversations.replies'), does: { answer: () => Response.json({ ok: false, error: 'missing_scope' }) } });
  const denied = await run(() => source.newSince(Option.some(listing.cursor)));
  expect(Option.getOrThrow(EffectArray.head(denied.watched)).missing).toContain('user token history scope');
  expect(denied.cursor).toBe(listing.cursor);
  expect((await read()).map((e) => e.text)).toEqual(['@clanker retry']);
});

test('a long Retry-After prevents early retries and the failure never includes a response body', async () => {
  const { slack, source } = setup();
  slack.faults.push({ on: (r) => r.url.includes('conversations.history'), does: { answer: () => new Response(tokens.userToken, { status: 429, headers: { 'Retry-After': '90' } }) } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await Effect.runPromise(Effect.result(Effect.gen(() => source.newSince(Option.none()))));
    expect(Result.isFailure(result) && result.failure._tag).toBe('ServiceUnavailable');
    expect(JSON.stringify(result)).not.toContain(tokens.userToken);
  }
  expect(slack.requests.filter((r) => r.url.includes('conversations.history'))).toHaveLength(1);
});

test('an older page is revisited even when no new top-level message appears', async () => {
  const { slack, read } = setup();
  const root = slack.say({ text: 'old parent' });
  slack.say({ text: 'later' });
  slack.say({ text: 'latest' });
  await read();
  await read();
  slack.say({ thread_ts: root, text: MENTION + ' in an old thread' });
  expect((await read()).map((e) => e.text)).toEqual(['@clanker in an old thread']);
});

test.each(['✅ on the Done', '✅ on the first post', 'COMPLETE'] as const)('anyone’s %s settles the thread whenever it was given, and the watch adds no ✅ and deletes nothing at once', async (given) => {
  const { slack, source, list, read } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' rename' });
  // A ✅ on the request is counted however early it was left: before the watch read the thread, and with no Done.
  if (given === '✅ on the first post') slack.reactors({ ts: root, name: 'white_check_mark' }).add('UPERSON');
  // The bot's own ✅ is no signal.
  slack.reactors({ ts: root, name: 'white_check_mark' }).add('UAGENT');
  const event = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(event, plan));
  // A COMPLETE needs no Done, and a pending plan holds none back.
  if (given === 'COMPLETE') slack.say({ text: 'Clanker COMPLETE', thread_ts: root, user: 'UOTHER' });
  if (given === '✅ on the Done') {
    expect((await list()).settles).toEqual([]);
    await run(() => source.reply(event, `🤖: - Done in https://github.com/example/project/commit/${'a'.repeat(40)}. I renamed the tab.`));
    slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: 'white_check_mark' }).add('UOTHER');
  }
  const { events, settles } = await list();
  expect(events).toEqual([]);
  expect(settles.map(({ said, discussion, conversation }) => ({ said, discussion, conversation }))).toEqual([
    { said: given === 'COMPLETE' ? 'clanker COMPLETE' : given, discussion: `TONE/${CHANNEL}/${root}`, conversation: `TONE/${CHANNEL}/${root}` },
  ]);
  expect(await run(() => source.settle(Option.getOrThrow(EffectArray.head(settles))))).toEqual(CAN_BE_DELETED);
  expect(slack.requests.some((r) => r.url.endsWith('/reactions.add') || r.url.endsWith('/chat.delete'))).toBe(false);
  // Given again on the next read, a signal is the same one. A follow-up still reaches the watch, which answers it itself.
  expect((await list()).settles.map((signal) => signal.key)).toEqual(settles.map((signal) => signal.key));
  slack.say({ text: MENTION + ' And the next tab?', thread_ts: root });
  expect((await read()).map((e) => e.text)).toEqual(['@clanker And the next tab?']);
});

const CAN_BE_DELETED = { settled: 'the thread can be deleted', resumeWith: expect.any(String), resumeAfterSeconds: Option.some(5) };
const settle = (source: SlackChannelSource, signal: SettleSignal) => run(() => source.settle(signal));
/** The signal as the workflow keeps it once its source has said how to go on. */
const onward = async (source: SlackChannelSource, signal: SettleSignal): Promise<SettleSignal> => {
  const settled = await settle(source, signal);
  if (!('settled' in settled) || !('resumeWith' in settled)) throw new Error('it does not go on: ' + JSON.stringify(settled));
  return { ...signal, ref: settled.resumeWith };
};
/** Each chat.delete so far: whose token made it, and of which message. */
const deletions = (slack: FakeSlack) => Promise.all(slack.requests.filter((r) => r.url.endsWith('/chat.delete')).map(async (r) => ({
  by: r.headers.get('authorization') === 'Bearer ' + tokens.botToken ? 'bot' : 'user', ts: (await r.clone().json() as { ts: string }).ts,
})));
/** A thread started by a request of `asker`'s, with a plan of the bot's in it, which `asker` can settle. */
const planned = async (asker = 'UPERSON') => {
  const { slack, source, list, read } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' rename', user: asker });
  const event = Option.getOrThrow(EffectArray.head(await read()));
  await run(() => source.reply(event, plan));
  /** The words that settle it and the signal read from them, with the notice the workflow then posts. */
  const complete = async () => {
    const command = slack.say({ text: 'clanker COMPLETE', thread_ts: root, user: asker });
    const signal = Option.getOrThrow(EffectArray.head((await list()).settles));
    await run(() => source.reply(signal, '🤖: ' + RESOLVING));
    return { command, signal, notice: Option.getOrThrow(EffectArray.last(slack.messages)).ts };
  };
  return { slack, source, list, root, plan: Option.getOrThrow(EffectArray.last(slack.messages)).ts, complete };
};

test('a settled thread is deleted for good, five seconds after its notice: the bot’s messages with the bot token, everyone else’s with the user token, and the first message last', async () => {
  const { slack, source, root, plan, complete } = await planned();
  const neighbour = slack.say({ text: 'Another message in the channel' });
  const readers = slack.say({ text: 'I agree', thread_ts: root, user: 'UREADER' });
  const robots = slack.say({ text: 'Build passed', thread_ts: root, user: 'UROBOT', bot_id: 'BOTHER' });
  const { command, signal, notice } = await complete();
  expect(await settle(source, signal)).toEqual(CAN_BE_DELETED);
  const announced = await onward(source, signal);
  expect(await settle(source, announced)).toEqual({ settled: 'deleting the thread', resumeWith: expect.any(String), resumeAfterSeconds: Option.none() });
  expect(await deletions(slack)).toEqual([]);
  const deleting = await onward(source, announced);
  expect(await settle(source, deleting)).toEqual({ settled: 'deleted the thread' });
  expect(await deletions(slack)).toEqual([
    { by: 'user', ts: robots }, { by: 'user', ts: command }, { by: 'user', ts: readers }, { by: 'bot', ts: plan }, { by: 'bot', ts: notice }, { by: 'user', ts: root },
  ]);
  expect(slack.messages.map((m) => m.ts)).toEqual([neighbour]);
  // Tried again after a restart, it is done. A thread someone else deleted before that is settled too.
  expect(await settle(source, deleting)).toEqual({ settled: 'deleted the thread' });
  expect(await settle(source, signal)).toEqual({ settled: 'the thread is gone already' });
});

test('a deletion cut off part way goes on from what is left, and one whose answer was lost is not made twice', async () => {
  const { slack, source, plan, complete } = await planned();
  const { command, signal, notice } = await complete();
  const deleting = await onward(source, await onward(source, signal));
  slack.faults.push({ on: async (r) => r.url.endsWith('/chat.delete') && (await r.text()).includes(plan), does: 'lost' });
  const cutOff = await Effect.runPromise(Effect.result(Effect.gen(() => source.settle(deleting))));
  expect(Result.isFailure(cutOff) && cutOff.failure._tag).toBe('ServiceUnavailable');
  expect((await deletions(slack)).map(({ ts }) => ts)).toEqual([command, plan]);
  expect(await settle(source, deleting)).toEqual({ settled: 'deleted the thread' });
  expect((await deletions(slack)).map(({ ts }) => ts)).toEqual([command, plan, notice, JSON.parse(signal.ref).root]);
  expect(slack.messages).toEqual([]);
});

test.each([
  { change: 'someone posts', open: 'someone posted in the thread after the signal' },
  { change: 'a message is edited', open: 'the thread changed after the signal' },
  { change: 'the signal is taken back', open: 'no signal to settle the thread is left in it' },
])('where $change before the deletion, the thread stays as it is', async ({ change, open }) => {
  const { slack, source, list, root } = await planned();
  const check = slack.reactors({ ts: root, name: 'white_check_mark' });
  check.add('UOTHER');
  const signal = Option.getOrThrow(EffectArray.head((await list()).settles));
  const announced = await onward(source, signal);
  if (change === 'someone posts') slack.say({ text: 'Wait', thread_ts: root });
  if (change === 'a message is edited') slack.messages[0] = { ...Option.getOrThrow(EffectArray.head(slack.messages)), text: MENTION + ' rename it, but not yet' };
  if (change === 'the signal is taken back') check.clear();
  for (const stage of [signal, announced]) expect(await settle(source, stage)).toEqual({ open });
  expect(await deletions(slack)).toEqual([]);
});

test('a message posted while the thread is being deleted is kept, with the message that started the thread', async () => {
  const { slack, source, root, plan, complete } = await planned();
  const { signal } = await complete();
  const deleting = await onward(source, await onward(source, signal));
  slack.faults.push({ on: async (r) => r.url.endsWith('/chat.delete') && (await r.text()).includes(plan) && !!slack.say({ text: 'Wait', thread_ts: root }), does: 'unreachable' });
  await Effect.runPromise(Effect.result(Effect.gen(() => source.settle(deleting))));
  expect(await settle(source, deleting)).toEqual({ open: 'someone posted in the thread after the signal' });
  expect(slack.messages.filter((m) => m.user !== 'UAGENT').map((m) => m.text)).toEqual([MENTION + ' rename', 'Wait']);
});

test('a message posted between the last reply’s deletion and the first message’s keeps the first message', async () => {
  const { slack, source, root, complete } = await planned();
  const { signal, notice } = await complete();
  const deleting = await onward(source, await onward(source, signal));
  slack.faults.push({ on: async (r) => r.url.endsWith('/chat.delete') && (await r.text()).includes(notice), does: { answer: () => {
    slack.messages.splice(slack.messages.findIndex((m) => m.ts === notice), 1);
    slack.say({ text: 'Wait', thread_ts: root });
    return Response.json({ ok: false, error: 'message_not_found' });
  } } });
  expect(await settle(source, deleting)).toEqual({ open: 'someone posted in the thread while it was being deleted' });
  expect(slack.messages.map((m) => m.text)).toEqual([MENTION + ' rename', 'Wait']);
});

test.each([
  { lacks: 'the scope', permission: 'the chat:write scope on the Slack app’s user token', grant: 'add chat:write under User Token Scopes at https://api.slack.com/apps' },
  { lacks: 'an admin', permission: 'The one I have is reader’s, who is neither', grant: 'have a workspace owner make reader an admin' },
])('without $lacks, the missing permission and how to give it are named before anything is deleted', async ({ lacks, permission, grant }) => {
  const { slack, source, complete } = await planned();
  const { signal } = await complete();
  if (lacks === 'the scope') slack.readerScopes = ['channels:history'];
  else slack.readerIsAdmin = false;
  expect(await settle(source, signal)).toEqual({ missing: { permission: expect.stringContaining(permission), grant: expect.stringContaining(grant) } });
  expect(await deletions(slack)).toEqual([]);
});

test('a user who is no admin can have a thread deleted that holds only that user’s messages and the bot’s', async () => {
  const { slack, source, complete } = await planned('UREADER');
  slack.readerIsAdmin = false;
  const { signal } = await complete();
  expect(await settle(source, await onward(source, await onward(source, signal)))).toEqual({ settled: 'deleted the thread' });
  expect(slack.messages).toEqual([]);
});

test('a deletion the workspace’s own settings refuse names the message and the setting, and the rest of the thread is kept', async () => {
  const { slack, source, root, complete } = await planned();
  const { command, signal } = await complete();
  const deleting = await onward(source, await onward(source, signal));
  slack.faults.push({ on: (r) => r.url.endsWith('/chat.delete'), does: { answer: () => Response.json({ ok: false, error: 'cant_delete_message' }) } });
  const link = `https://workspace.slack.com/archives/${CHANNEL}/p${command.replace('.', '')}`;
  expect(await settle(source, deleting)).toEqual({ missing: {
    permission: `Slack’s permission for reader to delete the message ${link}`, grant: expect.stringContaining('Delete own messages'),
  } });
  expect(Option.getOrThrow(EffectArray.head(slack.messages)).ts).toBe(root);
  expect(slack.messages).toHaveLength(4);
});

test('a thread people started and called the bot into later is theirs: it is marked settled and stays', async () => {
  const { slack, source, list, read } = setup();
  await read();
  const root = slack.say({ text: 'A discussion between people' });
  slack.say({ text: MENTION + ' what do you think?', thread_ts: root });
  slack.say({ text: 'clanker COMPLETE', thread_ts: root });
  const { settles, threads } = await list();
  // Nothing is left to do there, so it is never settled again.
  const firstSettle = Option.getOrThrow(EffectArray.head(settles));
  expect(threads.map(({ discussion, closed }) => ({ discussion, closed }))).toEqual([{ discussion: firstSettle.discussion, closed: true }]);
  expect(await settle(source, firstSettle)).toEqual({ settled: KEPT_OPEN });
  // So is one whose signal was read before the watch deleted threads.
  expect(await settle(source, beforeDeletion(firstSettle))).toEqual({ settled: KEPT_OPEN });
  expect(await deletions(slack)).toEqual([]);
});

/** A signal as releases before 0.33.0 kept it: without what its thread held. */
const beforeDeletion = (signal: SettleSignal): SettleSignal => {
  const { settlement: _, ...ref } = JSON.parse(signal.ref);
  return { ...signal, ref: JSON.stringify(ref) };
};

test('a thread started for the bot that a release before 0.33.0 marked settled and left there is deleted, as it is now', async () => {
  const { slack, source, complete } = await planned();
  const { signal } = await complete();
  expect(await settle(source, await onward(source, await onward(source, beforeDeletion(signal))))).toEqual({ settled: 'deleted the thread' });
  expect(slack.messages).toEqual([]);
});

test('each thread read is given whole on every read, with its posts in order, and open until it is deleted', async () => {
  const { source, list, root, plan, complete } = await planned();
  const said = async () => (await list()).threads.map(({ discussion, conversation, posts, closed }) => ({
    discussion, conversation, closed, posts: posts.map(({ post, mine, text }) => ({ post, mine, text: text.split('\n')[0] })),
  }));
  const id = `TONE/${CHANNEL}/${root}`;
  const thread = { discussion: id, conversation: id, closed: false, posts: [
    { post: id, mine: false, text: `${MENTION} rename` }, { post: `TONE/${CHANNEL}/${plan}`, mine: true, text: '🤖: **Plan**' },
  ] };
  expect(await said()).toEqual([thread]);
  expect(await said()).toEqual([thread]);
  const { signal } = await complete();
  await settle(source, await onward(source, await onward(source, signal)));
  expect(await said()).toEqual([]);
});

test("the bot's own mention or the tag in any case starts explicit feedback, an untagged FEEDBACK: in its thread is not for the agent at all, and a comment while its plan waits names the plan", async () => {
  const { slack, source, read } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' FEEDBACK: link the failing run' });
  const explicit = Option.getOrThrow(EffectArray.head(await read()));
  expect(explicit).toMatchObject({ kind: 'comment', text: '@clanker FEEDBACK: link the failing run', explicitFeedback: 'link the failing run' });
  expect(Option.fromUndefinedOr(explicit.pendingPlan)).toEqual(Option.none());
  await run(() => source.reply(explicit, plan));
  slack.say({ text: 'FEEDBACK: not tagged', thread_ts: root });
  slack.say({ text: '@CLANKER FEEDBACK: typed tag', thread_ts: root });
  const followups = await read();
  expect(followups.map((e) => ({ text: e.text, explicitFeedback: e.explicitFeedback, pendingPlan: e.pendingPlan }))).toEqual([
    { text: '@CLANKER FEEDBACK: typed tag', explicitFeedback: 'typed tag', pendingPlan: plan },
  ]);
});

const installation = { appId: 'AAPP', teamId: 'TONE', botUser: 'UAGENT', tokenFile: 'comment-watch-slack-tokens-bubble' };

test('Comment Watch and dashboard verify the same Slack installation, with no extra API call for unbound tokens', async () => {
  const home = path.join(root, crypto.randomUUID());
  const file = slackTokenFile(home, installation);
  const slack = new FakeSlack();
  const client = slack.client();
  const defaults = slackTokenFile(home);
  expect(defaults).toBe(path.join(home, '.jive', 'comment-watch-slack-tokens'));
  expect(file).toBe(defaults + '-bubble');
  expect(await run(() => slackBotOf({ client, tokens }))).toMatchObject({ state: 'valid' });
  expect(slack.requests.some(r => r.url.includes('bots.info'))).toBe(false);
  let restarts = 0;
  const replace = (binding: typeof installation) => run(() => replaceSlackTokens({
    slack: binding, client, file, tokens, restart: async () => { restarts++; },
  }));
  for (const mismatch of [{ teamId: 'TOTHER' }, { botUser: 'UOTHER' }, { appId: 'AOTHER' }]) {
    const result = await replace({ ...installation, ...mismatch });
    expect(result).toMatchObject({ state: 'invalid' });
    expect(JSON.stringify(result)).not.toContain('xox');
  }
  expect(fs.existsSync(file)).toBe(false);
  expect(restarts).toBe(0);
  expect(await replace(installation)).toMatchObject({ state: 'valid' });
  expect(restarts).toBe(1);
  expect(fs.existsSync(defaults)).toBe(false);
  expect(await run(() => slackBotOf({ client, tokenFile: file, slack: { ...installation, appId: 'AOTHER' } })))
    .toMatchObject({ state: 'invalid' });
  const source = (appId: string) => Option.getOrThrow(EffectArray.head(slackChannelKind.sources({
    deps: { client, home, signIn() { throw new Error('unexpected sign-in'); }, skillSync() { throw new Error('unexpected request to the Skill Sync service'); } },
    settings: {
      tag: 'clanker', slack: { ...installation, appId },
      sources: [{ kind: 'slack-channel', channel: CHANNEL }],
    },
  })));
  slack.requests.length = 0;
  await expect(run(() => source('AOTHER').newSince(Option.none(), NO_NEW_SINCE_OPTIONS))).rejects.toBeDefined();
  expect(slack.requests.some(r => r.url.includes('conversations.'))).toBe(false);
  await run(() => source('AAPP').newSince(Option.none(), NO_NEW_SINCE_OPTIONS));
  expect(slack.requests.some(r => r.url.includes('conversations.history'))).toBe(true);
});

test('Slack displays a plan as a bold heading and native list and binds the exact plan after a restart', async () => {
  const { slack, source, read, restart } = setup();
  await read();
  const root = slack.say({ text: MENTION + ' make two entries' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  const words = '🤖: **Plan**\n- I will look up the requests.\n- I will create two entries.\n- I will link both threads.\n- I will wait for approval.';
  await run(() => source.reply(request, words));
  const sent = Option.getOrThrow(EffectArray.last(slack.messages));
  expect(structuredClone(sent.blocks)).toMatchObject([{
    type: 'rich_text', block_id: expect.stringMatching(new RegExp('^' + root + '/')),
    elements: [
      { type: 'rich_text_section', elements: [{ text: '🤖: ' }, { text: 'Plan', style: { bold: true } }] },
      { type: 'rich_text_list', style: 'bullet', indent: 0, elements: Array.from({ length: 4 }, () => ({ type: 'rich_text_section' })) },
    ],
  }]);
  // Slack splits the prefix into an emoji and punctuation, then flattens the fallback.
  const blocks = JSON.parse(JSON.stringify(sent.blocks));
  blocks[0].elements[0].elements.splice(0, 1, { type: 'emoji', name: 'robot_face', unicode: '1f916' }, { type: 'text', text: ': ' });
  slack.messages[slack.messages.length - 1] = { ...sent, blocks, text: ':robot_face:: Plan I will look up the requests. ...' };
  const resumed = restart();
  expect(Option.map(EffectArray.last(await run(() => resumed.thread(request))), (p) => p.text)).toEqual(Option.some(words));
  slack.reactors({ ts: sent.ts, name: '+1' }).add('UPERSON');
  expect(await read()).toMatchObject([{ kind: 'plan approved', text: words }]);
  expect(await read()).toEqual([]);
});

test('ordinary Slack answers keep their first bullet, nested list and links without becoming plans', async () => {
  const { slack, source, read } = setup();
  await read();
  slack.say({ text: MENTION + ' report' });
  const request = Option.getOrThrow(EffectArray.head(await read()));
  const words = '🤖: - Results\n  - See [the diff](https://example.org/diff).\n- I checked https://example.org/issue.';
  await run(() => source.reply(request, words));
  const sent = Option.getOrThrow(EffectArray.last(slack.messages));
  expect(structuredClone(sent.blocks)).toMatchObject([{ type: 'rich_text', elements: [
    { type: 'rich_text_section', elements: [{ text: '🤖:' }] },
    { type: 'rich_text_list', indent: 0 }, { type: 'rich_text_list', indent: 1 }, { type: 'rich_text_list', indent: 0 },
  ] }]);
  expect(Option.map(EffectArray.last(await run(() => source.thread(request))), (p) => p.text)).toEqual(Option.some(words));
  slack.reactors({ ts: sent.ts, name: '+1' }).add('UPERSON');
  expect(await read()).toEqual([]);
});

test('Slack link parsing, message helpers, and kind rendering handle absent and edge-case fields', () => {
  expect(slackChannelOfLink('  https://slack.com/app_redirect?channel=C123ABC  ')).toEqual(Option.some('C123ABC'));
  expect(slackChannelOfLink('https://slack.com/app_redirect')).toEqual(Option.none());
  expect(slackChannelOfLink('https://slack.com/app_redirect?channel=D123')).toEqual(Option.none());
  expect(slackChannelOfLink('https://workspace.slack.com:8443/archives/C123ABC')).toEqual(Option.none());
  expect(slackChannelOfLink('https://user@workspace.slack.com/archives/C123ABC')).toEqual(Option.none());

  expect(emojiOf('+1::skin-tone-4')).toBe('👍');
  expect(emojiOf('thumbsdown::skin-tone-2')).toBe('👎');
  expect(emojiOf('eyes')).toBe('');

  expect(humanMessage({ ts: '1.0', user: 'U1', text: 'hello' })).toBe(true);
  expect(humanMessage({ ts: '1.0', user: 'USLACKBOT', text: 'hello' })).toBe(false);
  expect(humanMessage({ ts: '1.0', user: 'U1', bot_id: 'B1', text: 'hello' })).toBe(false);
  expect(humanMessage({ ts: '1.0', user: 'U1', subtype: 'channel_join', text: 'joined' })).toBe(false);
  expect(humanMessage({ ts: '1.0', user: 'U1', subtype: 'file_share', text: 'shared' })).toBe(true);
  expect(humanMessage({ ts: '1.0', user: 'U1' })).toBe(false);

  expect(planRequest({ ts: '2.0', edited: { ts: '2.1' } }, {})).toEqual(Option.none());
  expect(requestPredatesPlan({ ts: '1.0' }, { ts: '2.0' })).toBe(true);
  expect(requestPredatesPlan({ ts: '1.0', edited: { ts: '1.5' } }, { ts: '2.0' })).toBe(true);
  expect(requestPredatesPlan({ ts: '1.0', edited: { ts: '2.5' } }, { ts: '2.0' })).toBe(false);
  expect(requestPredatesPlan({ ts: '1.0', edited: NULL }, { ts: '2.0' })).toBe(false);

  const unnamed = watchedPlace(afterRead({
    kept: NULL,
    read: { id: CHANNEL, kind: 'slack-channel', name: NULL, missing: NULL, link: 'https://slack.com/app_redirect?channel=' + CHANNEL, entries: [] },
    at: 1,
  }));
  expect(watchingLines({ state: 'watching', places: [unnamed] }, () => 'now')).toEqual([
    'Slack channel ' + CHANNEL + '  read now  https://slack.com/app_redirect?channel=' + CHANNEL,
  ]);
});
