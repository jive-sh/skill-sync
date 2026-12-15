import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { ChoiceAnswer } from '../jev/interface';
import { FakeJev } from './fakes/fake-jev.test';
import { deliveryMessage } from './message';
import { replyRefusal } from './protocol';
import type { SourceEvent } from './source/interface';
import { judgedParts, judgeStyle, styleFailures, styleQuestions, STYLE_GUIDE } from './style';

const PLAN_TEXT = [
  '**Plan**',
  '1. Turn each section title into a normal top-level bullet. Each line under a title becomes a nested bullet under it.',
  '2. Delete the empty bullet above Product.',
].join('\n');

const passing = (labels: ReadonlyArray<string>): ChoiceAnswer => ({ choice: labels[0]!, confidence: 1, probabilities: Object.fromEntries(labels.map((l, i) => [l, i === 0 ? 1 : 0])) });
/** Every question answered with its first option, a pass, except those given. */
const answered = (words: string, choices: Readonly<Record<string, string>> = {}): Record<string, ChoiceAnswer> =>
  Object.fromEntries(Object.entries(styleQuestions(words)).map(([key, q]) => {
    const labels = Object.keys(q.criteria);
    const choice = choices[key];
    return [key, choice === undefined ? passing(labels) : { choice, confidence: 1, probabilities: Object.fromEntries(labels.map((l) => [l, l === choice ? 1 : 0])) }];
  }));

test('the writer gets the same rules for initial drafts and revisions', () => {
  const event: SourceEvent = {
    key: 'test', post: '1', ref: '{}', kind: 'comment', target: { kind: 'project', id: 'p' }, title: 'Discord',
    url: 'https://example.invalid/1', text: '@clanker test', where: null, conversation: null, opening: null, acknowledgementLine: null,
  };
  const initial = deliveryMessage({ events: [event], sentBack: [], tag: 'clanker' });
  const revision = deliveryMessage({ events: [], sentBack: [{
    post: '2', event: { ...event, source: 'discord' }, draft: '🤖: - Test successful.', reasons: ['rewrite this fragment as a complete sentence'],
  }], tag: 'clanker' });
  expect(initial).toContain('> clanker test');
  expect(initial).toContain('Put **Plan** on its own line');
  expect(revision).toContain('Keep the answer');
  for (const prompt of [initial, revision]) {
    for (const rule of STYLE_GUIDE) expect(prompt).toContain(rule);
    expect(prompt).toContain('one or more bullets');
    expect(prompt).toContain('Use at most 2 sentences per bullet.');
    expect(prompt).toContain('category label');
    expect(prompt).toContain('nested bullets');
    expect(prompt).toContain('complete sentences in plain English');
    expect(prompt).toContain('Link directly');
    expect(prompt).not.toMatch(/as short as possible|mechanics|unchanged|restat|hundreds/i);
  }
  const approval = deliveryMessage({ events: [{ ...event, kind: 'plan approved' }], sentBack: [], tag: 'clanker' });
  expect(approval).toContain('- Done in <commit link>.');
  expect(approval).toContain('Leave it as it is.');
  for (const rule of STYLE_GUIDE) expect(approval).toContain(rule);
});

test('a plan heading is separate and its numbered bullets keep their labels in feedback', () => {
  expect(replyRefusal(PLAN_TEXT)).toBeNull();
  expect(judgedParts(PLAN_TEXT).map((p) => p.label)).toEqual([
    'Bullet 1 ("Turn each section title into a normal top-level bullet. Each…")',
    'Bullet 2 ("Delete the empty bullet above Product.")',
  ]);
  expect(Object.keys(styleQuestions(PLAN_TEXT))).toEqual(['plain_1', 'links_1', 'plain_2', 'links_2']);
  expect(styleFailures({ words: PLAN_TEXT, answers: answered(PLAN_TEXT) })).toEqual([]);
});

