import { expect, test } from 'bun:test';
import { watchedPlace, watchingLines } from './watched';
import { afterFailure, afterRead, asSet, type NamedPlace, type Watching } from './watching';

const tab = (id: string, name: string | null, missing: string | null = null) => ({ id, name, link: `https://example.invalid/d?tab=${id}`, missing, pulls: null, coveredBy: null });
const doc = (...entries: NamedPlace['entries']): NamedPlace => ({ id: 'd', missing: null, kind: 'google-doc', name: 'A Doc', link: 'https://example.invalid/d', entries });
const settings = (...ids: ReadonlyArray<string>): NamedPlace => ({ ...doc(...ids.map((id) => tab(id, null))), name: null });
const MISSING = 'the Doc has no such subtab';

test('an entry that stops matching keeps its name and its last read, and is failing from then', () => {
  const first = afterRead({ kept: null, read: doc(tab('a', 'Plans'), tab('b', 'Notes')), at: 10 });
  const second = afterRead({ kept: first, read: doc(tab('a', 'Plans'), tab('b', null, MISSING)), at: 20 });
  const third = afterRead({ kept: second, read: doc(tab('a', 'Plans'), tab('b', null, MISSING)), at: 30 });
  expect(third.entries).toMatchObject([
    { name: 'Plans', readAt: 30, missing: null },
    { name: 'Notes', readAt: 10, missing: { since: 20, reason: MISSING } },
  ]);
  expect([third.readAt, third.failing]).toEqual([30, null]);
  const back = afterRead({ kept: third, read: doc(tab('a', 'Plans'), tab('b', 'Notes')), at: 40 });
  expect(back.entries[1]).toMatchObject({ readAt: 40, missing: null });
});

test('an entry added to the settings is listed before any read has come to it, and through one that fails', () => {
  const kept = afterRead({ kept: null, read: doc(tab('a', 'Plans')), at: 10 });
  expect(asSet({ kept, settings: settings('a', 'b') }).entries).toMatchObject([{ name: 'Plans', readAt: 10 }, { name: null, readAt: null, missing: null }]);
  const failed = afterFailure({ kept, settings: settings('a', 'b'), at: 20, reason: 'it can\'t be reached' });
  expect(failed.entries).toMatchObject([{ name: 'Plans', readAt: 10 }, { name: null, readAt: null }]);
  const given = watchedPlace(failed);
  expect(given.kind === 'google-doc' && given.subtabs.map((s) => s.failing?.since)).toEqual([new Date(20_000).toISOString(), new Date(20_000).toISOString()]);
});

test('an entry taken out of the settings is no longer listed', () => {
  const kept = afterRead({ kept: null, read: doc(tab('a', 'Plans'), tab('b', 'Notes')), at: 10 });
  expect(asSet({ kept, settings: settings('b') }).entries.map((e) => e.name)).toEqual(['Notes']);
});

test('a failure that comes to an entry already missing is dated from when it came, and the entry from when it went', () => {
  const missing = afterRead({ kept: null, read: doc(tab('a', null, MISSING)), at: 10 });
  const failed = afterFailure({ kept: afterFailure({ kept: missing, settings: settings('a'), at: 20, reason: 'it needs signing in again' }), settings: settings('a'), at: 30, reason: 'it needs signing in again' });
  const first = (p: ReturnType<typeof watchedPlace>) => (p.kind === 'google-doc' ? p.subtabs[0]!.failing : null);
  expect(first(watchedPlace(failed))).toEqual({ since: new Date(20_000).toISOString(), reason: 'it needs signing in again' });
  const again = afterRead({ kept: failed, read: doc(tab('a', null, MISSING)), at: 40 });
  expect(first(watchedPlace(again))).toEqual({ since: new Date(10_000).toISOString(), reason: MISSING });
});

