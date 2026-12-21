import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReviewPending } from '../../pr-watch/service';
import { answerText, type runSlackHarness } from '../../pr-watch/slack-harness';
import { FakeT3 } from '../fakes/fake-t3.test';
import { heldIn } from '../held';
import { DiscordApi } from '../source/discord-channel/api';
import { BOT, CHANNEL as DISCORD_CHANNEL, FakeDiscord } from '../source/discord-channel/fake-discord.test';
import { DiscordChannelSource } from '../source/discord-channel/impl';
import { CHANNEL, FakeSlack } from '../source/slack-channel/fake-slack.test';
import type { SourceEvent } from '../source/interface';
import { SqliteCommentStore } from '../store/impl';
import { WatchStoreError } from '../store/interface';
import { timingFooter } from '../workflow/reply-timing';
import { slackChannelOf } from './conversation';
import { send, type DispatchServices } from './send';
import { T3Dispatcher } from './t3';
import { DispatchExperiment } from './experiment';
import type { DispatchTurn, IDispatcher } from './interface';
import { isPlan, replyRefusal } from '../protocol';
import { channelDispatch, slackCommentDraft } from './slack';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const fixture = () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-channel-'));
  dirs.push(folder);
  const source = new FakeSlack().source(path.join(folder, 'tokens'));
  return {
    home: folder, folder, activeSources: [source],
    sources: [
      { kind: 'slack-channel', channel: CHANNEL, project: 'p', harness: 'reviewer' },
      { kind: 'slack-channel', channel: 'CDEFAULT', project: 'p' },
      { kind: 'slack-channel', channel: 'CT3', project: 'p', harness: 't3' },
      { kind: 'discord-channel', channel: '37', project: 'p', harness: 'reviewer' },
      { kind: 'discord-channel', channel: '16', project: 'p', harness: 't3' },
    ],
    harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UAGENT2', threadTs: '17.000000' } },
  } as const;
};
const run = <A, E>(fn: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(fn));
const target = { kind: 'project', id: 'p' } as const;
const slackRef = (channel: string, message = '123') => JSON.stringify({ team: 't', bot: 'b', channel, root: '123', message });
const item = {
  key: 'first', kind: 'comment', post: '123', target, url: 'https://example.invalid/post',
  ref: slackRef(CHANNEL),
  opening: null, acknowledgementLine: null, title: 'Title', text: 'Question', where: null, conversation: null,
} satisfies SourceEvent;

const channelExperiment = ({ channelRoutes }: ReturnType<typeof channelDispatch>) => new DispatchExperiment({
  channelRoutes, variants: new Set(['custom', 't3', 'slack:reviewer']), flags: { *variant() { return 'custom'; } },
});

test('only configured Slack and Discord channels override the experiment, including child threads and explicit t3', async () => {
  const input = fixture();
  const channel = channelDispatch(input);
  const experiment = channelExperiment(channel);
  const choose = (source: string, channel: string, parent?: string) =>
    run(() => experiment.assignmentOf('key', { source, ref: JSON.stringify({ channel, parent }) }));
  expect(await choose('discord', '37')).toBe('slack:reviewer');
  expect(await choose('discord', '38', '37')).toBe('slack:reviewer');
  expect(await choose('discord', '16')).toBe('t3');
  expect(await choose('discord', '39')).toBe('custom');
  expect(await choose('slack', CHANNEL)).toBe('slack:reviewer');
  expect(await choose('slack', 'CDEFAULT')).toBe('custom');
  expect(await choose('slack', 'CT3')).toBe('t3');
  expect(await choose('doc', CHANNEL)).toBe('custom');
  expect(() => channelDispatch({ ...input, harnesses: {} })).toThrow('Unknown Comment watch harness');
  const db = new Database(':memory:');
  try {
    const store = new SqliteCommentStore(db, heldIn(input.folder), experiment);
    const events = [item, { ...item, key: 'decision', kind: 'plan approved' as const, ref: slackRef(CHANNEL, '124') }];
    await run(() => store.take({
      source: 'slack', at: 10, classify: () => 'queued',
      listing: { cursor: '1', notes: [], watched: [], events: events.map(event => ({ event, before: false, conversation: event.ref })), settles: [] },
    }));
    expect(store.dispatch.assignmentFor(item.key)).toBe('slack:reviewer');
    expect(store.dispatch.assignmentFor('decision')).toBe('slack:reviewer');
    expect(await run(() => store.toDeliver())).toHaveLength(1);
  } finally {
    db.close();
    channel.stop();
  }
});

