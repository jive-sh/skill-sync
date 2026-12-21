import { expect, test } from 'bun:test';
import { parseReviewPlan, reviewPlanInstructions } from './review-plan';

const first = 'https://github.com/Acme-Co/web.app/pull/17';
const second = 'https://github.com/Acme-Co/api_v2/pull/3';
const action = '- Open review threads for rule team-A_2: ';

test('the drafting template parses once the rule and PRs are filled in', () => {
  const template = reviewPlanInstructions.split('\n').find(line => line.startsWith('- Open review threads'));
  expect(template).toBe('- Open review threads for rule RULE_ID: URL URL');
  const filled = template!.replace('RULE_ID', 'reviews').replace('URL URL', first + ' ' + second);
  expect(parseReviewPlan(filled)).toEqual({ ruleId: 'reviews', urls: [first, second] });
});

test('selects only the PRs in the action, preserving order and case', () => {
  const plan = ['🤖: **Plan**', '- Check open threads on ' + second, action + first, '- Report back.'].join('\r\n');
  expect(parseReviewPlan(plan)).toEqual({ ruleId: 'team-A_2', urls: [first] });
  expect(parseReviewPlan(action + first + ' ' + second)).toEqual({ ruleId: 'team-A_2', urls: [first, second] });
});

test('accepts a Markdown link only if its displayed URL exactly matches its target', () => {
  expect(parseReviewPlan(action + `[${first}](${first}) ${second}`)).toEqual({ ruleId: 'team-A_2', urls: [first, second] });
  for (const link of [`[${first}](${second})`, `[#17](${first})`, `<${first}>`, `[${first}](${first})extra`]) {
    expect(parseReviewPlan(action + link)).toBeUndefined();
  }
});

test('requires an explicit standalone action with a valid rule and at least one URL', () => {
  for (const plan of [
    '', reviewPlanInstructions, '**Plan**\n- Open review threads for all PRs.', '- Review ' + first,
    action, action + 'all', action.replace('team-A_2', '') + first, action.replace('team-A_2', 'team.a') + first,
    action.slice(2) + first, '> ' + action + first, '  ' + action + first, '- Example: ' + action + first,
    '<!--\n' + action + first + '\n-->', '```text\n' + action + first + '\n```', action + first + '\n  only if requested', action + first + ' if ready',
  ]) expect(parseReviewPlan(plan)).toBeUndefined();
});

test.each([
  { name: 'duplicate', other: action + first },
  { name: 'another rule', other: action.replace('team-A_2', 'other') + second },
  { name: 'invalid selection', other: action + 'all' },
  { name: 'extra space', other: '- Open  review threads for rule team-A_2: ' + second },
  { name: 'singular', other: '- Open review thread for rule team-A_2: ' + second },
  { name: 'no rule', other: '- Open review threads for all PRs.' },
  { name: 'numbered', other: '2. Open review threads for rule team-A_2: ' + second },
  { name: 'quoted', other: '> ' + action + second },
  { name: 'wrapped', other: '- Open review\nthreads for rule team-A_2: ' + second },
  { name: 'emphasis', other: '- Open **review threads** for rule team-A_2: ' + second },
  { name: 'shorthand', other: '- Open threads for rule team-A_2: ' + second },
  { name: 'article', other: '- Open a review thread for ' + second },
])('rejects a second action in either order ($name)', ({ other }) => {
  expect(parseReviewPlan(action + first + '\n' + other)).toBeUndefined();
  expect(parseReviewPlan(other + '\n' + action + first)).toBeUndefined();
});

test('rejects duplicate PRs', () => {
  for (const duplicate of [first, first.toLowerCase(), `[${first}](${first})`]) {
    expect(parseReviewPlan(action + first + ' ' + duplicate)).toBeUndefined();
  }
});

test('one noncanonical URL invalidates the entire selection', () => {
  for (const bad of [
    'http://github.com/acme/web/pull/1', 'https://github.com.example.org/acme/web/pull/1',
    'https://github.com/acme/../pull/1', 'https://github.com/acme/web/issues/1',
    second + '/', second + '/files', second + '#discussion', second + '?a=b', second + ',',
    ...['0', '03', '-1', '1.5', '9007199254740993'].map(n => 'https://github.com/acme/web/pull/' + n),
  ]) expect(parseReviewPlan(action + first + ' ' + bad)).toBeUndefined();
});
