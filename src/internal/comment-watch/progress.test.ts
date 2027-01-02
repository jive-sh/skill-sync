/** What a check-in and a Blocked post may say, how each one reads as posted, and what of it Check style judges: pure. */
import { expect, test } from 'bun:test';
import { Option } from 'effect';
import {
  blocked, blockedRefusal, blockedRefusalOption, checkIn, checkInHours, checkInWithoutUpdate, isUpdateHeading, judgedUpdateWords, MAX_PROGRESS_SENTENCES,
  PROGRESS_REPORT_WITHIN_SECONDS, progressRefusal, progressRefusalOption,
} from './progress';

const TAG = 'clanker';

test('a check-in holds at most three sentences in all, and the parent has two minutes to report one', () => {
  expect([MAX_PROGRESS_SENTENCES, PROGRESS_REPORT_WITHIN_SECONDS]).toEqual([3, 120]);
});

test.each([
  { name: 'one sentence in each bullet', words: '- Done: I added the table.\n- Remaining: CI is running on the branch.' },
  { name: 'three sentences over the two bullets', words: '- Done: I added the table and its tests. I pushed them.\n- Remaining: CI is running now.' },
  { name: 'details nested under the labels', words: '- Done:\n  - I added the table.\n- Remaining:\n  - CI is running.\n  - The README is next.' },
  { name: 'words that already start with the agent prefix', words: '🤖: - Done: I added the table.\n- Remaining: CI is running.' },
])('$name is a check-in', ({ words }) => {
  expect(Option.fromNullOr(progressRefusal(words))).toEqual(Option.none());
});

test.each([
  { name: 'four sentences over the two bullets', words: '- Done: I added the table. I added its tests.\n- Remaining: I push them next. CI runs after.', why: 'This one holds 4' },
  { name: 'four nested sentences', words: '- Done:\n  - One is done.\n  - Two is done.\n- Remaining:\n  - Three runs.\n  - Four waits.', why: 'This one holds 4' },
  { name: 'bullets without the labels', words: '- I added the table.\n- CI is running.', why: 'a check-in is two bullets in order' },
  { name: 'the labels the other way round', words: '- Remaining: CI is running.\n- Done: I added the table.', why: 'a check-in is two bullets in order' },
  { name: 'a label that says nothing', words: '- Done:\n- Remaining: CI is running.', why: 'a check-in is two bullets in order' },
  { name: 'a third bullet', words: '- Done: I added the table.\n- Remaining: CI is running.\n- I am happy.', why: 'a check-in is two bullets in order' },
  { name: 'bullets nested two deep', words: '- Done:\n  - I added it.\n    - With tests.\n- Remaining: CI is running.', why: 'nest bullets one level deep at most' },
  { name: 'a bullet of three sentences', words: '- Done: I added it. I tested it. I pushed it.\n- Remaining: Nothing is left.', why: 'a bullet holds at most 2 sentences' },
  { name: 'a paragraph with no bullet', words: 'CI is running.', why: 'write the reply as one or more nonempty bullets' },
  { name: 'no words', words: '', why: 'it is empty' },
  { name: 'a plan', words: '**Plan**\n- I will change the date.', why: 'an update is no plan' },
  { name: 'a Done', words: `- Done in https://github.com/example/project/commit/${'a'.repeat(40)}. I changed it.`, why: 'never starts "- Done in"' },
])('a check-in of $name is refused', ({ words, why }) => {
  expect(progressRefusal(words)).toContain(why);
});

const QUESTION = '- Which date format should the footer use?\n  - Keep ISO dates as they are now (recommended).\n  - Switch to the reader’s local format.';
const BLOCKED = `- Done: I shipped [0.31.17](https://example.invalid/0.31.17) with the new footer.\n- Remaining: The date format is yours to choose, so the work stops here.\n${QUESTION}`;

test.each([
  { name: 'the three parts', words: BLOCKED },
  { name: 'the recommendation marked after the full stop', words: BLOCKED.replace('now (recommended).', 'now. (recommended)') },
  { name: 'three options', words: `${BLOCKED}\n  - Show both formats.` },
  { name: 'details nested under Done', words: BLOCKED.replace('- Done: I shipped [0.31.17](https://example.invalid/0.31.17) with the new footer.', '- Done:\n  - I shipped 0.31.17.\n  - I shipped 0.31.18.') },
])('a Blocked report of $name is one', ({ words }) => {
  expect(Option.fromNullOr(blockedRefusal(words))).toEqual(Option.none());
});