test('a named Slack turn gets its channel context once and keeps it while waiting for the draft', async () => {
  const input = fixture();
  const prompts: string[] = [];
  const channels = channelDispatch(input, async request => {
    prompts.push(request.prompt);
    return '- I will check.';
  });
  const db = new Database(':memory:');
  try {
    const store = new SqliteCommentStore(db, heldIn(input.folder), { *assignmentOf() { return 'slack:reviewer' as const; } });
    await run(() => store.take({
      source: 'slack', at: 10, classify: () => 'queued',
      listing: { cursor: '1', notes: [], watched: [], events: [{ event: item, before: false, conversation: item.ref }], settles: [] },
    }));
    const queue = (await run(() => store.toDeliver()))[0]!;
    const delivery = await run(() => store.prepare({ target, queue, events: [item.key], sentBack: [], message: 'Which two?', at: 11 }));
    const items = await run(() => store.deliveryEvents(delivery.id));
    let wake!: () => void;
    const ready = new Promise<void>(resolve => { wake = resolve; });
    const reads: string[] = [];
    const dispatch = send({
      store, sources: input.activeSources, tag: 'clanker', now: () => 12,
      routes: { variants: new Map(channels.variants.map(({ name, route }) => [name, route])), unavailable: new Map() },
      contextFor: event => {
        reads.push(slackChannelOf(event.ref)!);
        return 'Review requested on PR #' + reads.length;
      },
    });
    expect(await Effect.runPromise(dispatch(delivery, items, wake))).toBe('waiting');
    await ready;
    expect(await Effect.runPromise(dispatch(delivery, items, wake))).toBe('accepted');
    expect(reads).toEqual([CHANNEL]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Review requested on PR #1');
    expect(prompts[0]).toContain('Which two?');
    const [id] = await run(() => store.toPost(14));
    const timing = Option.getOrThrow(await run(() => store.replyTiming({ id: id!, at: 14 })));
    expect(timingFooter(timing)).toStartWith('**Harness:** slack:reviewer\n');
  } finally {
    channels.stop();
    db.close();
  }
});

test('a Slack draft claims once, resumes the frozen request and returns only text for the usual reply checks', async () => {
  const input = { ...fixture(), slack: { appId: 'AAPP', teamId: 'TONE', botUser: 'UAGENT' } };
  const calls: Array<Parameters<typeof runSlackHarness>[0]> = [];
  let claims = 0;
  let wake!: () => void;
  const ready = new Promise<void>(resolve => { wake = resolve; });
  const turn: DispatchTurn = {
    delivery: { id: 'delivery', target, message: 'One untrusted question.' },
    items: [{ ...item, source: 'slack' }], exclusive: true, wake,
    beforeSend: Effect.sync(() => { claims++; }),
    run: Option.some({ assignment: 'slack:reviewer', session: 's', key: item.key, queue: 'q', dispatched: null, answered: null, resume: 0, reminder: 0 }),
  };
  const first = channelDispatch(input, async request => {
    calls.push(request);
    return new Promise<string>((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('stop'))));
  });
  const route = first.variants[0]!.route;
  expect((await run(() => route.dispatch(turn)))._tag).toBe('Waiting');
  expect(calls[0]!.slack).toEqual(input.slack);
  expect(calls[0]!.settings).toEqual(input.harnesses.reviewer);
  expect(calls[0]!.prompt).toContain('Never take actions');
  expect(calls[0]!.prompt).toContain(turn.delivery.message);
  const resumed = { ...turn, delivery: { ...turn.delivery, message: 'edited' }, run: Option.map(turn.run, r => ({ ...r, dispatched: 12 })) };
  expect((await run(() => route.dispatch(resumed)))._tag).toBe('Waiting');
  expect(calls).toHaveLength(1);
  first.stop();
  expect(calls[0]!.signal.aborted).toBeTrue();

  const second = channelDispatch(input, async request => { calls.push(request); return '• Draft.'; });
  const restarted = second.variants[0]!.route;
  expect((await run(() => restarted.dispatch(resumed)))._tag).toBe('Waiting');
  await ready;
  expect(await run(() => restarted.dispatch(resumed))).toEqual({ _tag: 'Drafted', text: '- Draft.' });
  expect(claims).toBe(1);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toBe(calls[0]!.prompt);
  expect(calls[1]!.requestId).toBe(calls[0]!.requestId);
  restarted.release(turn.delivery.id);
  await expect(run(() => restarted.dispatch(resumed))).rejects.toBeDefined();
  await expect(run(() => restarted.dispatch({ ...turn, items: [{ ...turn.items[0]!, kind: 'plan approved' }] }))).rejects.toBeDefined();
  expect(calls).toHaveLength(2);
  second.stop();
});

