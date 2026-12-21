import { expect, test } from 'bun:test';
import { links, queries } from './github';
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
const page = (numbers: number[], issueCount: number, next: string | null = null) => ({
  viewer, search: { issueCount, nodes: numbers.map(node), pageInfo: { hasNextPage: !!next, endCursor: next } },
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
    return vars['after'] ? page([2], 2) : page([1], 2, 'next');
  });
  const login = await gh.viewer(signal);
  expect(login).toBe('alice');
  expect((await gh.reviews(rule, login, signal)).map(p => p.number)).toEqual([1, 2]);
  expect(searches).toEqual(Array(2).fill('org:Acme is:open is:pr archived:false user-review-requested:@me'));
  expect((await gh.reviews({ ...rule, needsTeamReview: true }, login, signal)).map(p => p.number)).toEqual([1, 2, 3]);
  expect(searches.at(-1)).toBe('org:Acme is:open is:pr archived:false team-review-requested-user:@me');
  expect((await gh.reviews({ ...rule, needsMyReview: false, needsTeamReview: true }, login, signal)).map(p => p.number)).toEqual([2, 3]);
  expect(await gh.reviews({ ...rule, needsMyReview: false }, login, signal)).toEqual([]);
});

test('never treats incomplete, redirected or wrong-account searches as a complete scan', async () => {
  for (const response of [
    page([1], 2), page([1], 1001), page([1], 2, 'repeat'), { ...page([], 0), viewer: { login: 'mallory' } },
    { viewer, search: { ...page([1], 1).search, nodes: [{ ...node(1), url: 'https://example.org' }] } },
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
  expect(await lookup({ ...node(1), state: 'MERGED' })).toBeNull();
  expect(await lookup({ ...node(1), repository: { ...node(1).repository, isArchived: true } })).toBeNull();
  expect(await lookup(null)).toBeNull();
  await expect(lookup(node(2))).rejects.toThrow();
  await expect(lookup(node(1), 'mallory')).rejects.toThrow();
});
