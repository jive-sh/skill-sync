import { afterEach, expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlackApi } from '../comment-watch/source/slack-channel/api';
import { CHANNEL, FakeSlack, tokens } from '../comment-watch/source/slack-channel/fake-slack.test';
import type { ICommentRouterTransport } from '../comment-watch/t3';
import { makePrWatch } from './engine';
import { delivery } from './service';
import { prSettings, type Rule } from './settings';

const rule: Rule = {
  id: 'work', organization: 'acme', needsMyReview: true, needsTeamReview: false, intakeChannels: [],
  destination: 'reviews', mention: 'UREADER', onFirstRun: 'recordExisting',
  brief: { skill: 'pr-brief', harness: 't3' }, draftReview: false,
};
const settings = prSettings({ pullRequestWatch: { pollSeconds: 60, rules: [rule] } }, {
  tag: 'clanker', sources: [{ id: 'reviews', kind: 'slack-channel', project: 'project', channel: CHANNEL }],
});
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'reviews-'));
  dirs.push(home);
  const fake = new FakeSlack();
  let time = 0;
  const slack = new SlackApi({ client: fake.client(), tokens, now: () => time += 5000 });
  const requests: Parameters<ICommentRouterTransport['send']>[0][] = [];
  const transport: ICommentRouterTransport = { *send(req) { yield* req.delivery.beforeSend; requests.push(req); } };
  return { home, requests, fake, io: delivery({ home, settings, transport, slack }) };
}

test('direct review → one Slack root → T3 receipt survives restart → one first reply → human follow-up', async () => {
  const { home, fake, io, requests } = fixture();
  const source = fake.source(join(home, 'tokens'));
  const baseline = await Effect.runPromise(Effect.gen(() => source.newSince(Option.none())));
  const pull = { id: 'PR1', head: 'feedface', number: 42, title: 'hello', repository: 'acme/repo', url: 'https://github.com/acme/repo/pull/42' };
  let eligible = false;
  const start = () => makePrWatch({ ...settings.watch, home, ...io }, {
    viewer: async () => 'me', reviews: async () => eligible ? [pull] : [], lookup: async () => pull,
  });
  let watch = start();
  const poll = async () => { await watch.poll(); await watch.idle(); };
  try {
    await poll();
    eligible = true;
    await poll();
    watch.stop();
    watch = start();
    await poll();
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0]?.text).toBe('<@UREADER> PR <https://github.com/acme/repo/pull/42|acme/repo#42 hello>');
    expect(requests).toHaveLength(1);
    const { delivery, route } = requests[0]!;
    expect(route).toEqual({ project: 'project', thread: { kind: 'pull request', url: pull.url } });
    expect(delivery.message).toContain(pull.head);
    const output = delivery.message.match(/renaming it to (.+\.md) with permissions/)![1]!;
    writeFileSync(output, '• The change fixes a concrete issue.', { mode: 0o600 });
    await poll();
    await poll();
    expect(fake.posts).toHaveLength(2);
    const root = fake.messages[0]!.ts;
    expect(fake.posts[1]!.thread_ts).toBe(root);
    expect(fake.posts[1]!.text).toStartWith('• The change');
    fake.say({ thread_ts: root, text: '<@UAGENT> What happens on a retry?' });
    const next = await Effect.runPromise(Effect.gen(() => source.newSince(Option.some(baseline.cursor))));
    expect(next.events).toHaveLength(1);
  } finally { watch.stop(); }
});

test('Slack intake skips old roots, bot output and ordinary replies and reads past one page', async () => {
  const { io, fake } = fixture();
  const read = (after: string | null) => io.readIntake({ channel: CHANNEL, after, rule, signal: new AbortController().signal });
  const first = fake.say({ text: 'old' });
  expect(await read(null)).toEqual({ texts: [], cursor: first });
  fake.say({ text: 'one' });
  fake.say({ text: 'skip', bot_id: 'BAGENT' });
  fake.say({ text: 'skip', thread_ts: first });
  const last = fake.say({ text: 'two' });
  expect(await read(first)).toEqual({ texts: ['two', 'one'], cursor: last });
});

test('watching distinguishes a successful GitHub scan from a Slack failure', async () => {
  const { watchingLines } = await import('../comment-watch/watched');
  const lines = watchingLines({
    state: 'watching',
    places: [{ kind: 'slack-channel', name: null, channel: CHANNEL, link: 'https://example.com', lastRead: null,
      failing: { since: '1', reason: 'Slack denied access' } }],
    reviews: [{ id: 'work', organization: 'acme', destination: CHANNEL, harness: 't3', inputs: ['direct'], login: 'me',
      matches: 2, lastRead: '2', failing: null }],
  }, time => time);
  expect(lines[0]).toContain('Slack denied access');
  expect(lines[1]).toContain('PR Watch work');
  expect(lines[1]).toContain('2 matched  read 2');
});

test('Slack briefs keep headings, nested bullets and linked evidence after a lost post receipt', async () => {
  const { io, fake } = fixture();
  const thread = fake.say({ text: 'Review this PR' });
  const code = 'https://github.com/acme/repo/blob/abc/src/panel.tsx#L10-L23';
  const url = 'https://github.com/acme/repo/pull/42';
  const publish = () => io.publish({
    rule, thread, key: 'pr42', signal: new AbortController().signal,
    pr: { head: 'abc', number: 42, title: 'Panel', repository: 'acme/repo', url },
    brief: [
      'PR #42', '', '**Current behavior**',
      '• The `grid` flag was introduced by [#42](' + url + ').',
      '• The panel changed (' + code + ').',
      '  • See the tests.',
      '',
      '## Risks',
      '1. Quoted from the PR: <!here> <@UOTHER> & [unsafe](javascript:alert).',
    ].join('\n'),
  });
  fake.faults.push({ on: req => req.url.endsWith('/api/chat.postMessage'), does: 'lost' });
  await expect(publish()).rejects.toBeDefined();
  await publish();
  expect(fake.posts).toHaveLength(1);
  const post = fake.posts[0]!;
  expect(post.text).toContain('Current behavior\n• The grid flag was introduced by #42.\n• The panel changed (panel.tsx:10–23).');
  expect(post.text).toContain('&lt;!here&gt; &lt;@UOTHER&gt; &amp;');
  expect(post.blocks).toEqual([{
    type: 'rich_text', block_id: expect.stringMatching(/^skill-sync-/), elements: [
      { type: 'rich_text_section', elements: [
        { type: 'text', text: 'PR #42' }, { type: 'text', text: '\n\n' }, { type: 'text', text: 'Current behavior', style: { bold: true } },
      ] },
      { type: 'rich_text_list', style: 'bullet', indent: 0, elements: [
        { type: 'rich_text_section', elements: [
          { type: 'text', text: 'The ' }, { type: 'text', text: 'grid', style: { code: true } },
          { type: 'text', text: ' flag was introduced by ' }, { type: 'link', text: '#42', url }, { type: 'text', text: '.' },
        ] },
        { type: 'rich_text_section', elements: [
          { type: 'text', text: 'The panel changed (' }, { type: 'link', text: 'panel.tsx:10–23', url: code }, { type: 'text', text: ').' },
        ] },
      ] },
      { type: 'rich_text_list', style: 'bullet', indent: 1, elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'See the tests.' }] },
      ] },
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Risks', style: { bold: true } }] },
      { type: 'rich_text_list', style: 'ordered', indent: 0, elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'Quoted from the PR: <!here> <@UOTHER> & [unsafe](javascript:alert).' }] },
      ] },
    ],
  }]);
});
