import { expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github, links, queries } from './github';
import type { Rule } from './settings';

const rule: Rule = {
  id: 'reviews', organization: 'Acme', needsMyReview: true, needsTeamReview: false,
  intakeChannels: [], destination: 'work', onFirstRun: 'recordExisting', brief: { skill: 'pr-brief', harness: 't3' }, draftReview: false,
};
const signal = new AbortController().signal;
const viewer = { login: 'alice' };
const node = (n: number) => ({
  id: String(n), number: n, url: 'https://github.com/acme/service/pull/' + n, title: 'PR ' + n,
  state: 'OPEN', headRefOid: 'abc', repository: { nameWithOwner: 'acme/service', isArchived: false },
});
const NONE = Option.getOrNull(Option.none());
const page = (numbers: number[], issueCount: number, next: Option.Option<string> = Option.none()) => ({
  viewer, search: {
    issueCount, nodes: numbers.map(n => ({ ...node(n), viewerDidAuthor: false })),
    pageInfo: { hasNextPage: Option.isSome(next), endCursor: Option.getOrNull(next) },
  },
});

test('collects canonical PR links only once from Slack text within the organization', () => {
  expect(links([
    'See <https://github.com/Acme/service/pull/13/files|PR>. https://github.com/acme/service/pull/13#diff',
    '[pr](https://github.com/acme/web/pull/8) and https://github.com/elsewhere/web/pull/9',
    'https://github.com/acme/web/issues/2 https://github.com/acme/web/pull/9abc https://evil.github.com/acme/web/pull/10',
  ], 'acme')).toEqual([{ repository: 'acme/service', number: 13 }, { repository: 'acme/web', number: 8 }]);
});

test('reads every page of direct requests and adds team-only requests independently by node ID', async () => {
  const searches: unknown[] = [];
  const gh = queries(async (_, vars) => {
    if (!vars['q']) return { viewer };
    searches.push(vars['q']);
    if (String(vars['q']).includes('team-review')) return page([2, 3], 2);
    return vars['after'] ? page([2], 2) : page([1], 2, Option.some('next'));
  });
  const login = await gh.viewer(signal);
  expect(login).toBe('alice');
  expect((await gh.reviews(rule, login, signal)).map(p => p.number)).toEqual([1, 2]);
  expect(searches).toEqual(Array(2).fill('org:Acme is:open is:pr archived:false -author:@me user-review-requested:@me'));
  expect((await gh.reviews({ ...rule, needsTeamReview: true }, login, signal)).map(p => p.number)).toEqual([1, 2, 3]);
  expect(searches.at(-1)).toBe('org:Acme is:open is:pr archived:false -author:@me team-review-requested-user:@me');
  expect((await gh.reviews({ ...rule, needsMyReview: false, needsTeamReview: true }, login, signal)).map(p => p.number)).toEqual([2, 3]);
  expect(await gh.reviews({ ...rule, needsMyReview: false }, login, signal)).toEqual([]);
});

test('never treats incomplete, redirected or wrong-account searches as a complete scan', async () => {
  for (const response of [
    page([1], 2), page([1], 1001), page([1], 2, Option.some('repeat')), { ...page([], 0), viewer: { login: 'mallory' } },
    { viewer, search: { ...page([1], 1).search, nodes: [{ ...node(1), viewerDidAuthor: false, url: 'https://example.org' }] } },
  ]) {
    await expect(queries(async () => response).reviews(rule, viewer.login, signal)).rejects.toThrow();
  }
});