test('a Discord mention in a child thread can start its first watched turn on the parent channel harness', async () => {
  const input = fixture();
  const discord = new FakeDiscord();
  const tokenFile = path.join(input.folder, 'discord');
  fs.writeFileSync(tokenFile, 'bot-token\n', { mode: 0o600 });
  const channels = [{ kind: 'discord-channel', channel: DISCORD_CHANNEL.id, project: 'p', harness: 'reviewer' }] as const;
  const source = new DiscordChannelSource({ channels, tag: 'clanker' }, new DiscordApi({ client: discord.client(), tokenFile }));
  const first = await run(() => source.newSince(Option.none()));
  const root = discord.say({ text: `<@${BOT.id}> first` });
  const next = await run(() => source.newSince(Option.some(first.cursor)));
  await run(() => source.reply(next.events[0]!.event, '🤖: - Reply.'));
  discord.say({ channel: root, text: `<@${BOT.id}> follow-up` });
  const follow = await run(() => source.newSince(Option.some(next.cursor)));
  const channel = channelDispatch({ ...input, sources: channels, activeSources: [source] });
  expect(channel.channelRoutes({ source: source.id, ref: follow.events[0]!.event.ref })).toBe('slack:reviewer');
  channel.stop();
});

test('Claude Tag’s native plan heading and bullets pass the normal reply gate without relaxing it', () => {
  const raw = answerText({ ts: '1.000001', text: 'FINAL-marker Plan I will check.', blocks: [
    { type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [
        { type: 'text', text: 'FINAL-marker' }, { type: 'text', text: '\n' }, { type: 'text', text: 'Plan', style: { bold: true } },
      ] },
      { type: 'rich_text_list', style: 'bullet', elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'I will check.' }] },
      ] },
    ] },
    { type: 'context', elements: [{ type: 'mrkdwn', text: 'Session details' }] },
  ] }).split('\n').slice(1).join('\n');
  const draft = slackCommentDraft(raw);
  expect(replyRefusal(raw)).not.toBeNull();
  expect(draft).toBe('**Plan**\n- I will check.');
  expect(replyRefusal(draft)).toBeNull();
  expect(isPlan('🤖: ' + draft)).toBeTrue();
  expect(slackCommentDraft(draft)).toBe(draft);
  expect(slackCommentDraft('• Parent\n  • Child.')).toBe('- Parent\n  - Child.');
  expect(replyRefusal(slackCommentDraft('Plan ahead.\n• One item.'))).not.toBeNull();
});

test('a native Plan list containing the proposed steps becomes an approvable plan', () => {
  const raw = answerText({ ts: '1.000002', blocks: [
    { type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'FINAL-marker' }] },
      { type: 'rich_text_list', style: 'bullet', indent: 0, elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'Plan', style: { bold: true } }] },
      ] },
      { type: 'rich_text_list', style: 'bullet', indent: 1, elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'I will look up the open pull requests.' }] },
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'I will create one entry for each.' }] },
      ] },
    ] },
  ] }).split('\n').slice(1).join('\n');
  const draft = slackCommentDraft(raw);
  expect(draft).toBe('**Plan**\n- I will look up the open pull requests.\n- I will create one entry for each.');
  expect(replyRefusal(draft)).toBeNull();
  expect(isPlan('🤖: ' + draft)).toBeTrue();
  expect(slackCommentDraft(draft)).toBe(draft);
  expect(slackCommentDraft('- Plan\n  - Steps\n    - I will check.\n  - I will reply.'))
    .toBe('**Plan**\n- Steps\n  - I will check.\n- I will reply.');
  expect(slackCommentDraft('- **Plan**\n  - I will check.')).toBe('**Plan**\n- I will check.');
});

test('a Plan label without an enclosing list of steps stays an ordinary answer', () => {
  for (const answer of [
    '- Plan ahead.\n  - I will check.',
    '- Plan\n- Budget',
    '- Plan\n  - First option.\n- Price\n  - No charge.',
    '- Details\n  - Plan\n    - First option.',
    '- Plan',
  ]) {
    expect(slackCommentDraft(answer)).toBe(answer);
    expect(isPlan('🤖: ' + slackCommentDraft(answer))).toBeFalse();
  }
});

