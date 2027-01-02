import { afterAll, describe, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { changeSettings, changedSettings, decodeSettings, readSettings, readWatchSettings, watchHarnessOption, type CommentWatchSettings } from './settings';
import { pageOfLink } from './source/confluence-page/settings';
import { channelOfLink, isDiscordChannel } from './source/discord-channel/settings';
import { isSlackChannel } from './source/slack-channel/settings';

const doc = { kind: 'google-doc', document: 'doc-1', tabs: ['t.1'], tokenCommand: ['print-token', '--for', 'it'] };
const pulls = { kind: 'github-pull-requests', repositories: ['some-owner/some-repo'], authors: ['an-author'] };
const harnesses = { t3: { kind: 't3', project: 'a-project' } };

test('a Doc and pull requests, read as written', () => {
  expect(Effect.runSync(decodeSettings({ harness: 't3', sources: [{ ...doc, quotaProject: 'a-project' }, pulls] }))).toEqual({ tag: 'clanker', harness: 't3', sources: [{ ...doc, quotaProject: 'a-project' }, pulls] } as never);
  expect(Effect.runSync(decodeSettings({ tag: 'robin', harness: 't3', sources: [] })).tag).toBe('robin');
});

test('what is wrong is said of the source it is wrong with', () => {
  const why = (raw: unknown) => { const r = Effect.runSync(Effect.result(decodeSettings(raw))); return Result.isFailure(r) ? r.failure : ''; };
  expect(why({ harness: 't3', sources: [doc, { kind: 'wiki' }] })).toBe("source 2's kind is none of google-doc, github-pull-requests, confluence, discord-channel, slack-channel, jira, linear, github-projects, figma");
  expect(why({ harness: 't3', sources: [doc, { ...pulls, author: 'x' }] })).toStartWith('source 2 (github-pull-requests): ');
});

test.each([
  { name: 'a kind it does not know', raw: { harness: 't3', sources: [{ ...doc, kind: 'wiki' }] } },
  { name: 'a mistyped key', raw: { harness: 't3', sources: [{ ...doc, tab: ['t.2'] }] } },
  { name: 'a tab named twice', raw: { harness: 't3', sources: [{ ...doc, tabs: [doc.tabs[0], doc.tabs[0]] }] } },
  { name: 'a tag with its @', raw: { tag: '@clanker', harness: 't3', sources: [] } },
  { name: 'a tag that is no login', raw: { tag: 'two words', harness: 't3', sources: [] } },
  { name: 'an author that is a search', raw: { harness: 't3', sources: [{ ...pulls, authors: ['an-author repo:x/y'] }] } },
  { name: 'a Doc with no tab', raw: { harness: 't3', sources: [{ ...doc, tabs: [] }] } },
  { name: 'no author', raw: { harness: 't3', sources: [{ ...pulls, authors: [] }] } },
  { name: 'a repository with no owner', raw: { harness: 't3', sources: [{ ...pulls, repositories: ['some-repo'] }] } },
  { name: 'a repository that is a path', raw: { harness: 't3', sources: [{ ...pulls, repositories: ['some-owner/some-repo/../other'] }] } },
  { name: 'no token command', raw: { harness: 't3', sources: [{ ...doc, tokenCommand: [] }] } },
  { name: 'a Doc named twice', raw: { harness: 't3', sources: [doc, { ...doc, tabs: ['t.1', 't.2'] }] } },
  { name: 'a repository named twice in two cases', raw: { harness: 't3', sources: [pulls, { ...pulls, repositories: ['Some-Owner/Some-Repo'] }] } },
])('refused: $name', ({ raw }) => {
  expect(Result.isFailure(Effect.runSync(Effect.result(decodeSettings(raw))))).toBe(true);
});

const root = path.join(import.meta.dir, '../../../.synctest', `watch-settings-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('a settings file that names nothing to watch, or is not there, watches nothing', () => {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'skill-sync.json');
  expect(Effect.runSync(readSettings(file))).toEqual({ tag: 'clanker', sources: [] });
  fs.writeFileSync(file, JSON.stringify({ endpoint: 'https://example.invalid', exclude: [] }));
  expect(Effect.runSync(readSettings(file))).toEqual({ tag: 'clanker', sources: [] });
});

test.each([
  { name: 'one that is not JSON', text: '{' },
  { name: 'one whose commentWatch is wrong', text: JSON.stringify({ commentWatch: { harness: 't3', sources: [{ kind: 'wiki' }] } }) },
])('a settings file says why it watches nothing: $name', ({ text }) => {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'broken.json');
  fs.writeFileSync(file, text);
  const read = Effect.runSync(Effect.result(readSettings(file)));
  expect(Result.isFailure(read) && read.failure).toContain(file);
});

const SITE = 'https://transcore.jira.com';
const pages = { kind: 'confluence', site: SITE, pages: ['5747802131'] };

test('Confluence pages, read as written, beside the other kinds', () => {
  expect(Effect.runSync(decodeSettings({ harness: 't3', sources: [doc, pulls, pages] })).sources).toEqual([doc, pulls, pages] as never);
});

test.each([
  { name: 'a site with a path', raw: { harness: 't3', sources: [{ ...pages, site: SITE + '/wiki' }] } },
  { name: 'a site over http', raw: { harness: 't3', sources: [{ ...pages, site: 'http://transcore.jira.com' }] } },
  { name: 'a page that is no id', raw: { harness: 't3', sources: [{ ...pages, pages: ['edit-v2'] }] } },
  { name: 'no pages', raw: { harness: 't3', sources: [{ ...pages, pages: [] }] } },
  { name: 'a page named twice', raw: { harness: 't3', sources: [pages, { ...pages, pages: ['1', '5747802131'] }] } },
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
  const none: CommentWatchSettings = { tag: 'clanker', harness: 't3', sources: [doc] as never };
  const change = (settings: CommentWatchSettings, c: Parameters<typeof changedSettings>[1]) => changedSettings(settings, c);
  test('the first page on a site starts its entry, the next joins it, and the same again changes nothing', () => {
    const one = change(none, { action: 'watch', kind: 'page', site: SITE, page: '1' });
    expect(one.sources).toEqual([doc, { kind: 'confluence', site: SITE, pages: ['1'] }] as never);
    const two = change(one, { action: 'watch', kind: 'page', site: SITE, page: '2' });
    expect(two.sources[1]).toEqual({ kind: 'confluence', site: SITE, pages: ['1', '2'] });
    expect(change(two, { action: 'watch', kind: 'page', site: SITE, page: '2' })).toBe(two);
  });
  test('unwatching takes the page off its site, the site with its last page, and on every site when none is named', () => {
    const other = 'https://other.atlassian.net';
    const both: CommentWatchSettings = { tag: 'clanker', harness: 't3', sources: [{ kind: 'confluence', site: SITE, pages: ['1', '2'] }, { kind: 'confluence', site: other, pages: ['1'] }] };
    expect(change(both, { action: 'unwatch', kind: 'page', page: '1', site: other }).sources).toEqual([Option.getOrThrow(EffectArray.head(both.sources))]);
    expect(change(both, { action: 'unwatch', kind: 'page', page: '1' }).sources).toEqual([{ kind: 'confluence', site: SITE, pages: ['2'] }]);
    expect(change(both, { action: 'unwatch', kind: 'page', page: '3' })).toBe(both);
  });
  test('a watch change is saved in the file, beside what is there', () => {
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'pages.json');
    fs.writeFileSync(file, JSON.stringify({ endpoint: 'https://example.invalid', harnesses, commentWatch: { tag: 'robin', harness: 't3', sources: [doc] } }), { mode: 0o600 });
    expect(Effect.runSync(changeSettings(file, { action: 'watch', kind: 'page', site: SITE, page: '1' }))).toBe(true);
    expect(Effect.runSync(changeSettings(file, { action: 'watch', kind: 'page', site: SITE, page: '1' }))).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ endpoint: 'https://example.invalid', harnesses, commentWatch: { tag: 'robin', harness: 't3', sources: [doc, { kind: 'confluence', site: SITE, pages: ['1'] }] } });
    expect(Result.isFailure(Effect.runSync(Effect.result(changeSettings(file, { action: 'watch', kind: 'page', site: SITE + '/wiki', page: '1' }))))).toBe(true);
  });
});

const channel = { kind: 'discord-channel', channel: '1582289554248048710' };

test('a Discord channel, read as written, beside the other kinds', () => {
  expect(Effect.runSync(decodeSettings({ harness: 't3', sources: [doc, pulls, pages, channel] })).sources).toEqual([doc, pulls, pages, channel] as never);
});

test.each([
  { name: 'a channel that is no id', raw: { harness: 't3', sources: [{ ...channel, channel: '#agents' }] } },
  { name: 'a mistyped key', raw: { harness: 't3', sources: [{ ...channel, guild: '849540881090347008' }] } },
  { name: 'a token in the settings', raw: { harness: 't3', sources: [{ ...channel, token: 'a-token' }] } },
  { name: 'a channel named twice', raw: { harness: 't3', sources: [channel, channel] } },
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
  const none: CommentWatchSettings = { tag: 'clanker', harness: 't3', sources: [doc] as never };
  test('watching adds it, and the same again changes nothing', () => {
    const one = changedSettings(none, { action: 'watch', kind: 'channel', channel: '1' });
    const watched = Option.getOrThrow(EffectArray.findFirst(one.sources, isDiscordChannel));
    expect(watched).toEqual({ kind: 'discord-channel', channel: '1', watchId: expect.any(String) });
    expect(changedSettings(one, { action: 'watch', kind: 'channel', channel: '1' })).toBe(one);
    const off = changedSettings(one, { action: 'unwatch', kind: 'channel', channel: '1' });
    expect(Option.getOrThrow(EffectArray.findFirst(changedSettings(off, { action: 'watch', kind: 'channel', channel: '1' }).sources, isDiscordChannel)).watchId).not.toBe(watched.watchId);
  });
  test('unwatching takes it out, and one not watched changes nothing', () => {
    const two = changedSettings(changedSettings(none, { action: 'watch', kind: 'channel', channel: '1' }), { action: 'watch', kind: 'channel', channel: '2' });
    expect(changedSettings(two, { action: 'unwatch', kind: 'channel', channel: '1' }).sources).toEqual([doc, two.sources[2]] as never);
    expect(changedSettings(two, { action: 'unwatch', kind: 'channel', channel: '3' })).toBe(two);
  });
  test('a watch change is saved in the file, beside what is there', () => {
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'channels.json');
    fs.writeFileSync(file, JSON.stringify({ endpoint: 'https://example.invalid', harnesses, commentWatch: { harness: 't3', sources: [doc] } }), { mode: 0o600 });
    expect(Effect.runSync(changeSettings(file, { action: 'watch', kind: 'channel', channel: '1582289554248048710' }))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).commentWatch.sources).toEqual([doc, { kind: 'discord-channel', channel: '1582289554248048710', watchId: expect.any(String) }]);
    expect(Result.isFailure(Effect.runSync(Effect.result(changeSettings(file, { action: 'watch', kind: 'channel', channel: 'general' }))))).toBe(true);
  });
});

test('Slack watches are unique, reject inline tokens and unwatch independently of Discord', () => {
  const slack = { kind: 'slack-channel', channel: 'C123' } as const;
  const original = Effect.runSync(decodeSettings({ harness: 't3', sources: [channel] }));
  const added = changedSettings(original, { action: 'watch', kind: 'slack', channel: 'C123' });
  const watched = Option.getOrThrow(EffectArray.findFirst(added.sources, isSlackChannel));
  expect(watched).toMatchObject(slack);
  expect(watched).toHaveProperty('watchId');
  expect(changedSettings(added, { action: 'watch', kind: 'slack', channel: 'C123' })).toBe(added);
  expect(changedSettings(added, { action: 'unwatch', kind: 'slack', channel: 'C123' })).toEqual(original);
  for (const sources of [[slack, slack], [{ ...slack, token: 'secret' }], [{ ...slack, channel: 'D123' }]]) {
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeSettings({ harness: 't3', sources }))))).toBe(true);
  }
});

describe('one harness answers every source', () => {
  const discord = { kind: 'discord-channel', channel: '1' } as const;
  const TO_HARNESSES = 'remove "project" from it: put that T3 project in "harnesses", as "t3": {"kind": "t3", "project": "<T3 project id>"}, and set commentWatch.harness to "t3"';
  const saved = (name: string, content: object) => {
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, name);
    fs.writeFileSync(file, JSON.stringify(content));
    return file;
  };
  const why = <A,>(effect: Effect.Effect<A, string>) => Effect.runSync(Effect.flip(effect));

  test.each([
    { name: 'no harness', raw: { sources: [doc] }, says: 'commentWatch needs "harness", the name in "harnesses" of the one harness that answers every source' },
    { name: 'a harness on a channel', raw: { harness: 't3', sources: [discord, { ...channel, harness: 't3' }] }, says: 'source 2 (discord-channel): remove "harness" from it: commentWatch.harness names the one harness that answers every source' },
    { name: 'a harness on a Doc', raw: { harness: 't3', sources: [{ ...doc, harness: 't3' }] }, says: 'source 1 (google-doc): remove "harness" from it' },
    { name: 'a T3 project on pull requests', raw: { harness: 't3', sources: [{ ...pulls, project: 'p' }] }, says: `source 1 (github-pull-requests): ${TO_HARNESSES}` },
    { name: 'a T3 project on a ticket watch', raw: { harness: 't3', sources: [{ kind: 'jira', link: 'https://org.atlassian.net/projects/APP', project: 'p', watchId: 'w', generation: 'g' }] }, says: `source 1 (jira): ${TO_HARNESSES}` },
    { name: 'a T3 project on a Doc tab', raw: { harness: 't3', sources: [{ ...doc, tabs: [{ tab: 't.1', project: 'p' }] }] }, says: 'expected a tab id alone, such as "t.0": commentWatch.harness names who answers' },
    { name: 'a T3 project on a Confluence page', raw: { harness: 't3', sources: [{ ...pages, pages: [{ page: '1', project: 'p' }] }] }, says: 'expected a page id alone, such as "123456": commentWatch.harness names who answers' },
  ])('$name does not load, and the error says what to write', ({ raw, says }) => {
    expect(why(decodeSettings(raw))).toContain(says);
  });

  test('a harness the file does not define does not load, and the error shows both kinds', () => {
    const file = saved('undefined-harness.json', { harnesses, commentWatch: { harness: 'reviewer', sources: [] } });
    expect(why(readWatchSettings(file))).toBe('commentWatch.harness is "reviewer", and "harnesses" defines no "reviewer". Add it there: "reviewer": {"kind": "t3", "project": "<T3 project id>"} for a T3 project, '
      + 'or "reviewer": {"kind": "slack", "channel": "<channel ID>", "botUser": "<user ID>"} for an agent in a Slack channel');
  });

  test('the watch command names another harness for every source, once, and refuses one the file does not define', () => {
    const tag = { kind: 'slack', channel: 'C200', botUser: 'U123' };
    const file = saved('change-harness.json', { harnesses: { ...harnesses, tag }, commentWatch: { harness: 't3', sources: [doc, discord] } });
    const change = (harness: string) => changeSettings(file, { action: 'watch', kind: 'harness', harness });
    expect(Effect.runSync(change('tag'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).commentWatch).toEqual({ harness: 'tag', sources: [doc, discord] });
    expect(Effect.runSync(change('tag'))).toBe(false);
    expect(why(change('reviewer'))).toContain('commentWatch.harness is "reviewer"');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).commentWatch.harness).toBe('tag');
  });

  test('on a new machine a source cannot be watched before a harness is named, and naming one first is enough', () => {
    const file = saved('first-watch.json', { harnesses });
    const watch = { action: 'watch', kind: 'channel', channel: '1' };
    expect(why(changeSettings(file, watch))).toBe(`no harness answers comments on this machine yet: define one in "harnesses" in ${file}, then run skill-sync watch harness <its name>`);
    expect(Effect.runSync(changeSettings(file, { action: 'watch', kind: 'harness', harness: 't3' }))).toBe(true);
    expect(Effect.runSync(changeSettings(file, watch))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).commentWatch).toEqual({ harness: 't3', sources: [{ ...discord, watchId: expect.any(String) }] });
  });

  test('watchHarnessOption returns Some for a configured harness and None when absent or undefined', () => {
    const validHarnesses = { t3: { kind: 't3' as const, project: 'a-project' } };
    expect(watchHarnessOption({ comments: { tag: 'clanker', harness: 't3', sources: [] }, harnesses: validHarnesses }))
      .toEqual(Option.some({ kind: 't3', project: 'a-project' }));
    expect(watchHarnessOption({ comments: { tag: 'clanker', harness: 'missing', sources: [] }, harnesses: validHarnesses }))
      .toEqual(Option.none());
    expect(watchHarnessOption({ comments: { tag: 'clanker', sources: [] }, harnesses: validHarnesses }))
      .toEqual(Option.none());
  });
});