test('checks repository, account, state and current commit of linked PRs', async () => {
  const lookup = (pullRequest: unknown, login = 'alice') => queries(async (_, vars) => {
    expect(vars).toEqual({ owner: 'Acme', repo: 'service', number: 1 });
    return { viewer, repository: { pullRequest } };
  }).lookup({ repository: 'Acme/service', number: 1 }, login, signal);
  expect(await lookup(node(1))).toMatchObject({ number: 1, head: 'abc' });
  expect(Option.isNone(Option.fromNullOr(await lookup({ ...node(1), state: 'MERGED' })))).toBe(true);
  expect(Option.isNone(Option.fromNullOr(await lookup({ ...node(1), repository: { ...node(1).repository, isArchived: true } })))).toBe(true);
  expect(Option.isNone(Option.fromNullOr(await lookup(NONE)))).toBe(true);
  expect(Option.isNone(Option.fromNullOr(await queries(async () => ({ viewer, repository: NONE })).lookup({ repository: 'Acme/service', number: 1 }, 'alice', signal)))).toBe(true);
  await expect(queries(async () => ({ viewer, repository: NONE })).lookup({ repository: 'Acme', number: 1 }, 'alice', signal)).rejects.toThrow('Missing GitHub repository');
  await expect(lookup(node(2))).rejects.toThrow();
  await expect(lookup(node(1), 'mallory')).rejects.toThrow();
});

test('excludes viewer-authored PRs and drops direct requests closed before the team scan', async () => {
  const gh = queries(async (query, vars) => {
    expect(query).toContain('viewerDidAuthor');
    const result = page([1, 2], 2);
    Option.getOrThrow(EffectArray.get(result.search.nodes, 0)).viewerDidAuthor = true;
    if (String(vars['q']).includes('team-review')) Option.getOrThrow(EffectArray.get(result.search.nodes, 1)).state = 'CLOSED';
    return result;
  });
  expect((await gh.reviews(rule, 'alice', signal)).map(p => p.number)).toEqual([2]);
  expect(await gh.reviews({ ...rule, needsMyReview: false, needsTeamReview: true }, 'alice', signal)).toEqual([]);
  expect(await gh.reviews({ ...rule, needsTeamReview: true }, 'alice', signal)).toEqual([]);
});

test('validates every team page independently and never returns a partial union', async () => {
  const both = { ...rule, needsTeamReview: true };
  const scan = (last: unknown) => queries(async (_, vars) => {
    if (!String(vars['q']).includes('team-review')) return page([1], 1);
    return vars['after'] === 'team-next' ? last : page([1, 2], 4, Option.some('team-next'));
  }).reviews(both, 'alice', signal);
  expect((await scan(page([3, 4], 4))).map(p => p.number)).toEqual([1, 2, 3, 4]);
  for (const response of [
    page([3], 3), page([2, 3, 4], 4), page([3], 4, Option.some('team-next')),
    { ...page([3, 4], 4), viewer: { login: 'bob' } },
    { viewer, search: { ...page([], 4).search, nodes: [node(3), node(4)] } },
  ]) await expect(scan(response)).rejects.toThrow();
});

test('stops pagination immediately on pages that cannot make progress', async () => {
  for (const bad of [page([], 1, Option.some('next')), page([1], 1, Option.some('next')), page([1, 1], 2, Option.some('next'))]) {
    let calls = 0;
    const gh = queries(async () => ++calls === 1 ? bad : page([], 0));
    await expect(gh.reviews(rule, 'alice', signal)).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

test.skipIf(process.platform === 'win32')('rejects CLI failures, invalid JSON and partial GraphQL results without exposing request details', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-gh-'));
  const path = Option.fromUndefinedOr(process.env['PATH']);
  try {
    const file = join(home, 'gh');
    writeFileSync(file, `#!/bin/sh\necho '{"data":{"viewer":{"login":"alice"}}}'\n`, { mode: 0o700 });
    let gh: ReturnType<typeof github>;
    process.env['PATH'] = home;
    try { gh = github(home); }
    finally {
      Option.match(path, {
        onNone: () => { delete process.env['PATH']; },
        onSome: (value) => { process.env['PATH'] = value; },
      });
    }
    expect(await gh.viewer(signal)).toBe('alice');
    for (const script of [
      'echo private >&2; exit 1',
      'echo private',
      `echo '{"errors":[{"message":"private"}],"data":{"viewer":{"login":"alice"}}}'`,
      `echo '{"errors":{"message":"private"},"data":{"viewer":{"login":"alice"}}}'`,
    ]) {
      writeFileSync(file, '#!/bin/sh\n' + script + '\n');
      await expect(gh.viewer(signal)).rejects.toThrow(/^GitHub request failed$|^Incomplete GitHub response$/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
