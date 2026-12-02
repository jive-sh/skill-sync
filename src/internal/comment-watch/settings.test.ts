import { afterAll, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { decodeSettings, readSettings } from './settings';

const doc = { kind: 'google-doc', document: 'doc-1', tabs: [{ tab: 't.1', project: 'a-project' }], tokenCommand: ['print-token', '--for', 'it'] };
const pulls = { kind: 'github-pull-requests', repositories: ['some-owner/some-repo'], authors: ['an-author'] };

test('a Doc and pull requests, read as written', () => {
  expect(Effect.runSync(decodeSettings({ sources: [{ ...doc, quotaProject: 'a-project' }, pulls] }))).toEqual({ tag: 'clanker', sources: [{ ...doc, quotaProject: 'a-project' }, pulls] } as never);
  expect(Effect.runSync(decodeSettings({ tag: 'robin', sources: [] })).tag).toBe('robin');
});

test('what is wrong is said of the source it is wrong with', () => {
  const why = (raw: unknown) => { const r = Effect.runSync(Effect.result(decodeSettings(raw))); return Result.isFailure(r) ? r.failure : ''; };
  expect(why({ sources: [doc, { kind: 'wiki' }] })).toBe("source 2's kind is neither google-doc nor github-pull-requests");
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
