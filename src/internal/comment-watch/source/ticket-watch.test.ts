import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { changedSettings, decodeSettings } from '../settings';
import { gitHubProjectLink } from './github-projects/settings';
import { jiraLink } from './jira/settings';
import { linearLink } from './linear/settings';

/** Each kind's own function that normalizes a link. */
const LINKS = { jira: jiraLink, linear: linearLink, 'github-projects': gitHubProjectLink };

test.each([
  { kind: 'jira', link: 'https://ORG.atlassian.net/jira/software/c/projects/APP/boards/3?x=1', expected: 'https://org.atlassian.net/projects/APP' },
  { kind: 'jira', link: 'https://org.jira.com/jira/software/projects/OPS/summary', expected: 'https://org.jira.com/projects/OPS' },
  { kind: 'jira', link: 'https://org.atlassian.net/browse/OPS/', expected: 'https://org.atlassian.net/projects/OPS' },
  { kind: 'linear', link: 'https://linear.app/team/project/feature-name-abcdef123456/issues?x=1', expected: 'https://linear.app/team/project/abcdef123456' },
  { kind: 'github-projects', link: 'https://github.com/orgs/Acme/projects/7/views/12', expected: 'https://github.com/orgs/acme/projects/7' },
  { kind: 'github-projects', link: 'https://github.com/users/Acme/projects/7/', expected: 'https://github.com/users/acme/projects/7' },
] as const)('$kind normalizes $link for list, redirect and unwatch', async ({ kind, link, expected }) => {
  expect(LINKS[kind](link)).toEqual(Option.some(expected));
  const watch = { action: 'watch', kind, link: expected } as const;
  const settings = changedSettings({ tag: 'clanker', harness: 't3', sources: [] }, watch);
  expect(await Effect.runPromise(decodeSettings(settings))).toEqual(settings);
  expect(changedSettings(settings, watch)).toBe(settings);
  expect(settings.sources).toMatchObject([{ kind, link: expected }]);
  expect(changedSettings(settings, { action: 'unwatch', kind, link: expected }).sources).toEqual([]);
});

test.each(['http://github.com/orgs/a/projects/42', 'https://github.com/a/b/issues/1',
  'https://linear.app/team/issue/ABC-1', 'https://user@evil.atlassian.net/projects/X',
  'https://org.atlassian.net.evil.test/projects/X', 'https://github.com/orgs/a/projects/0',
  'https://github.com/orgs/a/projects/1/pulls', 'https://x.atlassian.net/browse/X-1',
])('no kind takes %s', (link) => {
  for (const linkOf of Object.values(LINKS)) expect(linkOf(link)).toEqual(Option.none());
});

test.each([
  { kind: 'jira', link: 'https://linear.app/team/project/abcdef123456', expected: 'expected a Jira Cloud project link' },
  { kind: 'linear', link: 'https://github.com/orgs/acme/projects/7', expected: 'expected a Linear project link' },
  { kind: 'github-projects', link: 'https://org.atlassian.net/projects/APP', expected: 'expected a GitHub project link' },
] as const)("$kind refuses another platform's link", async ({ kind, link, expected }) => {
  expect(LINKS[kind](link)).toEqual(Option.none());
  const why = await Effect.runPromise(Effect.flip(decodeSettings({ tag: 'clanker', harness: 't3', sources: [{ kind, link, watchId: 'w', generation: 'g' }] })));
  expect(why).toContain(`source 1 (${kind}): `);
  expect(why).toContain(expected);
});

test('the "project" kind is refused, and the error names the kinds that replaced it', async () => {
  const sources = [{ kind: 'project', link: 'https://org.atlassian.net/projects/APP', project: 'p', watchId: 'w', generation: 'g' }];
  expect(await Effect.runPromise(Effect.flip(decodeSettings({ tag: 'clanker', harness: 't3', sources })))).toBe(
    'source 1\'s kind "project" is now a kind for each platform: write "jira", "linear" or "github-projects", whichever its link is on, and keep its link, watchId and generation');
});