test.each([
  { name: 'no question', words: BLOCKED.split('\n').slice(0, 2).join('\n'), why: 'a Blocked report is three bullets in order' },
  { name: 'no Done', words: BLOCKED.split('\n').slice(1).join('\n'), why: 'a Blocked report is three bullets in order' },
  { name: 'the labels the other way round', words: BLOCKED.replace('- Done:', '- Was: ').replace('- Remaining:', '- Done:').replace('- Was: ', '- Remaining:'), why: 'a Blocked report is three bullets in order' },
  { name: 'a fourth bullet', words: `${BLOCKED}\n- I can wait.`, why: 'a Blocked report is three bullets in order' },
  { name: 'a statement in place of the question', words: BLOCKED.replace('Which date format should the footer use?', 'The date format is open.'), why: 'the question for the person, with its question mark' },
  { name: 'the options on one bullet', words: BLOCKED.replace(QUESTION, '- Should the footer keep ISO dates (recommended) or switch to the local format?'), why: 'put each option of the question on a bullet of its own' },
  { name: 'one option', words: BLOCKED.replace('\n  - Switch to the reader’s local format.', ''), why: 'put each option of the question on a bullet of its own' },
  { name: 'no option recommended', words: BLOCKED.replace(' (recommended)', ''), why: 'mark the one option you recommend' },
  { name: 'two options recommended', words: `${BLOCKED} (recommended)`, why: 'mark the one option you recommend' },
  { name: 'options nested two deep', words: `${BLOCKED}\n    - In every place.`, why: 'nest bullets one level deep at most' },
  { name: 'a plan', words: `**Plan**\n${BLOCKED}`, why: 'an update is no plan' },
])('a Blocked report with $name is refused', ({ words, why }) => {
  expect(blockedRefusal(words)).toContain(why);
});

test.each([
  { askedAt: 3600, hours: 1 },
  { askedAt: 3600 * 2 + 3599, hours: 2 },
  { askedAt: 3600 * 10, hours: 10 },
  // A clock behind the turn's start still counts the first hour.
  { askedAt: -5, hours: 1 },
])('a check-in asked $askedAt seconds after its worker turn started is its $hours hour check-in', ({ askedAt, hours }) => {
  expect(checkInHours({ turnStartedAt: 0, askedAt })).toBe(hours);
});

test('every check-in opens the same way: the parent’s bullets under it, or that it gave no update', () => {
  const bullets = '- Done: I added the elapsed time to replies.\n- Remaining: CI is running on the branch.';
  expect(checkIn({ hours: 2, words: bullets, tag: TAG })).toBe(`🤖: 2 hour check-in:\n${bullets}`);
  expect(checkIn({ hours: 2, words: `🤖: ${bullets}`, tag: TAG })).toBe(`🤖: 2 hour check-in:\n${bullets}`);
  expect(checkInWithoutUpdate({ hours: 3, tag: TAG })).toBe("🤖: 3 hour check-in: (@clanker didn't give an update)");
});

test('a Blocked post is its label, the parent’s bullets, and last the watch’s bullet on how an answer reaches the agent', () => {
  const posted = blocked({ words: BLOCKED, tag: TAG });
  expect(posted).toBe(`🤖: **Blocked**\n${BLOCKED}\n- Answer by replying with @clanker: a reply without the tag doesn't reach the agent.`);
  // The parent's own words lose the tag, as every agent reply's do; only the watch's bullet keeps it.
  expect(blocked({ words: BLOCKED.replace('so the work stops here', 'so @clanker stops here'), tag: TAG }).match(/@clanker/g)).toHaveLength(1);
});

test('Check style judges an update’s words without its heading, its labels and the watch’s bullet', () => {
  expect(['1 hour check-in:', ' 12 hour check-in: ', '**Blocked**', "2 hour check-in: (@clanker didn't give an update)", 'hour check-in:', 'Blocked'].map(isUpdateHeading))
    .toEqual([true, true, true, false, false, false]);
  expect([
    'Done: I added the table.', 'Remaining: CI is running.', 'Done:', 'Keep ISO dates as they are now (recommended).', 'Keep ISO dates. (recommended)',
    "Answer by replying with @clanker: a reply without the tag doesn't reach the agent.", "Answer by replying with @two words: a reply without the tag doesn't reach the agent.",
    'Done is a word I use.',
  ].map(judgedUpdateWords)).toEqual([
    'I added the table.', 'CI is running.', '', 'Keep ISO dates as they are now.', 'Keep ISO dates.',
    '', "Answer by replying with @two words: a reply without the tag doesn't reach the agent.",
    'Done is a word I use.',
  ]);
});

test('progressRefusalOption and blockedRefusalOption handle valid updates, continuations, and refusals', () => {
  const continued = '- Done:\n  - I added the table\n    and updated the tests.\n- Remaining: CI is running now.';
  expect(progressRefusalOption(continued)).toEqual(Option.none());
  expect(Option.isSome(progressRefusalOption('- Only one bullet.'))).toBe(true);
  expect(blockedRefusalOption(BLOCKED)).toEqual(Option.none());
  expect(Option.isSome(blockedRefusalOption('- Done: Shipped.\n- Remaining: Waiting.'))).toBe(true);
});
