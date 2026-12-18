import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { changedSettings, decodeSettings } from '../../settings';
import { projectLink } from './settings';

test.each([
  { link: 'https://ORG.atlassian.net/jira/software/c/projects/APP/boards/3?x=1', expected: 'https://org.atlassian.net/projects/APP' },
  { link: 'https://org.jira.com/jira/software/projects/OPS/summary', expected: 'https://org.jira.com/projects/OPS' },
  { link: 'https://linear.app/team/project/feature-name-abcdef123456/issues?x=1', expected: 'https://linear.app/team/project/abcdef123456' },
  { link: 'https://github.com/orgs/Acme/projects/7/views/12', expected: 'https://github.com/orgs/acme/projects/7' },
  { link: 'https://github.com/users/Acme/projects/7/', expected: 'https://github.com/users/acme/projects/7' },
])('normalizes $link for list, redirect and unwatch', async ({ link, expected }) => {
  expect(projectLink(link)).toEqual(Option.some(expected));
  const watch = { action: 'watch', kind: 'project', link: expected, project: 'p' } as const;
  const settings = changedSettings({ tag: 'clanker', sources: [] }, watch);
  expect(await Effect.runPromise(decodeSettings(settings))).toEqual(settings);
  expect(changedSettings(settings, watch)).toBe(settings);
  const moved = changedSettings(settings, { ...watch, project: 'other' });
  expect(moved.sources).toMatchObject([{ kind: 'project', link: expected, project: 'other' }]);
  expect(changedSettings(moved, { action: 'unwatch', kind: 'project', link: expected }).sources).toEqual([]);
});

test.each(['http://github.com/orgs/a/projects/42', 'https://github.com/a/b/issues/1',
  'https://linear.app/team/issue/ABC-1', 'https://user@evil.atlassian.net/projects/X',
  'https://org.atlassian.net.evil.test/projects/X', 'https://github.com/orgs/a/projects/0',
  'https://github.com/orgs/a/projects/1/pulls', 'https://x.atlassian.net/browse/X-1',
])('refuses %s', (link) => expect(projectLink(link)).toEqual(Option.none()));
