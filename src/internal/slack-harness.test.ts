import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Array as EffectArray, Effect, Option } from 'effect';
import { COMMAND_GUIDE } from './harness-commands/syntax';
import { SlackApi } from './slack/api';
import { saveSlackTokens } from './slack/credentials';
import { slackTokenFile } from './slack/app';
import { CHANNEL, FakeSlack, tokens } from './slack/fake-slack.test';
import { runSlackHarness, type SlackHarnessSettings } from './slack-harness';

const run = <A, E>(fn: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(fn));
const settings = { kind: 'slack', channel: CHANNEL, botUser: 'UCLAUDE' } as const;
let home: Option.Option<string> = Option.none();
afterEach(() => {
  Option.map(home, (dir) => rmSync(dir, { recursive: true, force: true }));
  home = Option.none();
});
const ensureHome = () => Option.getOrElse(home, () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-harness-'));
  home = Option.some(dir);
  return dir;
});
const args = (requestId: string, target: SlackHarnessSettings = settings) => ({
  home: ensureHome(), settings: target, requestId, prompt: 'Explain <@UOTHER> and <!channel>.',
  signal: new AbortController().signal,
});

function setup() {
  const slack = new FakeSlack();
  const bot = (id = 'UCLAUDE', team = 'TONE') => {
    slack.faults.push({
      on: request => request.url.includes('/api/users.info'),
      does: { answer: () => Response.json({ ok: true, user: { id, is_bot: true, team_id: team, profile: { bot_id: 'BCLAUDE' } } }) },
    });
  };
  let clock = 0;
  const api = new SlackApi({ client: slack.client(), tokens, now: () => clock += 5000 });
  const options = { api, pollMs: 5, timeoutMs: 2000 };
  const posted = async (index: number) => {
    for (let n = 0; n < 200 && !slack.posts[index]; n++) await Bun.sleep(5);
    const msg = Option.getOrThrow(EffectArray.get(slack.posts, index));
    const marker = Option.getOrThrow(EffectArray.last(msg.text.split('\n')));
    const ts = Option.getOrThrow(EffectArray.findFirst(slack.messages, m => m.text === msg.text)).ts;
    expect(marker).toMatch(/^FINAL-[a-f0-9]{24}$/);
    return { marker, ts };
  };
  return { slack, api, options, bot, posted };
}

test('the destination root and first reply survive a lost response, pagination and unrelated block IDs', async () => {
  const { slack, api } = setup();
  const root = { channel: CHANNEL, requestId: 'root:42', text: 'PR', mention: 'UOWNER',
    link: { url: 'https://github.com/company/repo/pull/42', label: 'PR 42: <@UID> | <!here>' } };
  const lose = () => slack.faults.push({ on: req => req.url.endsWith('/api/chat.postMessage'), does: 'lost' });
  lose();
  await expect(run(() => api.postOnce(root))).rejects.toBeDefined();
  const firstPost = Option.getOrThrow(EffectArray.head(slack.posts));
  expect(firstPost.text).toBe('<@UOWNER> PR <https://github.com/company/repo/pull/42|PR 42: &lt;@UID&gt; – &lt;!here&gt;>');
  const original = Option.getOrThrow(EffectArray.head(slack.messages)).ts;
  for (let i = 0; i < 4; i++) slack.say({ text: 'copy', blocks: firstPost.blocks });
  expect(await run(() => api.postOnce(root))).toBe(original);
  const reply = { channel: CHANNEL, root: original, requestId: 'brief:42', text: 'Here are the details.' };
  lose();
  await expect(run(() => api.postOnce(reply))).rejects.toBeDefined();
  expect(await run(() => api.postOnce(reply))).toBe(Option.getOrThrow(EffectArray.last(slack.messages)).ts);
  expect(slack.posts).toHaveLength(2);
  expect(Option.isNone(Option.fromUndefinedOr(firstPost.thread_ts))).toBe(true);
  expect(Option.getOrThrow(EffectArray.get(slack.posts, 1)).thread_ts).toBe(original);
});

