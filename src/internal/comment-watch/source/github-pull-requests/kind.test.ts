import { expect, test } from 'bun:test';
import { Option } from 'effect';
import type { CommentWatchSettings } from '../../settings';
import type { KeptPlace } from '../../watching';
import { gitHubPullRequestsKind } from './kind';

const NULL = Option.getOrNull(Option.none());

test('unwatching one repository/author splits cross-product settings cleanly without dropping other pairs', () => {
  const settings: CommentWatchSettings = {
    tag: 'clanker',
    sources: [
      { kind: 'github-pull-requests', repositories: ['Org/RepoA', 'Org/RepoB'], authors: ['Alice', 'Bob'] },
    ],
  };

  const afterOne = gitHubPullRequestsKind.change({
    settings,
    change: { action: 'unwatch', kind: 'pr', repository: 'org/repoa', author: 'alice' },
  });
  expect(afterOne.sources).toEqual([
    { kind: 'github-pull-requests', repositories: ['Org/RepoB'], authors: ['Alice', 'Bob'] },
    { kind: 'github-pull-requests', repositories: ['Org/RepoA'], authors: ['Bob'] },
  ]);

  const afterLastAuthor = gitHubPullRequestsKind.change({
    settings: afterOne,
    change: { action: 'unwatch', kind: 'pr', repository: 'Org/RepoA', author: 'Bob' },
  });
  expect(afterLastAuthor.sources).toEqual([
    { kind: 'github-pull-requests', repositories: ['Org/RepoB'], authors: ['Alice', 'Bob'] },
  ]);
});

test('watched and lines handle null repository, author, and pulls entries cleanly', () => {
  const kept: KeptPlace = {
    id: 'org/repo',
    kind: 'github-pull-requests',
    name: NULL,
    link: 'https://github.com/org/repo',
    readAt: 1_700_000_000,
    failing: NULL,
    entries: [
      { id: 'alice', name: NULL, link: 'https://github.com/alice', pulls: NULL, readAt: 1_700_000_000, missing: NULL },
      { id: 'bob', name: 'bob', link: 'https://github.com/bob', pulls: [{ title: 'Fix', number: 7, link: 'https://github.com/org/repo/pull/7' }], readAt: 1_700_000_000, missing: NULL },
    ],
  };

  const place = gitHubPullRequestsKind.watched(kept);
  expect(place.kind).toBe('github-pull-requests');
  const rendered = gitHubPullRequestsKind.lines({
    place,
    line: ({ depth, name }) => `${'  '.repeat(depth)}${name}`,
  });
  expect(rendered).toEqual([
    'a repository',
    '  an author (no open pull requests)',
    '  bob',
    '    Fix #7',
  ]);
});