test('a place that could not be read, where the rest of its source was, is failing from then and keeps what it was', () => {
  const read = afterRead({ kept: null, read: doc(tab('a', 'Plans')), at: 10 });
  const gone = { ...doc(tab('a', null)), name: 'someone/repo', missing: 'not there' };
  const failed = afterRead({ kept: afterRead({ kept: read, read: gone, at: 20 }), read: gone, at: 30 });
  expect(failed).toMatchObject({ name: 'A Doc', readAt: 10, failing: { since: 20, reason: 'not there' }, entries: [{ name: 'Plans', readAt: 10 }] });
  expect(afterRead({ kept: failed, read: doc(tab('a', 'Plans')), at: 40 })).toMatchObject({ readAt: 40, failing: null });
});

const at = (time: string) => time.slice(11, 19);
const lines = (w: Watching) => watchingLines(w, at);
const clock = (s: number) => Date.UTC(2026, 0, 5, 9, 0, s) / 1000;

test('a Doc and a repository, a line for each thing watched', () => {
  const kept = afterRead({ kept: afterRead({ kept: null, read: doc(tab('a', 'Plans › Questions'), tab('b', 'Notes')), at: clock(1) }), read: doc(tab('a', 'Plans › Questions'), tab('b', null, MISSING)), at: clock(2) });
  const repository = afterRead({
    kept: null, at: clock(3), read: {
      id: 'r', missing: null, kind: 'github-pull-requests', name: 'some-owner/some-repo', link: 'https://example.invalid/r', entries: [
        { id: 'x', name: 'An-Author', link: 'https://example.invalid/x', missing: null, pulls: [{ title: 'A change', number: 7, link: 'https://example.invalid/r/7' }], coveredBy: null },
        { id: 'y', name: 'Another', link: 'https://example.invalid/y', missing: null, pulls: [], coveredBy: null },
        { id: 'z', name: 'nobody', link: 'https://example.invalid/z', missing: 'GitHub has no such account', pulls: [], coveredBy: null },
      ],
    },
  });
  expect(lines({ state: 'watching', places: [watchedPlace(kept), watchedPlace(repository)] })).toEqual([
    'A Doc  read 09:00:02  https://example.invalid/d',
    '  Plans › Questions  read 09:00:02  https://example.invalid/d?tab=a',
    '  Notes  failing since 09:00:02: the Doc has no such subtab; last read 09:00:01  https://example.invalid/d?tab=b',
    'some-owner/some-repo  read 09:00:03  https://example.invalid/r',
    '  An-Author  read 09:00:03  https://example.invalid/x',
    '    A change #7  read 09:00:03  https://example.invalid/r/7',
    '  Another (no open pull requests)  read 09:00:03  https://example.invalid/y',
    '  nobody  failing since 09:00:03: GitHub has no such account; never read  https://example.invalid/z',
  ]);
});

test('each tab a listed tab covers is a line under it that names it, and stays listed through a read that fails', () => {
  const covered = (id: string, name: string, by: string) => ({ ...tab(id, name), coveredBy: by });
  const read = afterRead({ kept: null, read: doc(tab('p', 'Proposals'), covered('p1', 'Proposals › Logo', 'p'), covered('p11', 'Proposals › Logo › Colours', 'p'), tab('s', 'Notes')), at: clock(1) });
  expect(lines({ state: 'watching', places: [watchedPlace(read)] })).toEqual([
    'A Doc  read 09:00:01  https://example.invalid/d',
    '  Proposals  read 09:00:01  https://example.invalid/d?tab=p',
    '    Proposals › Logo, covered by Proposals  read 09:00:01  https://example.invalid/d?tab=p1',
    '    Proposals › Logo › Colours, covered by Proposals  read 09:00:01  https://example.invalid/d?tab=p11',
    '  Notes  read 09:00:01  https://example.invalid/d?tab=s',
  ]);
  const given = watchedPlace(read);
  expect(given.kind === 'google-doc' && given.subtabs.map((s) => s.coveredBy)).toEqual([null, 'Proposals', 'Proposals', null]);
  // As the settings name it, before the next read: what the last read found each listed tab covers is under it still.
  expect(asSet({ kept: read, settings: settings('p', 's') }).entries.map((e) => e.id)).toEqual(['p', 'p1', 'p11', 's']);
  expect(afterFailure({ kept: read, settings: settings('p', 's'), at: clock(2), reason: 'it can\'t be reached' }).entries.map((e) => e.id)).toEqual(['p', 'p1', 'p11', 's']);
  // A covered tab the settings now list is listed once, as its own.
  expect(asSet({ kept: read, settings: settings('p', 'p1') }).entries.map((e) => e.id)).toEqual(['p', 'p11', 'p1']);
});