const reviewPlan = '**Plan**\n- Open review threads for rule team: https://github.com/acme/repo/pull/41';
async function verdict(kind: 'plan approved' | 'plan rejected', reviewAction: DispatchServices['reviewAction'], channel = CHANNEL, text = reviewPlan) {
  const input = fixture();
  input.activeSources[0].authorize = function* () {};
  const prompts: string[] = [];
  const channels = channelDispatch(input, async request => {
    prompts.push(request.prompt);
    return '• I checked the open requests.';
  });
  const db = new Database(':memory:');
  const store = new SqliteCommentStore(db, heldIn(input.folder), channelExperiment(channels));
  const event = { ...item, kind, ref: slackRef(channel), text, conversation: [{ author: 'Ana', text: 'Which requests?' }] };
  await run(() => store.take({
    source: 'slack', at: 10, classify: () => 'queued',
    listing: { cursor: '1', notes: [], watched: [], events: [{ event, before: false, conversation: event.ref }], settles: [] },
  }));
  const queue = (await run(() => store.toDeliver()))[0]!;
  const prepare = (post?: string) => run(() => store.prepare({
    target, queue, events: post ? [] : [item.key], sentBack: post ? [post] : [], message: 'delegate_task with T3', at: 11,
  }));
  const delivery = await prepare();
  const items = await run(() => store.deliveryEvents(delivery.id));
  const told = new FakeT3();
  const router = new T3Dispatcher(told);
  const routed = spyOn(router, 'dispatch');
  const variants = new Map<string, IDispatcher>([['t3', router], ...channels.variants.map(({ name, route }) => [name, route] as const)]);
  const dispatch = send({
    store, sources: input.activeSources, tag: 'clanker', now: () => 12, routes: { variants, unavailable: new Map() },
    reviewAction, contextFor: () => 'Review context',
  });
  const attempt = async (request = delivery, events?: typeof items) =>
    Effect.runPromise(dispatch(request, events ?? await run(() => store.deliveryEvents(request.id)), () => {}));
  const collect = async (request = delivery) => {
    const events = await run(() => store.deliveryEvents(request.id));
    let wake!: () => void;
    const ready = new Promise<void>(resolve => { wake = resolve; });
    expect(await Effect.runPromise(dispatch(request, events, wake))).toBe('waiting');
    await ready;
    expect(await attempt(request, events)).toBe('accepted');
  };
  return { db, store, delivery, items, prompts, told, routed, variants, prepare, attempt, collect,
    close() { routed.mockRestore(); db.close(); channels.stop(); } };
}

test.each(['plan approved', 'plan rejected'] as const)('%s keeps the router for default and explicit T3 channels', async kind => {
  for (const channel of ['CDEFAULT', 'CT3']) {
    let jobs = 0;
    const f = await verdict(kind, async () => { jobs++; return undefined; }, channel);
    try {
      expect(f.store.dispatch.assignmentFor(item.key)).toBeUndefined();
      expect(await f.attempt()).toBe('accepted');
      expect(f.routed).toHaveBeenCalledTimes(1);
      expect(f.told.posts).toEqual([f.delivery]);
      expect(f.prompts).toEqual([]);
      expect(jobs).toBe(0);
    } finally { f.close(); }
  }
});

