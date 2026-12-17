/**
 * The two commands every platform takes, `clanker APPROVED` and `clanker COMPLETE`, and when a discussion can be settled: the
 * shared rules each source reads its posts by (`protocol.ts`, `verdicts.ts`, `settlement.ts`).
 */
import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { commandOf, isDone, isOrder, openingOf } from './protocol';
import { readSettlement } from './settlement';
import { readConversation, verdictOfText, type Role, type Said } from './verdicts';

const TAG = 'clanker';
const PLAN = '🤖: **Plan**\n- I will rename it.';
const DONE = '🤖: - Done in https://github.com/o/r/commit/0123. I renamed it.';
const by = (role: Role) => (input: { readonly post: string; readonly text: string }): Said<string> => ({ role, reactions: [], ...input });
const agent = by('agent');
const person = by('order');
const someoneElse = by('other');

test.each([
  { text: 'clanker APPROVED', command: 'APPROVED' },
  { text: 'Clanker APPROVED', command: 'APPROVED' },
  { text: 'CLANKER COMPLETE', command: 'COMPLETE' },
  { text: '@clanker COMPLETE', command: 'COMPLETE' },
  { text: '@Clanker: APPROVED, go ahead', command: 'APPROVED' },
  { text: '  clanker, COMPLETE. Thanks!', command: 'COMPLETE' },
  { text: 'clanker COMPLETE\nIt works for me.', command: 'COMPLETE' },
] as const)('"$text" is the $command command: the tag in any case, the word in capitals', ({ text, command }) => {
  expect(commandOf({ text, tag: TAG })).toBe(command);
});

test.each([
  { name: 'in lower case', text: 'clanker approved' },
  { name: 'in title case', text: 'clanker Complete' },
  { name: 'joined to more letters', text: 'clanker COMPLETED' },
  { name: 'after other words', text: 'I think clanker COMPLETE' },
  { name: 'with another tag', text: 'clankers COMPLETE' },
  { name: 'quoted', text: '> clanker COMPLETE\n\nnot yet' },
  { name: 'in code', text: '`clanker COMPLETE`' },
  { name: "in an agent's post", text: '🤖: clanker APPROVED' },
])('a post is no command with the words $name', ({ text }) => {
  expect(commandOf({ text, tag: TAG })).toBeNull();
});

test('a command is for the agent with no @, so a place that needs a tag reads it', () => {
  expect(isOrder({ text: 'clanker COMPLETE', tag: TAG })).toBe(true);
  expect(isOrder({ text: 'clanker complete', tag: TAG })).toBe(false);
});

test('APPROVED is a verdict like a 👍, on the plan above it; COMPLETE is never a comment', () => {
  expect(verdictOfText({ text: 'Clanker APPROVED', tag: TAG })).toBe('approved');
  expect(verdictOfText({ text: 'clanker approved', tag: TAG })).toBeNull();
  expect(readConversation({ tag: TAG, posts: [person({ post: 'asked', text: 'rename it' }), agent({ post: 'plan', text: PLAN }), person({ post: 'yes', text: '@CLANKER APPROVED' })] }))
    .toEqual([{ kind: 'comment', post: 'asked', pendingPlan: Option.none() }, { kind: 'reply verdict', verdict: 'approved', post: 'yes', plan: 'plan' }]);
  expect(readConversation({ tag: TAG, posts: [agent({ post: 'done', text: DONE }), person({ post: 'complete', text: 'clanker COMPLETE' })] })).toEqual([]);
});

test("the agent's Done is its post starting \"- Done in\", after any opening link", () => {
  expect(isDone(DONE)).toBe(true);
  expect(isDone('🤖: https://github.com/o/r/pull/1#issuecomment-2 - Done in https://github.com/o/r/commit/0123. Renamed.')).toBe(true);
  expect(isDone('- Done in https://github.com/o/r/commit/0123. Renamed.')).toBe(false);
  expect(isDone('🤖: - It is done.')).toBe(false);
  expect(openingOf('🤖: https://example.invalid/1 - an answer')).toBe('https://example.invalid/1');
  expect(openingOf('🤖: - an answer')).toBeNull();
});

test.each<{ readonly name: string; readonly posts: ReadonlyArray<Said<string>>; readonly settlement: ReturnType<typeof readSettlement<string>> }>([
  { name: 'no Done yet: nothing settles it', posts: [person({ post: 'asked', text: 'rename it' }), agent({ post: 'plan', text: PLAN }), person({ post: 'complete', text: 'clanker COMPLETE' })], settlement: null },
  {
    name: "anyone's COMPLETE after the Done settles it",
    posts: [person({ post: 'asked', text: 'rename it' }), agent({ post: 'done', text: DONE }), person({ post: 'complete', text: 'Clanker COMPLETE' })],
    settlement: { done: 'done', commands: ['complete'], open: null },
  },
  {
    name: "a COMPLETE before the latest Done is the earlier work's",
    posts: [agent({ post: 'first', text: DONE }), person({ post: 'complete', text: 'clanker COMPLETE' }), agent({ post: 'done', text: DONE })],
    settlement: { done: 'done', commands: [], open: null },
  },
  {
    name: 'a comment after the Done with no answer leaves it open, past a 👀',
    posts: [agent({ post: 'done', text: DONE }), person({ post: 'asked', text: 'and the date?' }), agent({ post: 'eyes', text: '🤖: 👀' }), person({ post: 'complete', text: 'clanker COMPLETE' })],
    settlement: { done: 'done', commands: ['complete'], open: 'feedback after the Done has no answer yet' },
  },
  {
    name: 'an answered comment after the Done leaves nothing open',
    posts: [agent({ post: 'done', text: DONE }), person({ post: 'asked', text: 'thanks, which file?' }), agent({ post: 'answer', text: '🤖: - The README.' })],
    settlement: { done: 'done', commands: [], open: null },
  },
  {
    name: 'a plan after the Done leaves it open, until it is rejected',
    posts: [agent({ post: 'done', text: DONE }), person({ post: 'asked', text: 'and the date?' }), agent({ post: 'plan', text: PLAN })],
    settlement: { done: 'done', commands: [], open: 'a plan posted after the Done is not finished' },
  },
  {
    name: 'a rejected plan after the Done leaves nothing open',
    posts: [agent({ post: 'done', text: DONE }), person({ post: 'asked', text: 'and the date?' }), agent({ post: 'plan', text: PLAN }), person({ post: 'no', text: '👎' })],
    settlement: { done: 'done', commands: [], open: null },
  },
  {
    name: "someone the place doesn't count as a person gives no command",
    posts: [agent({ post: 'done', text: DONE }), someoneElse({ post: 'bot', text: 'clanker COMPLETE' })],
    settlement: { done: 'done', commands: [], open: null },
  },
  {
    name: 'people talking after the Done in a post not for the agent leave nothing open',
    posts: [agent({ post: 'done', text: DONE }), someoneElse({ post: 'chat', text: 'thanks Sam, that works' })],
    settlement: { done: 'done', commands: [], open: null },
  },
])('$name', ({ posts, settlement }) => {
  expect(readSettlement({ posts, tag: TAG })).toEqual(settlement);
});
