import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { ChoiceAnswer } from '../jev/interface';
import { FakeJev } from './fakes/fake-jev.test';
import { judgedParts, judgeStyle, styleFailures, styleQuestions, STYLE_GUIDE } from './style';

const PLAN_TEXT = [
  '**Plan**',
  '1. Turn each section title into a normal top-level bullet. Each line under a title becomes a nested bullet under it.',
  '2. Delete the empty bullet above Product.',
  '',
  'The tab stays as it is until you reply yes.',
].join('\n');

const passing = (labels: ReadonlyArray<string>): ChoiceAnswer => ({ choice: labels[0]!, confidence: 1, probabilities: Object.fromEntries(labels.map((l, i) => [l, i === 0 ? 1 : 0])) });
/** Every question answered with its first option, a pass, except those given. */
const answered = (words: string, choices: Readonly<Record<string, string>> = {}): Record<string, ChoiceAnswer> =>
  Object.fromEntries(Object.entries(styleQuestions(words)).map(([key, q]) => {
    const labels = Object.keys(q.criteria);
    const choice = choices[key];
    return [key, choice === undefined ? passing(labels) : { choice, confidence: 1, probabilities: Object.fromEntries(labels.map((l) => [l, l === choice ? 1 : 0])) }];
  }));

test('the guide holds its four rules, the counted one from the protocol', () => {
  expect(STYLE_GUIDE.length).toBe(4);
  expect(STYLE_GUIDE[2]).toBe('Each bullet at most 2 sentences.');
});

test("a reply's judged parts are its bullets and its paragraphs, numbered apart, the plan's heading left out", () => {
  expect(judgedParts(PLAN_TEXT).map((p) => p.label)).toEqual([
    'Bullet 1 ("Turn each section title into a normal top-level bullet. Each…")',
    'Bullet 2 ("Delete the empty bullet above Product.")',
    'Paragraph 1 ("The tab stays as it is until you reply yes.")',
  ]);
  expect(judgedParts('**Plan**: Rename it.').map((p) => p.text)).toEqual(['Rename it.']);
  expect(judgedParts('Because it is.')).toEqual([{ text: 'Because it is.', label: 'Paragraph 1 ("Because it is.")' }]);
});

test('each part is asked three questions about itself, quoting it, and the reply one about the whole', () => {
  const questions = styleQuestions(PLAN_TEXT);
  expect(Object.keys(questions)).toEqual(['need_1', 'plain_1', 'links_1', 'need_2', 'plain_2', 'links_2', 'need_3', 'plain_3', 'links_3', 'short']);
  expect(questions['need_2']!.instructions).toEndWith('The part: "Delete the empty bullet above Product."');
  expect(Object.keys(questions['need_1']!.criteria)).toEqual(['needed', 'unchanged', 'mechanics', 'restated']);
  expect(Object.keys(questions['short']!.criteria)).toEqual(['short', 'longer']);
});

test('a reply Jev passes on every question has no failures', () => {
  expect(styleFailures({ words: PLAN_TEXT, answers: answered(PLAN_TEXT) })).toEqual([]);
});

test.each([
  { key: 'need_3', choice: 'unchanged', reason: 'Paragraph 1 ("The tab stays as it is until you reply yes."): says what stays unchanged: cut it' },
  { key: 'need_1', choice: 'mechanics', reason: 'Bullet 1 ("Turn each section title into a normal top-level bullet. Each…"): explains mechanics they don\'t need to approve: keep only the change' },
  { key: 'need_2', choice: 'restated', reason: 'Bullet 2 ("Delete the empty bullet above Product."): restates what they said or what another part says: cut it' },
  { key: 'plain_2', choice: 'jargon', reason: 'Bullet 2 ("Delete the empty bullet above Product."): uses jargon or internal ids without a link: say it plainly or link it' },
  { key: 'plain_2', choice: 'fragments', reason: 'Bullet 2 ("Delete the empty bullet above Product."): is notes, not sentences: write it as sentences' },
  { key: 'plain_1', choice: 'tangled', reason: 'Bullet 1 ("Turn each section title into a normal top-level bullet. Each…"): is hard to follow: split or shorten its sentences' },
  { key: 'links_2', choice: 'described', reason: 'Bullet 2 ("Delete the empty bullet above Product."): names or describes where something is without linking it: link it instead' },
  { key: 'short', choice: 'longer', reason: 'The reply as a whole could say the same in fewer words: merge or cut parts' },
])('Jev choosing $choice for $key fails it: "$reason"', ({ key, choice, reason }) => {
  expect(styleFailures({ words: PLAN_TEXT, answers: answered(PLAN_TEXT, { [key]: choice }) })).toEqual([reason]);
});

test('every failing choice gives a reason of its own, in the order of the reply', () => {
  const failures = styleFailures({ words: PLAN_TEXT, answers: answered(PLAN_TEXT, { links_1: 'described', need_3: 'unchanged', short: 'longer' }) });
  expect(failures.map((f) => f.split(' (')[0])).toEqual(['Bullet 1', 'Paragraph 1', 'The reply as a whole could say the same in fewer words: merge or cut parts']);
});

test('a question Jev left unanswered fails the reply, saying which', () => {
  const answers = answered(PLAN_TEXT);
  delete answers['plain_3'];
  expect(styleFailures({ words: PLAN_TEXT, answers })).toEqual(['Paragraph 1 ("The tab stays as it is until you reply yes."): Jev gave no answer to plain_3']);
});

test('Jev is asked once about the whole reply, with the reply as its state', async () => {
  const jev = new FakeJev();
  jev.unchangedIn.add('stays as it is');
  const judged = await Effect.runPromise(judgeStyle({ jev, words: PLAN_TEXT }));
  expect(jev.asked).toEqual([PLAN_TEXT]);
  expect(judged.failures).toEqual(['Paragraph 1 ("The tab stays as it is until you reply yes."): says what stays unchanged: cut it']);
  expect(judged.model).toBe('fake-jev');
});
