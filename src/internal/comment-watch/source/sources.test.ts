import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { FakeSignIn, noSkillSyncService } from '../../fakes/fake-fetch.test';
import { pullsPlace } from '../fakes/places.test';
import { decodeSettings } from '../settings';
import { NO_NEW_SINCE_OPTIONS } from './interface';
import { sourcesOf } from './sources';

const doc = (document: string) => ({ kind: 'google-doc', document, tabs: ['t.1'], tokenCommand: ['print-token', document] });
const pulls = (author: string) => ({ kind: 'github-pull-requests', repositories: ['some-owner/some-repo'], authors: [author] });

test("each Doc is a source signed in by its own command, and every repository and author is one, signed in as gh is", async () => {
  const { github } = pullsPlace();
  const signedIn: Array<{ readonly service: string; readonly command: ReadonlyArray<string> }> = [];
  const settings = Effect.runSync(decodeSettings({ tag: 'robin', harness: 't3', sources: [doc('a'), pulls('an-author'), doc('b'), pulls('another-author')] }));
  const sources = sourcesOf({ settings, client: github.client(), signIn: (by) => { signedIn.push(by); return new FakeSignIn(); }, home: '/nowhere', skillSync: noSkillSyncService });
  expect(sources.map((s) => s.id)).toEqual(['google-doc:a', 'google-doc:b', 'github']);
  expect(signedIn).toEqual([{ service: 'Google Docs', command: ['print-token', 'a'] }, { service: 'Google Docs', command: ['print-token', 'b'] }, { service: 'GitHub', command: ['gh', 'auth', 'token'] }]);
  // Both authors, and the tag the settings name.
  const githubSource = Option.getOrThrow(EffectArray.get(sources, 2));
  const list = (cursor: Option.Option<string>) => Effect.runPromise(Effect.gen(() => githubSource.newSince(cursor, NO_NEW_SINCE_OPTIONS)));
  const { cursor } = await list(Option.none());
  github.now += 60;
  github.note({ on: 1, text: '@robin one' });
  github.note({ on: 2, text: '@Robin two' });
  github.note({ on: 2, text: '@clanker three' });
  expect((await list(Option.some(cursor))).events.map((e) => e.event.text).sort()).toEqual(['@Robin two', '@robin one']);
});

test('settings that name no pull requests read GitHub not at all', () => {
  const settings = Effect.runSync(decodeSettings({ harness: 't3', sources: [doc('a')] }));
  expect(sourcesOf({ settings, client: pullsPlace().github.client(), signIn: () => new FakeSignIn(), home: '/nowhere', skillSync: noSkillSyncService }).map((s) => s.id)).toEqual(['google-doc:a']);
});

test('each Confluence site is one source, whatever its pages', () => {
  const settings = Effect.runSync(decodeSettings({ harness: 't3', sources: [doc('a'), { kind: 'confluence', site: 'https://transcore.jira.com', pages: ['1', '2'] }, { kind: 'confluence', site: 'https://other.atlassian.net', pages: ['1'] }] }));
  const sources = sourcesOf({ settings, client: pullsPlace().github.client(), signIn: () => new FakeSignIn(), home: '/nowhere', skillSync: noSkillSyncService });
  expect(sources.map((s) => s.id)).toEqual(['google-doc:a', 'confluence:https://transcore.jira.com', 'confluence:https://other.atlassian.net']);
  expect(Option.getOrThrow(EffectArray.head(Option.getOrThrow(EffectArray.get(sources, 1)).settings)).entries.map((e) => e.id)).toEqual(['1', '2']);
});
