import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlackApi } from '../slack/api';
import { CHANNEL, FakeSlack, tokens } from '../slack/fake-slack.test';
import type { ICommentRouterTransport } from '../comment-router';
import { makePrWatch } from './engine';
import { delivery, reviewScans } from './service';
import { prSettings, type Rule } from './settings';
import { prWatchingLines } from './watching';

const rule: Rule = {
  id: 'work', organization: 'acme', needsMyReview: true, needsTeamReview: false, intakeChannels: [],
  destination: 'reviews', mention: 'UREADER', onFirstRun: 'recordExisting',
  brief: { skill: 'pr-brief', harness: 't3' }, draftReview: false,
};
const settings = prSettings({ pullRequestWatch: { pollSeconds: 60, rules: [rule] } }, {
  channels: [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL }], harnesses: { t3: { kind: 't3', project: 'project' } },
});
const NONE = Option.getOrNull(Option.none());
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

test('direct review → one Slack root → T3 receipt survives restart → one first reply → a follow-up opens nothing more', async () => {
  const { home, fake, io, requests } = fixture();
  const pull = { id: 'PR1', head: 'feedface', number: 42, title: 'hello', repository: 'acme/repo', url: 'https://github.com/acme/repo/pull/42' };
  let eligible = false;
  const start = () => makePrWatch({ ...settings.watch, home, ...io }, {
    viewer: async () => 'me', reviews: async () => eligible ? [pull] : [], lookup: async () => pull,
  });
  let watch = await start();
  const poll = async () => { await watch.poll(); await watch.idle(); };
  try {
    await poll();
    eligible = true;
    await poll();
    await watch.stop();
    watch = await start();
    await poll();
    expect(fake.posts).toHaveLength(1);
    expect(Option.getOrThrow(EffectArray.head(fake.posts)).text).toBe('<@UREADER> PR <https://github.com/acme/repo/pull/42|acme/repo#42 hello>');
    expect(requests).toHaveLength(1);
    const { delivery, route } = Option.getOrThrow(EffectArray.head(requests));
    expect(route).toEqual({ project: 'project', thread: { kind: 'pull request', url: pull.url } });
    expect(delivery.message).toContain(pull.head);
    const output = Option.getOrThrow(Option.flatMap(Option.fromNullOr(delivery.message.match(/renaming it to (.+\.md) with permissions/)), m => EffectArray.get(m, 1)));
    writeFileSync(output, '• The change fixes a concrete issue.', { mode: 0o600 });
    await poll();
    await poll();
    expect(fake.posts).toHaveLength(2);
    const root = Option.getOrThrow(EffectArray.head(fake.messages)).ts;
    const reply = Option.getOrThrow(EffectArray.get(fake.posts, 1));
    expect(reply.thread_ts).toBe(root);
    expect(reply.text).toStartWith('• The change');
    fake.say({ thread_ts: root, text: '<@UAGENT> What happens on a retry?' });
    await poll();
    expect(fake.posts).toHaveLength(2);
    expect(requests).toHaveLength(1);
  } finally { await watch.stop(); }
});

test('Slack intake skips old roots, bot output and ordinary replies and reads past one page', async () => {
  const { io, fake } = fixture();
  const read = (after: Option.Option<string>) => io.readIntake({ channel: CHANNEL, after: Option.getOrNull(after), rule, signal: new AbortController().signal });
  const first = fake.say({ text: 'old' });
  expect(await read(Option.none())).toEqual({ texts: [], cursor: first });
  fake.say({ text: 'one' });
  fake.say({ text: 'skip', bot_id: 'BAGENT' });
  fake.say({ text: 'skip', thread_ts: first });
  const last = fake.say({ text: 'two' });
  expect(await read(Option.some(first))).toEqual({ texts: ['two', 'one'], cursor: last });
});

