import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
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

const NONE = Option.getOrNull(Option.none());
const at = <T>(record: Readonly<Record<string, T>>, key: string) => Option.getOrThrow(Option.fromUndefinedOr(record[key]));
const passing = (labels: ReadonlyArray<string>): ChoiceAnswer => ({ choice: Option.getOrThrow(EffectArray.head(labels)), confidence: 1, probabilities: Object.fromEntries(labels.map((l, i) => [l, i === 0 ? 1 : 0])) });
/** Every question answered with its first option, a pass, except those given. */
const answered = (words: string, choices: Readonly<Record<string, string>> = {}): Record<string, ChoiceAnswer> =>
  Object.fromEntries(Object.entries(styleQuestions(words)).map(([key, q]) => {
    const labels = Object.keys(q.criteria);
    return [key, Option.match(Option.fromUndefinedOr(choices[key]), {
      onNone: () => passing(labels),
      onSome: (choice) => ({ choice, confidence: 1, probabilities: Object.fromEntries(labels.map((l) => [l, l === choice ? 1 : 0])) }),
    })];
  }));

test('the writer gets the same rules for initial drafts and revisions', () => {
  const event: SourceEvent = {
    key: 'test', post: '1', ref: '{}', kind: 'comment', target: { kind: 'project', id: 'p' }, title: 'Discord',
    url: 'https://example.invalid/1', text: '@clanker test', where: NONE, conversation: NONE, opening: NONE, acknowledgementLine: NONE,
  };
  const initial = deliveryMessage({ events: [event], sentBack: [], tag: 'clanker' });
  const revision = deliveryMessage({ events: [], sentBack: [{
    original: Option.none(), owner: Option.none(), update: Option.none(),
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
  expect(approval).toContain('Start the bullet with "- Done in <link>." and add one complete sentence about what changed in the same bullet.');
  expect(approval).toContain('Where the change has no commit, as with an edit to a Google Doc or another page, link the passage or section you edited.');
  expect(approval).toContain('Leave it as it is.');
  for (const rule of STYLE_GUIDE) expect(approval).toContain(rule);
});

test('a plan heading is separate and its numbered bullets keep their labels in feedback', () => {
  expect(Option.fromNullOr(replyRefusal(PLAN_TEXT))).toEqual(Option.none());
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
  expect(Option.fromNullOr(replyRefusal(words))).toEqual(Option.none());
  const jev = new FakeJev();
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  expect(jev.requests).toEqual([{ state: { reply: words }, questions: styleQuestions(words) }]);
  const questions = styleQuestions(words);
  expect(Object.keys(questions)).toEqual(['plain_1', 'links_1']);
  const plain1 = at(questions, 'plain_1');
  const links1 = at(questions, 'links_1');
  expect(Object.keys(plain1.criteria)).toEqual(['plain', 'fragments', 'unnatural']);
  expect(Option.getOrThrow(at(plain1.criteria, 'plain'))).toContain('subject and a finite verb');
  expect(Option.getOrThrow(at(plain1.criteria, 'plain'))).toContain('complete imperative');
  expect(Option.getOrThrow(at(plain1.criteria, 'plain'))).not.toContain('Done in');
  expect(Option.getOrThrow(at(links1.criteria, 'linked'))).toContain('Product names and ordinary confirmations do not need links.');
  expect(Option.getOrThrow(at(links1.criteria, 'linked'))).toContain('no specific artifact');
  expect(JSON.stringify(questions)).not.toMatch(/jargon|mechanics|unchanged|restat|shorter|repeat|relevance/i);
  expect(JSON.stringify(Object.values(questions).map((q) => q.criteria))).not.toMatch(/Discord|I can read messages/i);
  expect(judged.failures).toEqual([]);
});

test('only a bullet with bullets nested beneath it can be a category label', () => {
  const questions = styleQuestions('- **Status**\n- **Progress**\n  - I received your message.\n  - **Details**');
  expect(at(questions, 'plain_1').instructions).toContain('no nested bullets');
  expect(Option.fromUndefinedOr(questions['plain_2'])).toEqual(Option.none());
  expect(Option.isSome(Option.fromUndefinedOr(questions['links_2']))).toBe(true);
  expect(at(questions, 'plain_3').instructions).toContain('no nested bullets');
  expect(at(questions, 'plain_4').instructions).toContain('no nested bullets');
  for (const words of ['- Test received.', '- All good.', '- **Status**']) {
    const question = at(styleQuestions(words), 'plain_1');
    expect(question.instructions).toContain('no nested bullets');
    expect(Option.getOrThrow(at(question.criteria, 'plain'))).not.toContain('category label');
    expect(Option.getOrThrow(at(question.criteria, 'fragments'))).toContain('shorthand confirmations');
    expect(Option.getOrThrow(at(question.criteria, 'fragments'))).toContain('verbless phrases');
    expect(Option.getOrThrow(at(question.criteria, 'fragments'))).toContain('standalone headings');
  }
  const sentences = at(styleQuestions('- I checked two places. Both fail.\n  - The Doc fails.'), 'plain_1');
  expect(sentences.instructions).toContain('may be a category label');
  expect(Option.getOrThrow(at(sentences.criteria, 'plain'))).toContain('valid without a sentence');
});

test('a category can be a label and each nested bullet is checked independently', async () => {
  const words = '- **Discord**\n  - I can read messages in this channel.\n  - Test successful.';
  expect(Option.fromNullOr(replyRefusal(words))).toEqual(Option.none());
  const jev = new FakeJev();
  jev.fragmentsIn.add('Test successful.');
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  const questions = styleQuestions(words);
  expect(Option.fromUndefinedOr(questions['plain_1'])).toEqual(Option.none());
  expect(at(questions, 'links_1').instructions).toContain('**Discord**');
  expect(at(questions, 'plain_2').instructions).toContain('I can read messages in this channel.');
  expect(jev.asked).toEqual([words]);
  expect(judged.failures).toEqual(['Bullet 3 ("Test successful."): rewrite this fragment as a complete sentence']);
});

/** Replies Check style sent back on 2026-12-16 because Jev chose "fragments" for their bold labels, with made-up links and some sentences cut. */
const GOOGLE_DOCS_AND_CONFLUENCE = [
  '- Yes, [the plan](https://example.invalid/plan) still has no implementation for Google Docs or Confluence. It says what a ✅ should do there, but not how the workflow would notice a new ✅.',
  '- **Google Docs**',
  '  - Google gives programs no way to see emoji reactions on comments. The [Comment](https://example.invalid/comment) and [Reply](https://example.invalid/reply) records cover only comments and replies being added, edited, deleted, resolved or reopened.',
  '  - The plan is missing a different signal that the workflow can see.',
  '- **Confluence**',
  "  - Atlassian's documented [comment](https://example.invalid/comments) and [likes](https://example.invalid/likes) APIs don't return emoji reactions on comments.",
  '  - Skill Sync already reads reactions with [an undocumented Atlassian query](https://example.invalid/query), but it asks only whether your own account reacted. The plan is missing a way to count how many people reacted with ✅.',
].join('\n');
const PICKUP = [
  '- **How pickup works today**',
  '  - The daemon does not listen to Discord: it starts a Find run every 30 seconds ([service.ts](https://example.invalid/service)).',
  '  - Your comment waited 28s in all. You posted it at 19:28:38 UTC, and the run that started at 19:28:51 reached it at 19:29:06.',
  '- **Agentic versus Total**',
  '  - **Total** runs from when the watch found the comment to when the reply is sent, but **Agentic** starts at the last hand-off to the thread ([reply-timing.ts](https://example.invalid/reply-timing)).',
].join('\n');

test.each([
  {
    reply: 'Google Docs and Confluence', words: GOOGLE_DOCS_AND_CONFLUENCE, labels: ['**Google Docs**', '**Confluence**'],
    asked: ['plain_1', 'links_1', 'links_2', 'plain_3', 'links_3', 'plain_4', 'links_4', 'links_5', 'plain_6', 'links_6', 'plain_7', 'links_7'],
  },
  {
    reply: 'pickup', words: PICKUP, labels: ['**How pickup works today**', '**Agentic versus Total**'],
    asked: ['links_1', 'plain_2', 'links_2', 'plain_3', 'links_3', 'links_4', 'plain_5', 'links_5'],
  },
])('the $reply reply passes even where Jev would choose fragments for its bold labels, and every other bullet is judged', async ({ words, labels, asked }) => {
  expect(Option.fromNullOr(replyRefusal(words))).toEqual(Option.none());
  expect(Object.keys(styleQuestions(words))).toEqual([...asked]);
  const jev = new FakeJev();
  for (const label of labels) jev.fragmentsIn.add(label);
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  expect(judged.failures).toEqual([]);
});

test.each([
  { shape: 'alone', words: '- **Google Docs**', flagged: ['**Google Docs**'], part: 1, label: '**Google Docs**' },
  {
    shape: 'above a bullet at its own level', words: '- **How pickup works today**\n- The daemon does not listen to Discord.',
    flagged: ['**How pickup works today**'], part: 1, label: '**How pickup works today**',
  },
  {
    shape: "after another label's nested bullet", words: '- **Google Docs**\n  - Google gives programs no way to see emoji reactions on comments.\n- **Confluence**',
    flagged: ['**Google Docs**', '**Confluence**'], part: 3, label: '**Confluence**',
  },
])('a label with no bullets nested beneath it, $shape, is still judged as a sentence and can fail', async ({ words, flagged, part, label }) => {
  expect(at(styleQuestions(words), `plain_${part}`).instructions).toContain('no nested bullets');
  const jev = new FakeJev();
  for (const text of flagged) jev.fragmentsIn.add(text);
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  expect(judged.failures).toEqual([`Bullet ${part} ("${label}"): rewrite this fragment as a complete sentence`]);
});

test('a fragment nested beneath a category label still fails, named by its own bullet', async () => {
  const fragment = 'Your comment shows it: you posted at 19:28:38 UTC, the run started at 19:28:51 and reached your message at 19:29:06, 28s in all.';
  const words = [
    '- **How pickup works today**',
    '  - The daemon does not listen to Discord: it starts a Find run every 30 seconds ([service.ts](https://example.invalid/service)).',
    `  - ${fragment}`,
    '- **Why Agentic and Total can differ so much**',
    '  - **Total** runs from when the watch found the comment to when the reply is sent, but **Agentic** starts at the last hand-off to the thread ([reply-timing.ts](https://example.invalid/reply-timing)).',
  ].join('\n');
  expect(Option.fromNullOr(replyRefusal(words))).toEqual(Option.none());
  const jev = new FakeJev();
  for (const flagged of ['**How pickup works today**', fragment, '**Why Agentic and Total can differ so much**']) jev.fragmentsIn.add(flagged);
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  expect(judged.failures).toEqual(['Bullet 3 ("Your comment shows it: you posted at 19:28:38 UTC, the run s…"): rewrite this fragment as a complete sentence']);
});

test.each([
  { parent: '**Google Docs**', label: true },
  { parent: '**Google Docs**:', label: true },
  { parent: 'Google Docs:', label: true },
  { parent: 'Why Agentic and Total can differ so much', label: true },
  { parent: '**What changes for Discord replies once this plan lands**', label: true },
  { parent: 'What changes for Discord replies once this plan lands', label: false },
  { parent: '**Done.**', label: false },
  { parent: 'Why can Agentic and Total differ so much?', label: false },
  { parent: 'I checked two places. Both fail.', label: false },
])('"$parent" above a nested bullet is a category label: $label', ({ parent, label }) => {
  const words = `- ${parent}\n  - Google gives programs no way to see emoji reactions on comments.`;
  expect(Object.keys(styleQuestions(words))).toEqual([...(label ? [] : ['plain_1']), 'links_1', 'plain_2', 'links_2']);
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

test("an update's heading, its labels and the watch's own bullet are left out of what Jev judges; the parent's words are judged", () => {
  const checkIn = '1 hour check-in:\n- Done: I added the elapsed time.\n- Remaining: CI is running on the branch now.';
  expect(judgedParts(checkIn).map((p) => p.text)).toEqual(['I added the elapsed time.', 'CI is running on the branch now.']);
  const blocked = [
    '**Blocked**',
    '- Done:',
    '  - I shipped 0.31.17.',
    '- Remaining: The format is yours to choose, so the work stops here.',
    '- Which format should the footer use?',
    '  - Show seconds, as replies do now (recommended).',
    '  - Show minutes and seconds.',
    "- Answer by replying with @clanker: a reply without the tag doesn't reach the agent.",
  ].join('\n');
  expect(judgedParts(blocked).map((p) => p.label)).toEqual([
    'Bullet 1 ("I shipped 0.31.17.")',
    'Bullet 2 ("The format is yours to choose, so the work stops here.")',
    'Bullet 3 ("Which format should the footer use?")',
    'Bullet 4 ("Show seconds, as replies do now.")',
    'Bullet 5 ("Show minutes and seconds.")',
  ]);
  // Words that only look like an update's are a reply's, judged whole.
  const reply = '- Done: I added the elapsed time.\n- Keep it (recommended).';
  expect(judgedParts(reply).map((p) => p.text)).toEqual(['Done: I added the elapsed time.', 'Keep it (recommended).']);
});

const SUMMARY = '[the Summary](https://docs.google.com/document/d/example/edit#heading=h.summary)';

/**
 * Done bullets for an edit in a Google Doc, as the Comment Router agent wrote them. Check style sent back the first two as
 * fragments (delivery 00d99143d4b1dedca5702527, reply keys 77360014572d07368d1743d3 and 860ba5229fd8a886eeb1120a), since Jev
 * judged "Done in <link>" with the sentence. The fake Jev here calls any part holding "Done in" a fragment, as Jev did.
 */
test.each([
  { shape: 'a colon', words: `- Done in ${SUMMARY}: the callback paragraph is now …`, sentence: 'the callback paragraph is now …' },
  { shape: 'a full stop and a sentence', words: `- Done in ${SUMMARY}. The callback paragraph is now …`, sentence: 'The callback paragraph is now …' },
  { shape: 'a comma', words: `- Done in ${SUMMARY}, this edit links …`, sentence: 'this edit links …' },
  { shape: 'a commit link', words: '- Done in https://github.com/o/r/commit/0123. I renamed the tab.', sentence: 'I renamed the tab.' },
])('a Done bullet with $shape after its link passes: Jev judges only the sentence as English, and the whole bullet for links', async ({ words, sentence }) => {
  expect(Option.fromNullOr(replyRefusal(words))).toEqual(Option.none());
  const jev = new FakeJev();
  jev.fragmentsIn.add('Done in');
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  expect(judged.failures).toEqual([]);
  const questions = styleQuestions(words);
  expect(at(questions, 'plain_1').instructions).toEndWith(`Part 1: ${JSON.stringify(sentence)}`);
  expect(at(questions, 'links_1').instructions).toEndWith(`Part 1: ${JSON.stringify(words.slice(2))}`);
});

test.each([
  { shape: 'a fragment after its link', words: `- Done in ${SUMMARY}: tab renamed.`, flagged: 'tab renamed.' },
  { shape: 'nothing after its link', words: `- Done in ${SUMMARY}.`, flagged: 'Done in' },
])('a Done bullet with $shape still fails as a fragment', async ({ words, flagged }) => {
  const jev = new FakeJev();
  jev.fragmentsIn.add(flagged);
  const judged = await Effect.runPromise(judgeStyle({ jev, words }));
  expect(judged.failures).toEqual([`${Option.getOrThrow(EffectArray.head(judgedParts(words))).label}: rewrite this fragment as a complete sentence`]);
});

test('styleFailures reports missing answers and ignores unknown or prototype choices safely', () => {
  const words = '- The check passed.';
  const label = Option.getOrThrow(EffectArray.head(judgedParts(words))).label;
  expect(styleFailures({ words, answers: {} })).toEqual([
    `${label}: Jev gave no answer to plain_1`,
    `${label}: Jev gave no answer to links_1`,
  ]);
  expect(styleFailures({
    words,
    answers: {
      plain_1: { choice: 'toString', confidence: 1, probabilities: { toString: 1 } },
      links_1: { choice: 'linked', confidence: 1, probabilities: { linked: 1 } },
    },
  })).toEqual([]);
});
