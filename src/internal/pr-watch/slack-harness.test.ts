import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { SlackApi } from '../comment-watch/source/slack-channel/api';
import { CHANNEL, FakeSlack, tokens } from '../comment-watch/source/slack-channel/fake-slack.test';
import { runSlackHarness, type SlackHarnessSettings } from './slack-harness';

const run = <A, E>(fn: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(fn));
const settings = { kind: 'slack', channel: CHANNEL, botUser: 'UCLAUDE' } as const;
const args = (requestId: string, target: SlackHarnessSettings = settings) => ({
  home: '/unused', settings: target, requestId, prompt: 'Explain <@UOTHER> and <!channel>.',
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
    const msg = slack.posts[index]!;
    const marker = msg.text.split('\n').at(-1)!;
    const ts = slack.messages.find(m => m.text === msg.text)!.ts;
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
  expect(slack.posts[0]!.text).toBe('<@UOWNER> PR <https://github.com/company/repo/pull/42|PR 42: &lt;@UID&gt; – &lt;!here&gt;>');
  const original = slack.messages[0]!.ts;
  for (let i = 0; i < 4; i++) slack.say({ text: 'copy', blocks: slack.posts[0]!.blocks });
  expect(await run(() => api.postOnce(root))).toBe(original);
  const reply = { channel: CHANNEL, root: original, requestId: 'brief:42', text: 'Here are the details.' };
  lose();
  await expect(run(() => api.postOnce(reply))).rejects.toBeDefined();
  expect(await run(() => api.postOnce(reply))).toBe(slack.messages.at(-1)!.ts);
  expect(slack.posts).toHaveLength(2);
  expect(slack.posts[0]!.thread_ts).toBeUndefined();
  expect(slack.posts[1]!.thread_ts).toBe(original);
});

test('a new work thread accepts only its designated bot and marked final reply, then resumes without reposting', async () => {
  const { slack, bot, options, posted } = setup();
  bot();
  const answer = runSlackHarness(args('first'), options);
  const { marker, ts } = await posted(0);
  expect(slack.posts[0]!.text).toStartWith('<@UCLAUDE> Explain &lt;@UOTHER&gt; and &lt;!channel&gt;.');
  const reply = { user: 'UCLAUDE', bot_id: 'BCLAUDE', thread_ts: ts, text: marker + '\nwrong' };
  slack.say({ ...reply, user: 'UOTHER' });
  slack.say({ ...reply, bot_id: 'BANOTHER' });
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

test('invalid channel, self, unauthorized workspace and non-member channels fail before posting', async () => {
  const { slack, options, bot } = setup();
  await expect(runSlackHarness(args('1', { ...settings, channel: 'D123' }), options)).rejects.toThrow('Invalid');
  bot('UAGENT');
  await expect(runSlackHarness(args('2', { ...settings, botUser: 'UAGENT' }), options)).rejects.toBeDefined();
  bot('UCLAUDE', 'TOTHER');
  await expect(runSlackHarness(args('3'), options)).rejects.toBeDefined();
  bot();
  slack.channel.is_member = false;
  await expect(runSlackHarness(args('4'), options)).rejects.toBeDefined();
  expect(slack.posts).toHaveLength(0);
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