test('what PR Watch is watching is a line for each rule, or for why none runs', () => {
  const at = (time: string) => time;
  expect(prWatchingLines({ state: 'watching', rules: [
    { id: 'work', organization: 'acme', destination: CHANNEL, harness: 't3', inputs: ['direct'], login: 'me', matches: 2, lastRead: '2', failing: NONE },
    { id: 'team', organization: 'acme', destination: CHANNEL, harness: 't3', inputs: ['team'], login: NONE, matches: NONE, lastRead: NONE,
      failing: { since: '1', reason: 'GitHub denied access' } },
  ] }, at)).toEqual([
    expect.stringMatching(/^PR Watch work .*2 matched  read 2$/), expect.stringMatching(/^PR Watch team .*GitHub denied access/),
  ]);
  expect(prWatchingLines({ state: 'not watching', reason: 'no such channel' }, at)).toEqual(['PR Watch is not running: no such channel']);
  expect(prWatchingLines({ state: 'nothing set up' }, at)).toEqual([]);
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
  const post = Option.getOrThrow(EffectArray.head(fake.posts));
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

test('Slack drafting sees only the destination’s current requests and delivery state without another GitHub call', async () => {
  const { home, io } = fixture();
  const { context, status, onScan } = reviewScans(settings);
  const existing = { id: 'PR1', head: 'abc', number: 1, title: 'untrusted request', repository: 'acme/repo', url: 'https://github.com/acme/repo/pull/1' };
  const fresh = { ...existing, id: 'PR2', number: 2, url: 'https://github.com/acme/repo/pull/2' };
  let matches = [existing];
  let reads = 0;
  let failing = false;
  const draft = Promise.withResolvers<string>();
  const drafting = Promise.withResolvers<void>();
  const watch = await makePrWatch({
    ...settings.watch, home, ...io, onScan, report: () => {},
    draft: async () => { drafting.resolve(); return draft.promise; },
  }, {
    viewer: async () => 'alice',
    reviews: async () => {
      reads++;
      if (failing) throw Error('private error');
      return matches;
    },
    lookup: async () => fresh,
  });
  try {
    expect(Option.isNone(Option.fromUndefinedOr(await context('COTHER')))).toBe(true);
    expect(await context(CHANNEL)).toContain('First scan pending');
    await watch.poll();
    matches = [existing, fresh];
    await watch.poll();
    await drafting.promise;
    const before = Option.getOrThrow(Option.fromUndefinedOr(await context(CHANNEL)));
    expect(before).toContain('Rule work in acme');
    expect(before).toContain('direct requests');
    expect(before).toContain('account alice');
    expect(before).toContain(existing.url + ' (review requested, recorded on first scan without a thread)');
    expect(before).toContain(fresh.url + ' (review requested, thread opened, brief pending)');
    expect(before).not.toContain(existing.title);
    expect(reads).toBe(2);
    draft.resolve('Review');
    await watch.idle();
    expect(await context(CHANNEL)).toContain(fresh.url + ' (review requested, brief published)');
    expect(reads).toBe(3);
    expect(Option.isNone(Option.fromUndefinedOr(await context('COTHER')))).toBe(true);
    expect(status()[0]).not.toHaveProperty('sample');
    matches = [fresh];
    await watch.poll();
    expect(await context(CHANNEL)).not.toContain(existing.url);
    failing = true;
    await watch.poll();
    expect(await context(CHANNEL)).toContain('Latest scan failed');
    expect(await context(CHANNEL)).not.toContain(fresh.url);
    expect(await context(CHANNEL)).not.toContain('private error');
  } finally { await watch.stop(); }
});

test('review context labels partial results and caps large queues without leaking unrelated rules', async () => {
  const { home, io } = fixture();
  const intake = { ...rule, id: 'incoming', needsMyReview: false, intakeChannels: ['CIN'], onFirstRun: 'includeExisting' as const };
  const other = { ...rule, id: 'unrelated', destination: 'discord', mention: '123' };
  const config = prSettings({ pullRequestWatch: { rules: [intake, other] } }, {
    channels: [
      { id: 'reviews', kind: 'slack-channel', channel: CHANNEL },
      { id: 'discord', kind: 'discord-channel', channel: '123' },
    ], harnesses: { t3: { kind: 't3', project: 'project' } },
  });
  const { context, onScan } = reviewScans(config);
  const url = 'https://github.com/acme/repo/pull/';
  const watch = await makePrWatch({
    home, ...io, ...config.watch, rules: [intake], onScan, report: () => {},
    readIntake: async () => ({ texts: Array.from({ length: 15 }, (_, i) => url + (i + 1)), cursor: '1.0' }),
    draft: async () => NONE,
  }, {
    viewer: async () => 'alice',
    reviews: async () => [],
    lookup: async ({ number, repository }) => {
      if (number === 2) throw Error('lookup failed');
      return { id: 'P' + number, repository, number, url: url + number, title: 'untrusted', head: 'abc' };
    },
  });
  try {
    await watch.poll();
    await watch.idle();
    const text = Option.getOrThrow(Option.fromUndefinedOr(await context(CHANNEL)));
    expect(Option.isNone(Option.fromUndefinedOr(await context('123')))).toBe(true);
    expect(text).not.toContain('unrelated');
    expect(text).toContain('intake link');
    expect(text).toContain('14 matches');
    expect(text).toContain('Some intake links could not be verified');
    expect(text).toContain('4 more matches omitted');
    expect(text).not.toContain(url + '2 ');
    expect(text).toContain('thread pending');
    expect(text.length).toBeLessThan(2400);
    await watch.stop();
    expect(await context(CHANNEL)).toContain('delivery status unknown');
  } finally { await watch.stop(); }
});

test('threadLink validates Slack workspace URLs and timestamps, and empty intake falls back to prior cursor or 0', async () => {
  const { io } = fixture();
  const scans = reviewScans(settings);
  expect(scans.threadLink('https://acme.slack.com/archives/C1/p1', CHANNEL, '1700000000.000100'))
    .toBe(`https://acme.slack.com/archives/${CHANNEL}/p1700000000000100`);
  expect(Option.isNone(Option.fromUndefinedOr(scans.threadLink('http://acme.slack.com/archives/C1/p1', CHANNEL, '1700000000.000100')))).toBe(true);
  expect(Option.isNone(Option.fromUndefinedOr(scans.threadLink('https://example.com/archives/C1/p1', CHANNEL, '1700000000.000100')))).toBe(true);
  expect(Option.isNone(Option.fromUndefinedOr(scans.threadLink('not-a-url', CHANNEL, '1700000000.000100')))).toBe(true);
  expect(Option.isNone(Option.fromUndefinedOr(scans.threadLink('https://acme.slack.com/archives/C1/p1', CHANNEL, 'not-a-ts')))).toBe(true);

  const signal = new AbortController().signal;
  expect(await io.readIntake({ channel: CHANNEL, after: NONE, rule, signal })).toEqual({ texts: [], cursor: '0' });
  expect(await io.readIntake({ channel: CHANNEL, after: '123.456', rule, signal })).toEqual({ texts: [], cursor: '123.456' });
});