test.each([
  { words: '- I can read messages in this channel.' },
  { words: '- The Discord test passed.' },
  { words: '- I received your test message.' },
  { words: '- Please check the result.' },
  { words: '- I updated [the guide](https://example.invalid/guide).' },
  { words: '- Done in https://example.invalid/commit. I renamed the tab.' },
])('the only questions for "$words" are about the English and direct links', async ({ words }) => {
  expect(replyRefusal(words)).toBeNull();
  const jev = new FakeJev();
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  expect(jev.requests).toEqual([{ state: { reply: words }, questions: styleQuestions(words) }]);
  const questions = styleQuestions(words);
  expect(Object.keys(questions)).toEqual(['plain_1', 'links_1']);
  expect(Object.keys(questions['plain_1']!.criteria)).toEqual(['plain', 'fragments', 'unnatural']);
  expect(questions['plain_1']!.criteria['plain']).toContain('subject and a finite verb');
  expect(questions['plain_1']!.criteria['plain']).toContain('complete imperative');
  expect(questions['plain_1']!.criteria['plain']).toContain('Done in');
  expect(questions['links_1']!.criteria['linked']).toContain('Product names and ordinary confirmations do not need links.');
  expect(questions['links_1']!.criteria['linked']).toContain('no specific artifact');
  expect(JSON.stringify(questions)).not.toMatch(/jargon|mechanics|unchanged|restat|shorter|repeat|relevance/i);
  expect(JSON.stringify(Object.values(questions).map((q) => q.criteria))).not.toMatch(/Discord|I can read messages/i);
  expect(judged.failures).toEqual([]);
});

test('only a bullet with children gets the category label exception', () => {
  const questions = styleQuestions('- **Status**\n- **Progress**\n  - I received your message.\n  - **Details**');
  expect(questions['plain_1']!.instructions).toContain('no nested bullets');
  expect(questions['plain_2']!.instructions).toContain('may be a category label');
  expect(questions['plain_2']!.criteria['plain']).toContain('valid without a sentence');
  expect(questions['plain_3']!.instructions).toContain('no nested bullets');
  expect(questions['plain_4']!.instructions).toContain('no nested bullets');
  for (const words of ['- Test received.', '- All good.', '- **Status**']) {
    const question = styleQuestions(words)['plain_1']!;
    expect(question.instructions).toContain('no nested bullets');
    expect(question.criteria['plain']).not.toContain('category label');
    expect(question.criteria['fragments']).toContain('shorthand confirmations');
    expect(question.criteria['fragments']).toContain('verbless phrases');
    expect(question.criteria['fragments']).toContain('standalone headings');
  }
});

test('a category can be a label and each nested bullet is checked independently', async () => {
  const words = '- **Discord**\n  - I can read messages in this channel.\n  - Test successful.';
  expect(replyRefusal(words)).toBeNull();
  const jev = new FakeJev();
  jev.fragmentsIn.add('Test successful.');
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  const questions = styleQuestions(words);
  expect(questions['plain_1']!.instructions).toContain('category label');
  expect(questions['plain_1']!.instructions).toContain('nested bullets');
  expect(questions['plain_2']!.instructions).toContain('I can read messages in this channel.');
  expect(jev.asked).toEqual([words]);
  expect(judged.failures).toEqual(['Bullet 3 ("Test successful."): rewrite this fragment as a complete sentence']);
});

test('each failure identifies the bullet and a concrete edit, in reading order', () => {
  const words = '- The rollout achieved operational enablement.\n- See the release notes.';
  const answers = answered(words, { plain_1: 'unnatural', links_2: 'missing' });
  expect(styleFailures({ words, answers })).toEqual([
    'Bullet 1 ("The rollout achieved operational enablement."): say this in plain English as you would to a colleague',
    'Bullet 2 ("See the release notes."): add a direct link to the named document or artifact',
  ]);
});

test('a question Jev left unanswered fails the reply, saying which', () => {
  const answers = answered(PLAN_TEXT);
  delete answers['plain_2'];
  expect(styleFailures({ words: PLAN_TEXT, answers })).toEqual(['Bullet 2 ("Delete the empty bullet above Product."): Jev gave no answer to plain_2']);
});
