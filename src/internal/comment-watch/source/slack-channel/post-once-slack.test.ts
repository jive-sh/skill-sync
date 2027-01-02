import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { SlackApi } from '../../../slack/api';
import { CHANNEL, FakeSlack, tokens } from './fake-slack.test';
import { slackBrief } from '../../../slack/format';

const pr = { channel: CHANNEL, requestId: 'pr-root:42', text: 'PR',
  link: { url: 'https://github.com/org/repo/pull/42', label: 'org/repo#42' } };
const harness = { channel: CHANNEL, requestId: 'harness:42', mention: 'UCLAUDE', text: 'Review <!channel> & <@UOTHER>' };
const method = (name: string) => (r: Request) => new URL(r.url).pathname === '/api/' + name;

function fixture() {
  const slack = new FakeSlack();
  let time = 0;
  // Recreate the client on each attempt to exercise recovery after a restart.
  const api = () => new SlackApi({ client: slack.client(), tokens, now: () => time += 5000,
    slack: { teamId: 'TONE', botUser: 'UAGENT', appId: 'AAPP' } });
  const post = (input: Parameters<SlackApi['postOnce']>[0]) => Effect.runPromise(Effect.gen(() => api().postOnce(input)));
  const find = (input: Parameters<SlackApi['findPost']>[0]) => Effect.runPromise(Effect.gen(() => api().findPost(input)));
  const answer = (name: string, body: object) => slack.faults.push({
    on: method(name), does: { answer: () => Response.json({ ok: true, ...body }) },
  });
  return { slack, post, find, answer };
}

test('a PR root survives a title edit and copied markers with contradictory sender IDs', async () => {
  const { slack, post } = fixture();
  const root = await post(pr);
  const blocks = Option.getOrThrow(EffectArray.head(slack.posts)).blocks;
  slack.say({ thread_ts: root, text: 'reply' });
  slack.say({ blocks, user: 'UOTHER', bot_id: 'BAGENT' });
  slack.say({ blocks, user: 'UAGENT', bot_id: 'BOTHER' });
  slack.say({ blocks, user: 'UAGENT', bot_id: 'BAGENT', app_id: 'AOTHER' });
  expect(await post({ ...pr, link: { ...pr.link, label: 'Renamed' } })).toBe(root);
  expect(slack.posts).toHaveLength(1);
});

test('a harness request follows opaque history cursors through empty pages to a bot-only root', async () => {
  const { slack, post, answer } = fixture();
  const root = await post(harness);
  expect(slack.posts[0]).toMatchObject({ text: '<@UCLAUDE> Review &lt;!channel&gt; &amp; &lt;@UOTHER&gt;', parse: 'none',
    unfurl_links: false, unfurl_media: false });
  answer('conversations.history', { messages: [], response_metadata: { next_cursor: 'opaque+cursor=' } });
  answer('conversations.history', { messages: [{ ts: root, bot_id: 'BAGENT', blocks: Option.getOrThrow(EffectArray.head(slack.posts)).blocks }] });
  expect(await post(harness)).toBe(root);
  const page = Option.getOrThrow(EffectArray.last(slack.requests.filter(method('conversations.history'))));
  expect(new URL(page.url).searchParams.get('cursor')).toBe('opaque+cursor=');
  expect(slack.posts).toHaveLength(1);
});

test('a repeated history cursor cannot cause another post', async () => {
  const { slack, post, answer } = fixture();
  for (const ts of ['3.0', '2.0']) answer('conversations.history', { messages: [{ ts }], response_metadata: { next_cursor: 'same' } });
  await expect(post(pr)).rejects.toMatchObject({ _tag: 'ServiceUnavailable' });
  expect(slack.posts).toHaveLength(0);
});