test('a new work thread accepts only its designated bot and marked final reply, then resumes without reposting', async () => {
  const { slack, bot, options, posted } = setup();
  bot();
  const answer = runSlackHarness(args('first'), options);
  const { marker, ts } = await posted(0);
  const firstPost = Option.getOrThrow(EffectArray.head(slack.posts));
  expect(firstPost.text).toStartWith('<@UCLAUDE> Explain &lt;@UOTHER&gt; and &lt;!channel&gt;.');
  // The commands are the harness's own words, so Slack shows their syntax escaped.
  expect(firstPost.text).toContain(COMMAND_GUIDE.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  const reply = { user: 'UCLAUDE', bot_id: 'BCLAUDE', thread_ts: ts, text: marker + '\nwrong' };
  slack.say({ ...reply, user: 'UOTHER' });
  slack.say({ ...reply, bot_id: 'BANOTHER' });
  slack.say({ ...reply, bot_id: '' });
  slack.say({ ...reply, text: '  ' + marker + '\nwrong' });
  slack.say({ ...reply, text: '\n' + marker + '\nwrong' });
  slack.say({ ...reply, thread_ts: '1.2' });
  slack.say({ ...reply, text: 'Working on ' + marker });
  slack.say({ ...reply, text: marker + '\n' });
  const last = slack.say({ ...reply, text: marker + '\nReal answer' });
  // Some Slack app replies carry only bot_id and no user field.
  slack.messages[slack.messages.length - 1] = { ts: last, bot_id: 'BCLAUDE', thread_ts: ts, text: marker + '\nReal answer' };
  expect(await answer).toBe('Real answer');
  bot();
  expect(await runSlackHarness(args('first'), options)).toBe('Real answer');
  expect(slack.posts).toHaveLength(1);
});

test('a fixed execution thread serializes callers, ignores stale results and keeps request markers separate', async () => {
  const { slack, options, bot, posted } = setup();
  const root = slack.say({ text: 'execution' });
  const target = { ...settings, threadTs: root };
  bot(); bot();
  const first = runSlackHarness(args('one', target), options);
  const second = runSlackHarness(args('two', target), options);
  const a = await posted(0);
  await Bun.sleep(20);
  expect(slack.posts).toHaveLength(1);
  const respond = (marker: string, text: string) => slack.say({ user: 'UCLAUDE', bot_id: 'BCLAUDE', thread_ts: root, text: marker + '\n' + text });
  respond(a.marker, 'answer 1');
  expect(await first).toBe('answer 1');
  const b = await posted(1);
  expect(a.marker).not.toBe(b.marker);
  respond(a.marker, 'stale answer');
  respond(b.marker, 'answer 2');
  expect(await second).toBe('answer 2');
  expect(slack.posts.map(p => p.thread_ts)).toEqual([root, root]);
});

test('a timeout keeps the existing work request available for retry and cancellation stops polling', async () => {
  const { slack, options, bot, posted } = setup();
  bot();
  await expect(runSlackHarness(args('retry'), { ...options, timeoutMs: 100 })).rejects.toBeDefined();
  const { marker, ts } = await posted(0);
  slack.say({ user: 'UCLAUDE', bot_id: 'BCLAUDE', thread_ts: ts, text: marker + '\nDone' });
  bot();
  expect(await runSlackHarness(args('retry'), options)).toBe('Done');
  expect(slack.posts).toHaveLength(1);
  const controller = new AbortController();
  bot();
  const pending = runSlackHarness({ ...args('cancel'), signal: controller.signal }, options);
  await posted(1);
  controller.abort();
  await expect(pending).rejects.toBeDefined();
  const count = slack.requests.length;
  await Bun.sleep(20);
  expect(slack.requests.length).toBe(count);
});

test('a failed history read allows a later send, but a lost post response permits only recovery', async () => {
  const { slack, bot, options } = setup();
  const input = args('preflight');
  Effect.runSync(saveSlackTokens({ file: slackTokenFile(input.home), tokens }));
  const transport = { client: slack.client(), timeoutMs: 3000 };
  slack.faults.push({ on: req => req.url.includes('/api/conversations.history'), does: 'unreachable' });
  bot();
  await expect(runSlackHarness(input, transport)).rejects.toBeDefined();
  expect(slack.posts).toHaveLength(0);
  slack.faults.push({ on: req => req.url.endsWith('/api/chat.postMessage'), does: 'lost' });
  bot();
  await expect(runSlackHarness(input, transport)).rejects.toBeDefined();
  expect(slack.posts).toHaveLength(1);
  slack.messages.length = 0;
  bot();
  await expect(runSlackHarness(input, options)).rejects.toThrow('not confirmed');
  expect(slack.posts).toHaveLength(1);
});

test.each(['fresh', 'fixed'])('a lost %s send survives stale history, client restart and a delayed answer', async mode => {
  const { slack, bot, options, posted } = setup();
  const target: SlackHarnessSettings = mode === 'fixed' ? { ...settings, threadTs: slack.say({ text: 'execution' }) } : settings;
  const input = args('lost', target);
  slack.faults.push({ on: req => req.url.endsWith('/api/chat.postMessage'), does: 'lost' });
  bot();
  await expect(runSlackHarness(input, options)).rejects.toBeDefined();
  const { marker, ts } = await posted(0);
  const sent = Option.getOrThrow(Option.fromUndefinedOr(slack.messages.pop()));
  bot();
  await expect(runSlackHarness(input, options)).rejects.toThrow('not confirmed');
  expect(slack.posts).toHaveLength(1);
  slack.messages.push(sent);
  const sentBlocks = Option.getOrThrow(Option.fromUndefinedOr(sent.blocks));
  for (let i = 0; i < 4; i++) slack.say({ text: 'copy', blocks: sentBlocks, ...(target.threadTs ? { thread_ts: target.threadTs } : {}) });
  slack.say({ user: 'UCLAUDE', thread_ts: Option.getOrElse(Option.fromUndefinedOr(target.threadTs), () => ts), text: marker + '\nRecovered' });
  let clock = 0;
  const api = new SlackApi({ client: slack.client(), tokens, now: () => clock += 5000 });
  bot();
  expect(await runSlackHarness(input, { ...options, api })).toBe('Recovered');
  expect(slack.posts).toHaveLength(1);
});

test('concurrent duplicate callers share one post and a changed prompt cannot reuse its request ID', async () => {
  const { slack, bot, options, posted } = setup();
  const input = args('duplicate');
  bot(); bot();
  const first = runSlackHarness(input, options);
  const second = runSlackHarness(input, options);
  const { marker, ts } = await posted(0);
  slack.say({ user: 'UCLAUDE', thread_ts: ts, text: marker + '\nFirst' });
  expect(await Promise.all([first, second])).toEqual(['First', 'First']);
  bot();
  await expect(runSlackHarness({ ...input, prompt: 'Changed' }, options)).rejects.toThrow('Conflicting');
  expect(slack.posts).toHaveLength(1);
});

test('a late final after timeout answers only its original request in a shared thread', async () => {
  const { slack, bot, options, posted } = setup();
  const threadTs = slack.say({ text: 'execution' });
  const target = { ...settings, threadTs };
  bot();
  await expect(runSlackHarness(args('slow', target), { ...options, timeoutMs: 70 })).rejects.toBeDefined();
  const slow = await posted(0);
  bot();
  const next = runSlackHarness(args('next', target), options);
  const current = await posted(1);
  slack.say({ user: 'UCLAUDE', thread_ts: threadTs, text: slow.marker + '\nLate' });
  slack.say({ user: 'UCLAUDE', thread_ts: threadTs, text: current.marker + '\nCurrent' });
  expect(await next).toBe('Current');
  bot();
  expect(await runSlackHarness(args('slow', target), options)).toBe('Late');
  expect(slack.posts).toHaveLength(2);
});

test('a queued caller can time out without later posting in the fixed thread', async () => {
  const { slack, bot, options, posted } = setup();
  const threadTs = slack.say({ text: 'execution' });
  const target = { ...settings, threadTs };
  bot(); bot();
  const first = runSlackHarness(args('first', target), options);
  const { marker } = await posted(0);
  const queued = runSlackHarness(args('queued', target), { ...options, timeoutMs: 30 }).then(() => 'sent', () => 'expired');
  const result = await Promise.race([queued, Bun.sleep(120).then(() => 'still waiting')]);
  slack.say({ user: 'UCLAUDE', thread_ts: threadTs, text: marker + '\nDone' });
  expect(await first).toBe('Done');
  await queued;
  expect(result).toBe('expired');
  expect(slack.posts).toHaveLength(1);
});

test('invalid channel, threadTs, request, self, unauthorized workspace and non-member channels fail before posting', async () => {
  const { slack, options, bot } = setup();
  await expect(runSlackHarness(args('1', { ...settings, channel: 'D123' }), options)).rejects.toThrow('Invalid');
  await expect(runSlackHarness(args('1b', { ...settings, threadTs: 'not-a-ts' }), options)).rejects.toThrow('Invalid');
  await expect(runSlackHarness(args('1c', { ...settings, threadTs: '' }), options)).rejects.toThrow('Invalid');
  await expect(runSlackHarness({ ...args('1d'), requestId: '   ' }, options)).rejects.toThrow('Invalid');
  await expect(runSlackHarness({ ...args('1e'), prompt: '   ' }, options)).rejects.toThrow('Invalid');
  bot('UAGENT');
  await expect(runSlackHarness(args('2', { ...settings, botUser: 'UAGENT' }), options)).rejects.toBeDefined();
  bot('UCLAUDE', 'TOTHER');
  await expect(runSlackHarness(args('3'), options)).rejects.toBeDefined();
  bot();
  slack.channel.is_member = false;
  await expect(runSlackHarness(args('4'), options)).rejects.toBeDefined();
  expect(slack.posts).toHaveLength(0);
});

test('recovery handles unmatched final history pages and detects stalled history pagination', async () => {
  const { slack, bot, options } = setup();
  const input = args('stalled-history');
  slack.faults.push({ on: req => req.url.endsWith('/api/chat.postMessage'), does: 'lost' });
  bot();
  await expect(runSlackHarness(input, options)).rejects.toBeDefined();
  slack.messages.length = 0;
  slack.faults.push({
    on: req => req.url.includes('/api/conversations.history'),
    does: { answer: () => Response.json({ ok: true, messages: [{ ts: '2000000001.000012', user: 'UPERSON', text: 'other' }], has_more: false }) },
  });
  bot();
  await expect(runSlackHarness(input, options)).rejects.toThrow('not confirmed');
  slack.faults.push({
    on: req => req.url.includes('/api/conversations.history'),
    does: { answer: () => Response.json({ ok: true, messages: [{ ts: '2000000001.000012', user: 'UPERSON', text: 'other' }], has_more: true }) },
  });
  slack.faults.push({
    on: req => req.url.includes('/api/conversations.history'),
    does: { answer: () => Response.json({ ok: true, messages: [{ ts: '2000000001.000012', user: 'UPERSON', text: 'other' }], has_more: false }) },
  });
  bot();
  await expect(runSlackHarness(input, options)).rejects.toThrow('Slack history did not advance');
});

test('Claude Tag preserves the marker line only in its rich text and appends session controls', async () => {
  const { slack, options, bot, posted } = setup();
  bot();
  const answer = runSlackHarness(args('ready'), options);
  const { marker, ts } = await posted(0);
  slack.say({
    user: 'UCLAUDE', bot_id: 'BCLAUDE', thread_ts: ts, text: marker + ' READY',
    blocks: [
      { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
        { type: 'text', text: marker }, { type: 'text', text: '\n' }, { type: 'text', text: 'READY' },
      ] }] },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Claude session' }] },
      { type: 'context_actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Configure' } }] },
    ],
  });
  expect(await answer).toBe('READY');
});

