import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { answerText, type runSlackHarness } from '../../pr-watch/slack-harness';
import { heldIn } from '../held';
import { DiscordApi } from '../source/discord-channel/api';
import { BOT, CHANNEL as DISCORD_CHANNEL, FakeDiscord } from '../source/discord-channel/fake-discord.test';
import { DiscordChannelSource } from '../source/discord-channel/impl';
import { CHANNEL, FakeSlack } from '../source/slack-channel/fake-slack.test';
import type { SourceEvent } from '../source/interface';
import { SqliteCommentStore } from '../store/impl';
import { timingFooter } from '../workflow/reply-timing';
import { slackChannelOf } from './conversation';
import { send } from './send';
import { DispatchExperiment } from './experiment';
import type { DispatchTurn } from './interface';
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
      { kind: 'discord-channel', channel: '37', project: 'p', harness: 'reviewer' },
      { kind: 'discord-channel', channel: '16', project: 'p', harness: 't3' },
    ],
    harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UAGENT2', threadTs: '17.000000' } },
  } as const;
};
const run = <A, E>(fn: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(fn));
const target = { kind: 'project', id: 'p' } as const;
const item = {
  key: 'first', kind: 'comment', post: '123', target, url: 'https://example.invalid/post',
  ref: JSON.stringify({ team: 't', bot: 'b', channel: CHANNEL, root: '123', message: '123' }),
  opening: null, acknowledgementLine: null, title: 'Title', text: 'Question', where: null, conversation: null,
} satisfies SourceEvent;

test('only configured Slack and Discord channels override the experiment, including child threads and explicit t3', async () => {
  const input = fixture();
  const channel = channelDispatch(input);
  const experiment = new DispatchExperiment({
    channelRoutes: channel.channelRoutes, variants: new Set(['custom', 't3', 'slack:reviewer']), flags: { *variant() { return 'custom'; } },
  });
  const choose = (source: string, channel: string, parent?: string) =>
    run(() => experiment.assignmentOf('key', { source, ref: JSON.stringify({ channel, parent }) }));
  expect(await choose('discord', '37')).toBe('slack:reviewer');
  expect(await choose('discord', '38', '37')).toBe('slack:reviewer');
  expect(await choose('discord', '16')).toBe('t3');
  expect(await choose('discord', '39')).toBe('custom');
  expect(await choose('slack', CHANNEL)).toBe('slack:reviewer');
  expect(await choose('doc', CHANNEL)).toBe('custom');
  expect(() => channelDispatch({ ...input, harnesses: {} })).toThrow('Unknown Comment watch harness');
  const db = new Database(':memory:');
  try {
    const store = new SqliteCommentStore(db, heldIn(input.folder), experiment);
    const events = [item, { ...item, key: 'decision', kind: 'plan approved' as const }];
    await run(() => store.take({
      source: 'slack', at: 10, classify: () => 'queued',
      listing: { cursor: '1', notes: [], watched: [], events: events.map(event => ({ event, before: false, conversation: event.ref })), settles: [] },
    }));
    expect(db.query('SELECT key, assignment FROM comment_routes JOIN comment_conversations USING(conversation)').all())
      .toEqual([{ key: 'first', assignment: 'slack:reviewer' }]);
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
