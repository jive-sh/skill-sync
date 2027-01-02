import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { decodeSettings } from '../../settings';
import type { KeptPlace } from '../../watching';
import { coveringTabs, postsOf, tabIds, tabPaths, threadTabs, topLevelTabOf, type CommentThread, type Doc } from './doc';
import { googleDocKind } from './kind';
import { googleSignInOption } from './settings';

const sampleDoc = (): Doc => ({
  title: 'Quarterly Plan',
  commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED',
  tabs: [
    {
      tabProperties: { tabId: 't.1', title: 'Overview' },
      documentTab: { commentAnchors: { 'a.1': {} } },
      childTabs: [
        {
          tabProperties: { tabId: 't.1a' },
          childTabs: [
            {
              tabProperties: { tabId: 't.1aa', title: 'Details' },
              documentTab: { commentAnchors: { 'a.2': {} } },
            },
          ],
        },
      ],
    },
    {
      tabProperties: { tabId: 't.2', title: 'Archive' },
    },
  ],
  comments: [
    { commentId: 'c.1', anchorId: 'a.1', headPost: { postId: 'p.1', content: 'first' } },
    { commentId: 'c.2', anchorId: 'a.2', headPost: { postId: 'p.2', content: 'nested' } },
    { commentId: 'c.3', anchorId: 'a.missing', headPost: { postId: 'p.3', content: 'known fallback' } },
    { commentId: 'c.4', headPost: { postId: 'p.4', content: 'no anchor' } },
  ],
});

test('tabPaths, tabIds, coveringTabs, and topLevelTabOf handle nested and untitled tabs', () => {
  const doc = sampleDoc();
  expect([...tabPaths(doc)]).toEqual([
    ['t.1', 'Overview'],
    ['t.1a', 'Overview › Untitled'],
    ['t.1aa', 'Overview › Untitled › Details'],
    ['t.2', 'Archive'],
  ]);
  expect(tabIds(doc)).toEqual(['t.1', 't.1a', 't.1aa', 't.2']);
  expect([...coveringTabs({ doc, listed: ['t.1', 't.1a'] })]).toEqual([
    ['t.1', 't.1'],
    ['t.1a', 't.1'],
    ['t.1aa', 't.1'],
  ]);
  expect(topLevelTabOf({ doc, tab: 't.1' })).toEqual(Option.some('t.1'));
  expect(topLevelTabOf({ doc, tab: 't.1aa' })).toEqual(Option.some('t.1'));
  expect(topLevelTabOf({ doc, tab: 't.missing' })).toEqual(Option.none());
});

test('threadTabs resolves live anchors first, falls back to known tabs, and omits unknown threads', () => {
  const doc = sampleDoc();
  expect([...threadTabs({ doc, known: { 'c.1': 't.2', 'c.3': 't.1a' } })]).toEqual([
    ['c.1', 't.1'],
    ['c.2', 't.1aa'],
    ['c.3', 't.1a'],
  ]);
});

test('postsOf drops deleted, empty, and whitespace-only posts while preserving order', () => {
  const thread: CommentThread = {
    commentId: 'c.1',
    headPost: { postId: 'p.1', content: 'opening' },
    replies: [
      { postId: 'p.2', content: '   ' },
      { postId: 'p.3', deleted: true, content: 'removed' },
      { postId: 'p.4' },
      { postId: 'p.5', content: 'kept reply' },
    ],
  };
  expect(postsOf(thread).map((p) => p.postId)).toEqual(['p.1', 'p.5']);
});

test('googleDocKind watched and lines render unnamed docs, named tabs, and covered subtabs', () => {
  const noValue = Option.getOrNull(Option.none());
  const kept: KeptPlace = {
    id: 'doc-1',
    kind: 'google-doc',
    name: noValue,
    link: 'https://docs.google.com/document/d/doc-1/edit',
    readAt: 1_700_000_000,
    failing: noValue,
    entries: [
      { id: 't.1', name: 'Overview', link: 'https://docs.google.com/document/d/doc-1/edit?tab=t.1', pulls: noValue, readAt: 1_700_000_000, missing: noValue, coveredBy: noValue },
      { id: 't.1a', name: noValue, link: 'https://docs.google.com/document/d/doc-1/edit?tab=t.1a', pulls: noValue, readAt: 1_700_000_000, missing: noValue, coveredBy: 't.1' },
      { id: 't.1b', name: 'Child', link: 'https://docs.google.com/document/d/doc-1/edit?tab=t.1b', pulls: noValue, readAt: 1_700_000_000, missing: noValue, coveredBy: 't.unknown' },
    ],
  };
  const watched = googleDocKind.watched(kept);
  expect(watched).toMatchObject({
    kind: 'google-doc',
    title: noValue,
    subtabs: [
      { path: 'Overview', coveredBy: noValue },
      { path: noValue, coveredBy: 'Overview' },
      { path: 'Child', coveredBy: 'a subtab' },
    ],
  });
  const lines = googleDocKind.lines({
    place: watched,
    line: ({ depth, name }) => `${depth}:${name}`,
  });
  expect(lines).toEqual([
    '0:a Google Doc',
    '1:Overview',
    '2:a subtab, covered by Overview',
    '2:Child, covered by a subtab',
  ]);
});

test('googleSignInOption selects document-specific, machine default, or sole shared sign-in', () => {
  const desktop = { googleAccount: 'reader@example.com', quotaProject: 'watch' } as const;
  const legacy = { tokenCommand: ['print-token'] } as const;
  const mixed = Effect.runSync(decodeSettings({
    harness: 't3',
    sources: [
      { kind: 'google-doc', document: 'doc-a', tabs: ['t.0'], ...desktop },
      { kind: 'google-doc', document: 'doc-b', tabs: ['t.1'], ...legacy },
    ],
  }));
  expect(googleSignInOption(mixed)).toEqual(Option.none());
  expect(googleSignInOption(mixed, 'doc-a')).toEqual(Option.some(desktop));
  expect(googleSignInOption(mixed, 'doc-b')).toEqual(Option.some(legacy));

  const withDefault = Effect.runSync(decodeSettings({
    harness: 't3',
    google: desktop,
    sources: [{ kind: 'google-doc', document: 'doc-b', tabs: ['t.1'], ...legacy }],
  }));
  expect(googleSignInOption(withDefault)).toEqual(Option.some(desktop));
  expect(googleSignInOption(withDefault, 'doc-b')).toEqual(Option.some(legacy));
});
