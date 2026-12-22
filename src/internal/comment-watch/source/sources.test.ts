import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { FakeSignIn } from '../../fakes/fake-fetch.test';
import { pullsPlace } from '../fakes/places.test';
import { decodeSettings } from '../settings';
import { sourcesOf } from './sources';

const doc = (document: string) => ({ kind: 'google-doc', document, tabs: [{ tab: 't.1', project: 'p' }], tokenCommand: ['print-token', document] });
const pulls = (author: string) => ({ kind: 'github-pull-requests', repositories: ['some-owner/some-repo'], authors: [author], project: 'p' });

test("each Doc is a source signed in by its own command, and every repository and author is one, signed in as gh is", async () => {
  const { github } = pullsPlace();
  const signedIn: Array<{ readonly service: string; readonly command: ReadonlyArray<string> }> = [];
  const settings = Effect.runSync(decodeSettings({ tag: 'robin', sources: [doc('a'), pulls('an-author'), doc('b'), pulls('another-author')] }));
  const sources = sourcesOf({ settings, client: github.client(), signIn: (by) => { signedIn.push(by); return new FakeSignIn(); }, home: '/nowhere' });
  expect(sources.map((s) => s.id)).toEqual(['google-doc:a', 'google-doc:b', 'github']);
  expect(signedIn).toEqual([{ service: 'Google Docs', command: ['print-token', 'a'] }, { service: 'Google Docs', command: ['print-token', 'b'] }, { service: 'GitHub', command: ['gh', 'auth', 'token'] }]);
  // Both authors, and the tag the settings name.
  const list = (cursor: string | null) => Effect.runPromise(Effect.gen(() => sources[2]!.newSince(Option.fromNullishOr(cursor))));
  const { cursor } = await list(null);
  github.now += 60;
  github.note({ on: 1, text: '@robin one' });
  github.note({ on: 2, text: '@Robin two' });
  github.note({ on: 2, text: '@clanker three' });
  expect((await list(cursor)).events.map((e) => e.event.text).sort()).toEqual(['@Robin two', '@robin one']);
});

test('settings that name no pull requests read GitHub not at all', () => {
  const settings = Effect.runSync(decodeSettings({ sources: [doc('a')] }));
  expect(sourcesOf({ settings, client: pullsPlace().github.client(), signIn: () => new FakeSignIn(), home: '/nowhere' }).map((s) => s.id)).toEqual(['google-doc:a']);
});

test('each Confluence site is one source, whatever its pages', () => {
  const settings = Effect.runSync(decodeSettings({ sources: [doc('a'), { kind: 'confluence', site: 'https://transcore.jira.com', pages: [{ page: '1', project: 'p' }, { page: '2', project: 'q' }] }, { kind: 'confluence', site: 'https://other.atlassian.net', pages: [{ page: '1', project: 'p' }] }] }));
  const sources = sourcesOf({ settings, client: pullsPlace().github.client(), signIn: () => new FakeSignIn(), home: '/nowhere' });
  expect(sources.map((s) => s.id)).toEqual(['google-doc:a', 'confluence:https://transcore.jira.com', 'confluence:https://other.atlassian.net']);
  expect(sources[1]!.settings[0]!.entries.map((e) => e.id)).toEqual(['1', '2']);
});