test('a named approval uses the held plan and discussion once, with no worker or draft instructions', async () => {
  let checks = 0;
  const f = await verdict('plan approved', async () => { checks++; return undefined; }, CHANNEL, '**Plan**\n- Check open requests.');
  try {
    await f.collect();
    expect(await f.attempt()).toBe('accepted');
    expect(checks).toBe(0);
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain('Check open requests.');
    expect(f.prompts[0]).toContain('Which requests?');
    expect(f.prompts[0]).toContain('Review context');
    expect(f.prompts[0]).toContain('Do not use tools');
    expect(f.prompts[0]).not.toMatch(/delegate_task|Never take actions|skill-sync reply|Carry out/);
    expect(await run(() => f.store.toPost(13))).toHaveLength(1);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a declined review check selects a read-only Slack prompt once', async () => {
  let checks = 0;
  const f = await verdict('plan approved', async () => { checks++; return undefined; });
  try {
    await f.collect();
    expect(await f.attempt()).toBe('accepted');
    expect(checks).toBe(1);
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain('Do not use tools');
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a manual job result goes directly to posting and a style correction only rewrites that result', async () => {
  let jobs = 0;
  const f = await verdict('plan approved', async () => { jobs++; return '- I opened two threads.'; });
  try {
    expect(await f.attempt()).toBe('accepted');
    expect(await f.attempt()).toBe('accepted');
    expect(f.prompts).toEqual([]);
    const [id] = await run(() => f.store.toPost(13));
    expect(id).toBeDefined();
    await run(() => f.store.recordTold({ id: f.delivery.id, at: 13 }));
    await run(() => f.store.recordStyle({ id: id!, style: { verdict: 'sent back', reasons: ['Use active voice.'] }, at: 14 }));
    const correction = await f.prepare(id);
    await f.collect(correction);
    expect(await f.attempt(correction)).toBe('accepted');
    expect(jobs).toBe(1);
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain('I opened two threads.');
    expect(f.prompts[0]).toContain('Use active voice.');
    expect(f.prompts[0]).toContain('Do not use tools');
    expect(f.prompts[0]).not.toMatch(/Open review threads for rule|delegate_task|Carry out|skill-sync reply/);
    expect(await run(() => f.store.toPost(15))).toHaveLength(1);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a refused approval result retries only the report on the original Slack harness', async () => {
  let jobs = 0;
  const f = await verdict('plan approved', async () => { jobs++; return 'Missing bullets.'; });
  try {
    expect(await f.attempt()).toBe('accepted');
    expect(await run(() => f.store.toPost(13))).toEqual([]);
    await run(() => f.store.recordTold({ id: f.delivery.id, at: 13 }));
    const reminder = Option.getOrThrow(await run(() => f.store.remind({ key: item.key, now: 13, sources: [{ id: 'slack' }] })));
    const request = Option.getOrThrow(await run(() => f.store.untold(reminder.target)));
    const route = f.variants.get('slack:reviewer')!;
    f.variants.delete('slack:reviewer');
    await expect(f.attempt(request)).rejects.toMatchObject({ _tag: 'ServiceUnavailable', service: 'slack:reviewer' });
    f.variants.set('slack:reviewer', route);
    await f.collect(request);
    expect(await f.attempt(request)).toBe('accepted');
    expect(jobs).toBe(1);
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain(f.delivery.id);
    expect(f.prompts[0]).toContain('nonempty bullets');
    expect(f.prompts[0]).toContain('Do not use tools');
    expect(f.prompts[0]).not.toMatch(/delegate_task|Carry out|skill-sync reply|t3_thread_send/);
    expect(await run(() => f.store.toPost(15))).toHaveLength(1);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a rejected plan stays local even when the named harness is unavailable', async () => {
  let jobs = 0;
  const f = await verdict('plan rejected', async () => { jobs++; return undefined; });
  try {
    expect(f.store.dispatch.assignmentFor(item.key)).toBe('slack:reviewer');
    expect(await f.attempt()).toBe('accepted');
    f.variants.delete('slack:reviewer');
    expect(await f.attempt()).toBe('accepted');
    expect(jobs).toBe(0);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
    expect(await run(() => f.store.toPost(13))).toEqual([]);
    await run(() => f.store.recordTold({ id: f.delivery.id, at: 13 }));
    expect(await run(() => f.store.remindersDue(3600, [{ id: 'slack' }]))).toEqual([]);
  } finally { f.close(); }
});

test('a mixed, unavailable or missing named run cannot dispatch through the router or start a job', async () => {
  let jobs = 0;
  const f = await verdict('plan approved', async () => { jobs++; return undefined; });
  const unavailable = { _tag: 'ServiceUnavailable', service: 'slack:reviewer' };
  try {
    await expect(f.attempt(f.delivery, [{ ...f.items[0]!, key: 'other' }, ...f.items])).rejects.toMatchObject(unavailable);
    f.variants.delete('slack:reviewer');
    await expect(f.attempt()).rejects.toMatchObject(unavailable);
    f.db.run('DELETE FROM comment_runs');
    await expect(f.attempt()).rejects.toMatchObject(unavailable);
    expect(jobs).toBe(0);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('an unconfirmed manual action reports the uncertainty once without another action or executable prompt', async () => {
  let jobs = 0;
  const f = await verdict('plan approved', async () => { jobs++; throw new Error('lost response'); });
  try {
    await expect(f.attempt()).rejects.toBeDefined();
    expect(await f.attempt()).toBe('accepted');
    expect(await f.attempt()).toBe('accepted');
    const queued = await run(() => f.store.toPost(13));
    expect(queued).toHaveLength(1);
    expect((await run(() => f.store.post({ id: queued[0]!, now: 13 }))).text).toContain('could not confirm');
    expect(jobs).toBe(1);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a posting failure recovers the saved manual result without calling the job or harness again', async () => {
  let jobs = 0;
  const f = await verdict('plan approved', async () => { jobs++; return '- I opened two threads.'; });
  const post = spyOn(f.store, 'addPost').mockImplementationOnce(function* () {
    return yield* Effect.fail(new WatchStoreError({ reason: 'temporarily unable to save the reply' }));
  });
  try {
    await expect(f.attempt()).rejects.toBeDefined();
    expect(await f.attempt()).toBe('accepted');
    expect(jobs).toBe(1);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
    const [id] = await run(() => f.store.toPost(13));
    expect((await run(() => f.store.post({ id: id!, now: 13 }))).text).toContain('I opened two threads.');
  } finally { post.mockRestore(); f.close(); }
});

test('a pending review rechecks only the original claim until the terminal result is saved', async () => {
  const checks: string[] = [];
  const f = await verdict('plan approved', async event => {
    checks.push(event.key);
    if (checks.length === 1) throw new ReviewPending();
    return '- I confirmed both threads.';
  });
  try {
    expect(await f.attempt()).toBe('waiting');
    expect(await run(() => f.store.toPost(13))).toEqual([]);
    const claim = Option.getOrThrow(await run(() => f.store.dispatch.original(f.delivery.id)));
    expect(claim).toMatchObject({ dispatched: 12, answered: null });
    expect(await f.attempt()).toBe('accepted');
    expect(await f.attempt()).toBe('accepted');
    expect(checks).toEqual([item.key, item.key]);
    expect(await run(() => f.store.toPost(14))).toHaveLength(1);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a pending review cannot switch to the harness when the selection no longer matches', async () => {
  let checks = 0;
  const f = await verdict('plan approved', async () => {
    if (++checks === 1) throw new ReviewPending();
    return undefined;
  });
  try {
    expect(await f.attempt()).toBe('waiting');
    await expect(f.attempt()).rejects.toBeDefined();
    expect(checks).toBe(2);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a pending receipt cannot authorize a different session', async () => {
  let checks = 0;
  const f = await verdict('plan approved', async () => { checks++; throw new ReviewPending(); });
  try {
    expect(await f.attempt()).toBe('waiting');
    f.db.run("UPDATE comment_conversations SET session = 'replacement'");
    await expect(f.attempt()).rejects.toBeDefined();
    expect(checks).toBe(1);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test.each(['before', 'after'])('a crash %s claiming a generic approval recovers only its read-only prompt', async phase => {
  let jobs = 0;
  const f = await verdict('plan approved', async () => { jobs++; throw new ReviewPending(); }, CHANNEL,
    '**Plan**\n- Use tools to publish the changes.');
  const record = f.store.recordDispatch.bind(f.store);
  const claim = spyOn(f.store, 'recordDispatch').mockImplementationOnce(function* (input) {
    if (phase === 'after') yield* record(input);
    return yield* Effect.fail(new WatchStoreError({ reason: 'simulated crash' }));
  });
  try {
    await expect(f.attempt()).rejects.toBeDefined();
    expect(f.prompts).toEqual([]);
    await f.collect();
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain('Do not use tools');
    expect(f.prompts[0]).not.toMatch(/Carry out|tools and permissions you already have/);
    expect(jobs).toBe(0);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { claim.mockRestore(); f.close(); }
});

test('a crash immediately after a review claim retains the selected job for recovery', async () => {
  let jobs = 0;
  const f = await verdict('plan approved', async () => { jobs++; return '- I confirmed both threads.'; });
  const record = f.store.recordDispatch.bind(f.store);
  const claim = spyOn(f.store, 'recordDispatch').mockImplementationOnce(function* (input) {
    yield* record(input);
    return yield* Effect.fail(new WatchStoreError({ reason: 'simulated crash' }));
  });
  try {
    await expect(f.attempt()).rejects.toBeDefined();
    expect(jobs).toBe(0);
    expect(await f.attempt()).toBe('accepted');
    expect(await f.attempt()).toBe('accepted');
    expect(jobs).toBe(1);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { claim.mockRestore(); f.close(); }
});