test('Claude Tag list items keep separate bullets, labels and evidence links', async () => {
  const { slack, options, bot, posted } = setup();
  bot();
  const answer = runSlackHarness(args('links'), options);
  const { marker, ts } = await posted(0);
  const links = [
    { text: 'Issue', url: 'https://github.com/company/repo/issues/12' },
    { text: 'Fix', url: 'https://github.com/company/repo/blob/abcd/src/index.ts#L23' },
  ];
  slack.say({
    user: 'UCLAUDE', bot_id: 'BCLAUDE', thread_ts: ts, text: marker + ' Issue Fix',
    blocks: [{ type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: marker + '\n' }] },
      { type: 'rich_text_list', style: 'bullet', elements: links.map(link => ({
        type: 'rich_text_section', elements: [{ type: 'link', ...link }],
      })) },
    ] }],
  });
  const lines = (await answer).split('\n');
  expect(lines).toHaveLength(2);
  for (const [index, link] of links.entries()) {
    expect(lines[index]).toMatch(/^[-*•] /);
    expect(lines[index]).toContain(link.text);
    expect(lines[index]).toContain(link.url);
  }
});

test('a Slack PR brief retains bold headings, inline code, nested bullets and labeled links', async () => {
  const { slack, options, bot, posted } = setup();
  bot();
  const answer = runSlackHarness({ ...args('brief'), markdown: true }, options);
  const { marker, ts } = await posted(0);
  slack.say({
    user: 'UCLAUDE', bot_id: 'BCLAUDE', thread_ts: ts, text: marker + ' Tests Evidence',
    blocks: [{ type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: marker + '\n' }, { type: 'text', text: 'Tests', style: { bold: true } }] },
      { type: 'rich_text_list', style: 'bullet', elements: [{ type: 'rich_text_section', elements: [
        { type: 'text', text: 'Flag ' }, { type: 'text', text: 'assets_grid', style: { code: true } },
      ] }] },
      { type: 'rich_text_list', style: 'bullet', indent: 1, elements: [{ type: 'rich_text_section', elements: [
        { type: 'link', text: 'Evidence', url: 'https://example.org/test' },
      ] }] },
    ] }],
  });
  expect(await answer).toBe('**Tests**\n• Flag `assets_grid`\n  • [Evidence](https://example.org/test)');
});