test.each([
  { name: 'nothing set up', watching: { state: 'nothing set up' }, says: 'nothing is set up to watch' },
  { name: 'a reason of two lines', watching: { state: 'not watching', reason: 'one\n  two' }, says: 'nothing is watched: one   two' },
  { name: 'settings it cannot use', watching: { state: 'not watching', reason: 'a repository is named twice' }, says: 'nothing is watched: a repository is named twice' },
] satisfies ReadonlyArray<{ name: string; watching: Watching; says: string }>)('$name', ({ watching, says }) => {
  expect(lines(watching)).toEqual([says]);
});

test('no id is given, in either form', () => {
  const given = watchedPlace(afterRead({ kept: null, read: { ...doc({ ...tab('an-id', 'Plans'), link: 'https://example.invalid/l' }) }, at: 1 }));
  expect(JSON.stringify(given)).not.toContain('an-id');
});

test('a title cannot move the cursor or colour the terminal', () => {
  const place = watchedPlace(afterRead({ kept: null, read: { ...doc(), name: 'A\u001b[31m Doc\r\n\u009bK' }, at: 1 }));
  const [line] = lines({ state: 'watching', places: [place] });
  expect(/[\u0000-\u001f\u007f-\u009f]/.test(line!)).toBe(false);
});

test('a Confluence site, a line for it and one for each page, a draft by its editor link', () => {
  const site = afterRead({
    kept: null, at: clock(4), read: {
      id: 'https://transcore.jira.com', missing: null, kind: 'confluence', name: 'transcore.jira.com', link: 'https://transcore.jira.com/wiki', entries: [
        { id: '5747802131', name: 'Comment loop test (delete me)', link: 'https://transcore.jira.com/wiki/spaces/MKTENG/pages/edit-v2/5747802131', missing: null, pulls: null, coveredBy: null },
        { id: '42', name: null, link: 'https://transcore.jira.com/wiki/pages/viewpage.action?pageId=42', missing: "the page is not there, or this account can't see it", pulls: null, coveredBy: null },
      ],
    },
  });
  expect(lines({ state: 'watching', places: [watchedPlace(site)] })).toEqual([
    'Confluence at https://transcore.jira.com  read 09:00:04  https://transcore.jira.com/wiki',
    '  Comment loop test (delete me)  read 09:00:04  https://transcore.jira.com/wiki/spaces/MKTENG/pages/edit-v2/5747802131',
    "  a page  failing since 09:00:04: the page is not there, or this account can't see it; never read  https://transcore.jira.com/wiki/pages/viewpage.action?pageId=42",
  ]);
  expect(JSON.stringify(watchedPlace(site))).not.toContain('"5747802131"');
});

test('a Discord channel is one line, by its name once read, and says why while it fails', () => {
  const settings: NamedPlace = { id: '42', kind: 'discord-channel', name: null, link: 'https://discord.com/channels/@me/42', missing: null, entries: [] };
  const failed = afterFailure({ kept: null, settings, at: clock(1), reason: 'Discord has no bot token on this machine' });
  expect(lines({ state: 'watching', places: [watchedPlace(failed)] })).toEqual([`Discord channel 42  failing since 09:00:01: Discord has no bot token on this machine; never read  https://discord.com/channels/@me/42`]);
  const read = afterRead({ kept: failed, read: { ...settings, name: '#agents', link: 'https://discord.com/channels/1/42' }, at: clock(2) });
  expect(lines({ state: 'watching', places: [watchedPlace(read)] })).toEqual(['Discord #agents  read 09:00:02  https://discord.com/channels/1/42']);
});

test('watchedPlace throws a clear error for an unknown place kind', () => {
  const unknown = { id: 'x', kind: 'future-kind', name: null, link: 'https://example.invalid/x', readAt: null, failing: null, entries: [] };
  expect(() => watchedPlace(unknown)).toThrow('a place of a kind this version does not know: future-kind');
});