test.each(['fresh', 'fixed'])('read-only recovery of a %s harness request waits for a lost post to appear', async mode => {
  const { slack, post, find } = fixture();
  const input = mode === 'fresh' ? harness : { ...harness, root: slack.say({ text: 'work' }) };
  slack.faults.push({ on: method('chat.postMessage'), does: 'lost' });
  await expect(post(input)).rejects.toMatchObject({ _tag: 'ServiceUnavailable' });
  const sent = Option.getOrThrow(Option.fromUndefinedOr(slack.messages.pop()));
  expect(Option.fromUndefinedOr(await find(input))).toEqual(Option.none());
  slack.messages.push(sent);
  expect(await find(input)).toBe(sent.ts);
  expect(slack.requests.filter(method('chat.postMessage'))).toHaveLength(1);
});

test('a brief with a lost receipt recovers only the marked reply in the requested thread', async () => {
  const { slack, post } = fixture();
  const root = slack.say({ text: 'PR' });
  const brief = { channel: CHANNEL, root, requestId: 'pr-brief:42', ...slackBrief('## Tests\n- Pass') };
  slack.say({ thread_ts: root, text: 'other' });
  slack.faults.push({ on: method('chat.postMessage'), does: 'lost' });
  await expect(post(brief)).rejects.toMatchObject({ _tag: 'ServiceUnavailable' });
  const reply = Option.getOrThrow(EffectArray.last(slack.messages));
  const replyBlocks = Option.getOrThrow(Option.fromUndefinedOr(reply.blocks));
  slack.messages[0] = { ts: root, user: 'UAGENT', thread_ts: root, blocks: replyBlocks };
  slack.messages[1] = { ts: Option.getOrThrow(EffectArray.get(slack.messages, 1)).ts, user: 'UOTHER', bot_id: 'BAGENT', thread_ts: root, blocks: replyBlocks };
  expect(await post(brief)).toBe(reply.ts);
  expect(slack.posts).toHaveLength(1);
});

test('a reply cannot be used as a thread parent', async () => {
  const { slack, post } = fixture();
  const parent = slack.say({ text: 'PR' });
  const root = slack.say({ thread_ts: parent, text: 'reply' });
  await expect(post({ ...harness, root })).rejects.toMatchObject({ _tag: 'ServiceUnavailable' });
  expect(slack.posts).toHaveLength(0);
});

test('missing or contradictory Slack confirmations never count as a delivered thread request', async () => {
  const { slack, post, answer } = fixture();
  const root = slack.say({ text: 'work' });
  const ts = await post({ ...harness, root });
  const message = Option.getOrThrow(Option.fromUndefinedOr(slack.messages.pop()));
  for (const receipt of [
    { channel: CHANNEL }, { ts }, { ts, channel: 'COTHER' }, { channel: CHANNEL, ts: root },
    { channel: CHANNEL, ts, message: { ...message, thread_ts: '1.0' } },
    { channel: CHANNEL, ts, message: { ...message, ts: '1.0' } },
    { channel: CHANNEL, ts, message: { ...message, blocks: [] } },
    { channel: CHANNEL, ts, message: { ...message, user: 'UOTHER' } },
  ]) {
    answer('chat.postMessage', receipt);
    await expect(post({ ...harness, root })).rejects.toMatchObject({ _tag: 'ServiceUnavailable' });
  }
  answer('chat.postMessage', { channel: CHANNEL, ts, message });
  expect(await post({ ...harness, root })).toBe(ts);
  expect(slack.faults).toHaveLength(0);
  expect(slack.posts).toHaveLength(1);
});

test('invalid thread, request, link and rich text inputs cannot send a channel message or trigger mentions', async () => {
  const { slack, post } = fixture();
  for (const input of [
    { ...harness, root: '' }, { ...harness, root: 'invalid' }, { ...harness, requestId: ' ' },
    { ...pr, link: { ...pr.link, url: 'https://user:secret@example.com/' } },
    { channel: CHANNEL, requestId: 'brief', text: 'brief', blocks: [{ type: 'rich_text' as const, elements: [
      { type: 'rich_text_section', elements: [{ type: 'broadcast', range: 'channel' }] },
    ] }] },
  ]) await expect(post(input)).rejects.toMatchObject({ _tag: 'Refused' });
  expect(slack.posts).toHaveLength(0);
});
