import { afterAll, describe, expect, test } from 'bun:test';
import { Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { changeSettings, changedSettings, decodeSettings, readSettings, type CommentWatchSettings } from './settings';
import { pageOfLink } from './source/confluence-page/settings';
import { channelOfLink, isDiscordChannel } from './source/discord-channel/settings';
import { isSlackChannel } from './source/slack-channel/settings';

const doc = { kind: 'google-doc', document: 'doc-1', tabs: [{ tab: 't.1', project: 'a-project' }], tokenCommand: ['print-token', '--for', 'it'] };
const pulls = { kind: 'github-pull-requests', repositories: ['some-owner/some-repo'], authors: ['an-author'], project: 'a-project' };

test('a Doc and pull requests, read as written', () => {
  expect(Effect.runSync(decodeSettings({ sources: [{ ...doc, quotaProject: 'a-project' }, pulls] }))).toEqual({ tag: 'clanker', sources: [{ ...doc, quotaProject: 'a-project' }, pulls] } as never);
  expect(Effect.runSync(decodeSettings({ tag: 'robin', sources: [] })).tag).toBe('robin');
});

test('what is wrong is said of the source it is wrong with', () => {
  const why = (raw: unknown) => { const r = Effect.runSync(Effect.result(decodeSettings(raw))); return Result.isFailure(r) ? r.failure : ''; };
  expect(why({ sources: [doc, { kind: 'wiki' }] })).toBe("source 2's kind is none of google-doc, github-pull-requests, confluence, discord-channel, slack-channel, project");
  expect(why({ sources: [doc, { ...pulls, author: 'x' }] })).toStartWith('source 2 (github-pull-requests): ');
});

test.each([
  { name: 'a kind it does not know', raw: { sources: [{ ...doc, kind: 'wiki' }] } },
  { name: 'a mistyped key', raw: { sources: [{ ...doc, tab: ['t.2'] }] } },
  { name: 'a tab with no project to answer it', raw: { sources: [{ ...doc, tabs: [{ tab: 't.1' }] }] } },
  { name: 'a tab named twice', raw: { sources: [{ ...doc, tabs: [doc.tabs[0], doc.tabs[0]] }] } },
  { name: 'a tag with its @', raw: { tag: '@clanker', sources: [] } },
  { name: 'a tag that is no login', raw: { tag: 'two words', sources: [] } },
  { name: 'an author that is a search', raw: { sources: [{ ...pulls, authors: ['an-author repo:x/y'] }] } },
  { name: 'a Doc with no tab', raw: { sources: [{ ...doc, tabs: [] }] } },
  { name: 'a PR watch with no project', raw: { sources: [{ kind: pulls.kind, repositories: pulls.repositories, authors: pulls.authors }] } },
  { name: 'a repository in two projects', raw: { sources: [pulls, { ...pulls, repositories: ['Some-Owner/Some-Repo'], authors: ['another-author'], project: 'other' }] } },
  { name: 'no author', raw: { sources: [{ ...pulls, authors: [] }] } },
  { name: 'a repository with no owner', raw: { sources: [{ ...pulls, repositories: ['some-repo'] }] } },
  { name: 'a repository that is a path', raw: { sources: [{ ...pulls, repositories: ['some-owner/some-repo/../other'] }] } },
  { name: 'no token command', raw: { sources: [{ ...doc, tokenCommand: [] }] } },
  { name: 'a Doc named twice', raw: { sources: [doc, { ...doc, tabs: [{ tab: 't.2', project: 'a-project' }] }] } },
  { name: 'a repository named twice in two cases', raw: { sources: [pulls, { ...pulls, repositories: ['Some-Owner/Some-Repo'] }] } },
])('refused: $name', ({ raw }) => {
  expect(Result.isFailure(Effect.runSync(Effect.result(decodeSettings(raw))))).toBe(true);
});

const root = path.join(import.meta.dir, '../../../.synctest', `watch-settings-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('a settings file that names nothing to watch, or is not there, watches nothing', () => {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'skill-sync.json');
  expect(Effect.runSync(readSettings(file))).toEqual({ tag: 'clanker', sources: [] });
  fs.writeFileSync(file, JSON.stringify({ endpoint: 'https://example.invalid', machine: 'a-machine', exclude: [] }));
  expect(Effect.runSync(readSettings(file))).toEqual({ tag: 'clanker', sources: [] });
});

test.each([
  { name: 'one that is not JSON', text: '{' },
  { name: 'one whose commentWatch is wrong', text: JSON.stringify({ commentWatch: { sources: [{ kind: 'wiki' }] } }) },
])('a settings file says why it watches nothing: $name', ({ text }) => {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'broken.json');
  fs.writeFileSync(file, text);
  const read = Effect.runSync(Effect.result(readSettings(file)));
  expect(Result.isFailure(read) && read.failure).toContain(file);
});

const SITE = 'https://transcore.jira.com';
const pages = { kind: 'confluence', site: SITE, pages: [{ page: '5747802131', project: 'a-project' }] };

test('Confluence pages, read as written, beside the other kinds', () => {
  expect(Effect.runSync(decodeSettings({ sources: [doc, pulls, pages] })).sources).toEqual([doc, pulls, pages] as never);
});

test.each([
  { name: 'a site with a path', raw: { sources: [{ ...pages, site: SITE + '/wiki' }] } },
  { name: 'a site over http', raw: { sources: [{ ...pages, site: 'http://transcore.jira.com' }] } },
  { name: 'a page that is no id', raw: { sources: [{ ...pages, pages: [{ page: 'edit-v2', project: 'p' }] }] } },
  { name: 'a page with no project', raw: { sources: [{ ...pages, pages: [{ page: '1' }] }] } },
  { name: 'no pages', raw: { sources: [{ ...pages, pages: [] }] } },
  { name: 'a page named twice', raw: { sources: [pages, { ...pages, pages: [{ page: '5747802131', project: 'another' }] }] } },
])('Confluence settings refuse $name', ({ raw }) => {
  expect(Result.isFailure(Effect.runSync(Effect.result(decodeSettings(raw))))).toBe(true);
});

test.each([
  { name: 'a draft in the editor', link: SITE + '/wiki/spaces/MKTENG/pages/edit-v2/5747802131?draftShareId=x', page: '5747802131' },
  { name: 'a published page', link: SITE + '/wiki/spaces/MKTENG/pages/5695275198/Some+Title', page: '5695275198' },
  { name: 'a resumed draft', link: SITE + '/wiki/pages/resumedraft.action?draftId=5747802131&draftShareId=x', page: '5747802131' },
  { name: 'a page by its id', link: SITE + '/wiki/pages/viewpage.action?pageId=42', page: '42' },
])('the page in the link of $name', ({ link, page }) => {
  expect(pageOfLink(link)).toEqual(Option.some({ site: SITE, page }));
});

test.each([
  { name: 'a short link', link: SITE + '/wiki/x/E4CYVgE' },
  { name: 'a space', link: SITE + '/wiki/spaces/MKTENG/overview' },
  { name: 'a bare id', link: '5747802131' },
  { name: 'an http link', link: 'http://transcore.jira.com/wiki/spaces/MKTENG/pages/5' },
])('$name is no page link', ({ link }) => {
  expect(pageOfLink(link)).toEqual(Option.none());
});

describe('watching and unwatching a Confluence page', () => {
  const none: CommentWatchSettings = { tag: 'clanker', sources: [doc] as never };
  const change = (settings: CommentWatchSettings, c: Parameters<typeof changedSettings>[1]) => changedSettings(settings, c);
  test('the first page on a site starts its entry, the next joins it, and the same again changes nothing', () => {
    const one = change(none, { action: 'watch', kind: 'page', site: SITE, page: '1', project: 'p' });
    expect(one.sources).toEqual([doc, { kind: 'confluence', site: SITE, pages: [{ page: '1', project: 'p' }] }] as never);
    const two = change(one, { action: 'watch', kind: 'page', site: SITE, page: '2', project: 'p' });
    expect(two.sources[1]).toEqual({ kind: 'confluence', site: SITE, pages: [{ page: '1', project: 'p' }, { page: '2', project: 'p' }] });
    expect(change(two, { action: 'watch', kind: 'page', site: SITE, page: '2', project: 'p' })).toBe(two);
    // Watched again with another project, that project answers it.
    expect(change(two, { action: 'watch', kind: 'page', site: SITE, page: '1', project: 'q' }).sources[1]).toEqual({ kind: 'confluence', site: SITE, pages: [{ page: '1', project: 'q' }, { page: '2', project: 'p' }] });
  });
  test('unwatching takes the page off its site, the site with its last page, and on every site when none is named', () => {
    const other = 'https://other.atlassian.net';
    const both: CommentWatchSettings = { tag: 'clanker', sources: [{ kind: 'confluence', site: SITE, pages: [{ page: '1', project: 'p' }, { page: '2', project: 'p' }] }, { kind: 'confluence', site: other, pages: [{ page: '1', project: 'p' }] }] };
    expect(change(both, { action: 'unwatch', kind: 'page', page: '1', site: other }).sources).toEqual([both.sources[0]!]);
    expect(change(both, { action: 'unwatch', kind: 'page', page: '1' }).sources).toEqual([{ kind: 'confluence', site: SITE, pages: [{ page: '2', project: 'p' }] }]);
    expect(change(both, { action: 'unwatch', kind: 'page', page: '3' })).toBe(both);
  });
  test('a watch change is saved in the file, beside what is there', () => {
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'pages.json');
    fs.writeFileSync(file, JSON.stringify({ endpoint: 'https://example.invalid', commentWatch: { tag: 'robin', sources: [doc] } }), { mode: 0o600 });
    expect(Effect.runSync(changeSettings(file, { action: 'watch', kind: 'page', site: SITE, page: '1', project: 'p' }))).toBe(true);
    expect(Effect.runSync(changeSettings(file, { action: 'watch', kind: 'page', site: SITE, page: '1', project: 'p' }))).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ endpoint: 'https://example.invalid', commentWatch: { tag: 'robin', sources: [doc, { kind: 'confluence', site: SITE, pages: [{ page: '1', project: 'p' }] }] } });
    expect(Result.isFailure(Effect.runSync(Effect.result(changeSettings(file, { action: 'watch', kind: 'page', site: SITE + '/wiki', page: '1', project: 'p' }))))).toBe(true);
  });
});

const channel = { kind: 'discord-channel', channel: '1582289554248048710', project: 'a-project' };

test('a Discord channel, read as written, beside the other kinds', () => {
  expect(Effect.runSync(decodeSettings({ sources: [doc, pulls, pages, channel] })).sources).toEqual([doc, pulls, pages, channel] as never);
});

test.each([
  { name: 'a channel that is no id', raw: { sources: [{ ...channel, channel: '#agents' }] } },
  { name: 'a channel with no project', raw: { sources: [{ kind: channel.kind, channel: channel.channel }] } },
  { name: 'a mistyped key', raw: { sources: [{ ...channel, guild: '849540881090347008' }] } },
  { name: 'a token in the settings', raw: { sources: [{ ...channel, token: 'a-token' }] } },
  { name: 'a channel named twice', raw: { sources: [channel, { ...channel, project: 'another' }] } },
])('Discord settings refuse $name', ({ raw }) => {
  expect(Result.isFailure(Effect.runSync(Effect.result(decodeSettings(raw))))).toBe(true);
});

test.each([
  { name: 'a channel link', link: 'https://discord.com/channels/849540881090347008/1582289554248048710' },
  { name: 'a message link', link: 'https://discord.com/channels/849540881090347008/1582289554248048710/1582300000000000002' },
  { name: 'a direct message link', link: 'https://discord.com/channels/@me/1582289554248048710' },
  { name: 'a link from the PTB client', link: 'https://ptb.discord.com/channels/849540881090347008/1582289554248048710' },
  { name: 'a bare id', link: '1582289554248048710' },
])('the channel in $name', ({ link }) => {
  expect(channelOfLink(link)).toEqual(Option.some('1582289554248048710'));
});

test.each([
  { name: 'a server link', link: 'https://discord.com/channels/849540881090347008' },
  { name: 'another site', link: 'https://discord.example.com/channels/1/2' },
  { name: 'an http link', link: 'http://discord.com/channels/1/2' },
  { name: 'a channel name', link: '#agents' },
])('$name is no channel', ({ link }) => {
  expect(channelOfLink(link)).toEqual(Option.none());
});

describe('watching and unwatching a Discord channel', () => {
  const none: CommentWatchSettings = { tag: 'clanker', sources: [doc] as never };
  test('watching adds it, the same again changes nothing, and another project takes it over', () => {
    const one = changedSettings(none, { action: 'watch', kind: 'channel', channel: '1', project: 'p' });
    const watched = one.sources.find(isDiscordChannel)!;
    expect(watched).toEqual({ kind: 'discord-channel', channel: '1', project: 'p', watchId: expect.any(String) });
    expect(changedSettings(one, { action: 'watch', kind: 'channel', channel: '1', project: 'p' })).toBe(one);
    expect(changedSettings(one, { action: 'watch', kind: 'channel', channel: '1', project: 'q' }).sources).toEqual([doc, { ...watched, project: 'q' }] as never);
    const off = changedSettings(one, { action: 'unwatch', kind: 'channel', channel: '1' });
    expect(changedSettings(off, { action: 'watch', kind: 'channel', channel: '1', project: 'p' }).sources.find(isDiscordChannel)!.watchId).not.toBe(watched.watchId);
  });
  test('unwatching takes it out, and one not watched changes nothing', () => {
    const two = changedSettings(changedSettings(none, { action: 'watch', kind: 'channel', channel: '1', project: 'p' }), { action: 'watch', kind: 'channel', channel: '2', project: 'p' });
    expect(changedSettings(two, { action: 'unwatch', kind: 'channel', channel: '1' }).sources).toEqual([doc, two.sources[2]] as never);
    expect(changedSettings(two, { action: 'unwatch', kind: 'channel', channel: '3' })).toBe(two);
  });
  test('a watch change is saved in the file, beside what is there', () => {
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'channels.json');
    fs.writeFileSync(file, JSON.stringify({ endpoint: 'https://example.invalid', commentWatch: { sources: [doc] } }), { mode: 0o600 });
    expect(Effect.runSync(changeSettings(file, { action: 'watch', kind: 'channel', channel: '1582289554248048710', project: 'p' }))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).commentWatch.sources).toEqual([doc, { kind: 'discord-channel', channel: '1582289554248048710', project: 'p', watchId: expect.any(String) }]);
    expect(Result.isFailure(Effect.runSync(Effect.result(changeSettings(file, { action: 'watch', kind: 'channel', channel: 'general', project: 'p' }))))).toBe(true);
  });
});

test('Slack watches are unique, move between projects, reject inline tokens and unwatch independently of Discord', () => {
  const slack = { kind: 'slack-channel', channel: 'C123', project: 'p' } as const;
  const original = Effect.runSync(decodeSettings({ sources: [channel] }));
  const added = changedSettings(original, { action: 'watch', kind: 'slack', channel: 'C123', project: 'p' });
  const watched = added.sources.find(isSlackChannel)!;
  expect(watched).toMatchObject(slack);
  expect(watched).toHaveProperty('watchId');
  expect(changedSettings(added, { action: 'watch', kind: 'slack', channel: 'C123', project: 'p' })).toBe(added);
  const moved = changedSettings(added, { action: 'watch', kind: 'slack', channel: 'C123', project: 'q' });
  const redirected = moved.sources.find(isSlackChannel)!;
  expect(redirected).toMatchObject({ ...watched, project: 'q' });
  expect(redirected.generation).toBeDefined();
  const returned = changedSettings(moved, { action: 'watch', kind: 'slack', channel: 'C123', project: 'p' });
  expect(returned.sources.find(isSlackChannel)!.generation).not.toBe(redirected.generation);
  expect(changedSettings(moved, { action: 'unwatch', kind: 'slack', channel: 'C123' })).toEqual(original);
  for (const sources of [[slack, slack], [{ ...slack, token: 'secret' }], [{ ...slack, channel: 'D123' }]]) {
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeSettings({ sources }))))).toBe(true);
  }
});
