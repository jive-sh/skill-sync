/**
 * The two commands every platform takes, `clanker APPROVED` and `clanker COMPLETE`, and when a discussion can be settled: the
 * shared rules each source reads its posts by (`protocol.ts`, `verdicts.ts`, `settlement.ts`).
 */
import { expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { commandOf, isDone, isOrder, openingOf } from './protocol';
import { targetKey } from './key';
import { created, ordinaryRequest } from './notice';
import { projectOf, projectOfOption } from './routing';
import { latestDone, readSettlement, resolveSignalKey, settleSignals, type SettleFacts } from './settlement';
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
  expect(Option.fromNullOr(commandOf({ text, tag: TAG }))).toEqual(Option.none());
});

test('a command is for the agent with no @, so a place that needs a tag reads it', () => {
  expect(isOrder({ text: 'clanker COMPLETE', tag: TAG })).toBe(true);
  expect(isOrder({ text: 'clanker complete', tag: TAG })).toBe(false);
});

test('APPROVED is a verdict like a 👍, on the plan above it; COMPLETE is never a comment', () => {
  expect(verdictOfText({ text: 'Clanker APPROVED', tag: TAG })).toBe('approved');
  expect(Option.fromNullOr(verdictOfText({ text: 'clanker approved', tag: TAG }))).toEqual(Option.none());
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
  expect(Option.fromNullOr(openingOf('🤖: - an answer'))).toEqual(Option.none());
});

const ASKED = person({ post: 'asked', text: 'rename it' });
const noChecks = Option.none<{ readonly emoji: string; readonly original: ReadonlyArray<string>; readonly done: ReadonlyArray<string> }>();
const checks = ({ original = [], done = [] }: { readonly original?: ReadonlyArray<string>; readonly done?: ReadonlyArray<string> }) =>
  Option.some({ emoji: '✅', original, done });
const facts = ({ posts, checks: givenChecks = noChecks, resolved = false }: { readonly posts: ReadonlyArray<Said<string>>; readonly checks?: SettleFacts<string>['checks']; readonly resolved?: boolean }): SettleFacts<string> =>
  ({ posts, tag: TAG, original: Option.getOrThrow(EffectArray.head(posts)).post, checks: givenChecks, resolved });
/** What settles a discussion, as `[post, person]`, oldest first. */
const settledBy = (given: ReturnType<typeof readSettlement<string>>) => given.map((g) => [g.post, g.person] as const);

test.each<{ readonly name: string; readonly facts: SettleFacts<string>; readonly settledBy: ReadonlyArray<readonly [string, Option.Option<string>]> }>([
  { name: 'nothing settles a discussion with no signal in it', facts: facts({ posts: [ASKED, agent({ post: 'done', text: DONE })], checks: checks({}) }), settledBy: [] },
  {
    name: 'a COMPLETE settles it with no Done yet',
    facts: facts({ posts: [ASKED, agent({ post: 'plan', text: PLAN }), person({ post: 'complete', text: 'clanker COMPLETE' })] }),
    settledBy: [['complete', Option.none()]],
  },
  {
    name: 'a COMPLETE before the latest Done still settles it',
    facts: facts({ posts: [ASKED, agent({ post: 'first', text: DONE }), person({ post: 'complete', text: 'Clanker COMPLETE' }), agent({ post: 'done', text: DONE })] }),
    settledBy: [['complete', Option.none()]],
  },
  {
    name: 'a pending plan or an unanswered comment holds no COMPLETE back',
    facts: facts({ posts: [ASKED, agent({ post: 'done', text: DONE }), person({ post: 'more', text: 'and the date?' }), agent({ post: 'plan', text: PLAN }), person({ post: 'complete', text: '@clanker COMPLETE' })] }),
    settledBy: [['complete', Option.none()]],
  },
  {
    name: "someone the place doesn't count as a person gives no command",
    facts: facts({ posts: [ASKED, agent({ post: 'done', text: DONE }), someoneElse({ post: 'bot', text: 'clanker COMPLETE' })] }),
    settledBy: [],
  },
  {
    name: 'a ✅ on the first post settles it with no Done, whoever left it and whenever',
    facts: facts({ posts: [ASKED, agent({ post: 'plan', text: PLAN })], checks: checks({ original: ['sam', 'kim', 'sam'] }) }),
    settledBy: [['asked', Option.some('sam')], ['asked', Option.some('kim')]],
  },
  {
    name: "a ✅ on the agent's latest Done settles it",
    facts: facts({ posts: [ASKED, agent({ post: 'first', text: DONE }), agent({ post: 'done', text: DONE })], checks: checks({ done: ['sam'] }) }),
    settledBy: [['done', Option.some('sam')]],
  },
  {
    name: 'a ✅ on the Done counts as nothing where there is no Done',
    facts: facts({ posts: [ASKED, agent({ post: 'plan', text: PLAN })], checks: checks({ done: ['sam'] }) }),
    settledBy: [],
  },
  {
    name: 'every signal counts, the first post before the Done before COMPLETE',
    facts: facts({ posts: [ASKED, agent({ post: 'done', text: DONE }), person({ post: 'complete', text: 'clanker COMPLETE' })], checks: checks({ original: ['kim'], done: ['sam'] }) }),
    settledBy: [['asked', Option.some('kim')], ['done', Option.some('sam')], ['complete', Option.none()]],
  },
  {
    name: 'a place that counts no reactions settles on COMPLETE alone',
    facts: facts({ posts: [ASKED, agent({ post: 'done', text: DONE })] }),
    settledBy: [],
  },
])('$name', ({ facts, settledBy: expected }) => {
  expect(settledBy(readSettlement(facts))).toEqual([...expected]);
});

test('the same facts give the same signals on every read, each named by its post and who gave it', () => {
  const read = (posts: ReadonlyArray<Said<string>>, original: ReadonlyArray<string>) => settleSignals({
    facts: facts({ posts, checks: checks({ original }) }), source: 'slack', discussion: 'T/C/1', conversation: 'T/C/1',
    ref: '{}', target: { kind: 'project', id: 'p' }, url: 'https://example.invalid/1', idOf: (post) => post,
  });
  const before = read([ASKED, person({ post: 'complete', text: 'clanker COMPLETE' })], ['sam']);
  const after = read([ASKED, person({ post: 'complete', text: 'clanker COMPLETE' }), agent({ post: 'later', text: DONE })], ['sam', 'kim']);
  expect(before.map((s) => s.said)).toEqual(['✅ on the first post', 'clanker COMPLETE']);
  expect(after.filter((s) => before.some((b) => b.key === s.key)).map((s) => s.said)).toEqual(['✅ on the first post', 'clanker COMPLETE']);
  expect(new Set(after.map((s) => s.key)).size).toBe(3);
  expect(after.every((s) => s.discussion === 'T/C/1' && s.conversation === 'T/C/1')).toBe(true);
});

const signalsOf = (input: Parameters<typeof facts>[0]) => settleSignals({
  facts: facts(input), source: 'google-doc:doc', discussion: 'comment', conversation: 'comment',
  ref: '{}', target: { kind: 'project' }, url: 'https://example.invalid/1', idOf: (post) => post,
});

test.each<{ readonly name: string; readonly input: Parameters<typeof facts>[0]; readonly said: ReadonlyArray<string> }>([
  { name: 'a person resolving a discussion the agent is in settles it, with no Done and no command', input: { posts: [ASKED, agent({ post: 'plan', text: PLAN })], resolved: true }, said: ['resolved by a person'] },
  { name: 'a resolve settles a discussion holding only a request', input: { posts: [ASKED], resolved: true }, said: ['resolved by a person'] },
  { name: 'an open discussion gives no resolve', input: { posts: [ASKED, agent({ post: 'plan', text: PLAN })] }, said: [] },
  { name: 'a resolved discussion neither the agent nor a request is in settles nothing', input: { posts: [someoneElse({ post: 'talk', text: 'looks good' })], resolved: true }, said: [] },
  {
    name: 'a resolve after a COMPLETE is the watch settling it, and adds no signal',
    input: { posts: [ASKED, person({ post: 'complete', text: 'clanker COMPLETE' })], resolved: true }, said: ['clanker COMPLETE'],
  },
  { name: 'a resolve after a ✅ adds no signal', input: { posts: [ASKED], checks: checks({ original: ['sam'] }), resolved: true }, said: ['✅ on the first post'] },
])('$name', ({ input, said }) => {
  expect(signalsOf(input).map((s) => s.said)).toEqual([...said]);
});

test("a resolve is one signal per discussion, the same on every read, and the discussion's own key", () => {
  const first = signalsOf({ posts: [ASKED], resolved: true });
  const again = signalsOf({ posts: [ASKED, agent({ post: 'later', text: DONE })], resolved: true });
  expect(again.map((s) => s.key)).toEqual(first.map((s) => s.key));
  expect(first.map((s) => s.key)).toEqual([resolveSignalKey({ source: 'google-doc:doc', discussion: 'comment' })]);
  expect(Option.getOrThrow(EffectArray.head(first)).key).not.toBe(resolveSignalKey({ source: 'google-doc:doc', discussion: 'another comment' }));
});

test('latestDone returns the last agent Done as an Option', () => {
  expect(Option.isNone(latestDone([ASKED, person({ post: 'fake', text: DONE })]))).toBe(true);
  expect(latestDone([ASKED, agent({ post: 'first', text: DONE }), agent({ post: 'second', text: DONE })])).toEqual(Option.some('second'));
});

test('ordinaryRequest and created validate commands, verdicts, and ISO timestamps', () => {
  expect(ordinaryRequest({ text: 'please rename it', tag: TAG })).toBe(true);
  expect(ordinaryRequest({ text: 'clanker APPROVED', tag: TAG })).toBe(false);
  expect(ordinaryRequest({ text: 'clanker COMPLETE', tag: TAG })).toBe(false);
  expect(created('2026-01-02T03:04:05Z')).toBe(Date.parse('2026-01-02T03:04:05Z') / 1000);
  expect(Number.isNaN(created(Option.getOrNull(Option.none())))).toBe(true);
  expect(Number.isNaN(created(Option.getOrUndefined(Option.none())))).toBe(true);
  expect(Number.isNaN(created('not-a-timestamp'))).toBe(true);
});

test('projectOfOption and targetKey preserve project fallback and partition precedence', () => {
  expect(projectOfOption({ target: { kind: 'project', id: 'own' }, project: 'fallback' })).toEqual(Option.some('own'));
  expect(projectOfOption({ target: { kind: 'project' }, project: 'fallback' })).toEqual(Option.some('fallback'));
  expect(projectOfOption({ target: { kind: 'pull request', url: 'https://example.invalid/pr/1' }, project: 'fallback' })).toEqual(Option.some('fallback'));
  expect(Option.isNone(projectOfOption({ target: { kind: 'project' }, project: Option.getOrUndefined(Option.none()) }))).toBe(true);
  expect(Option.fromUndefinedOr(projectOf({ target: { kind: 'project' }, project: Option.getOrUndefined(Option.none()) }))).toEqual(Option.none());
  expect(targetKey({ kind: 'project' })).toBe(targetKey({ kind: 'project', id: '' }));
  expect(targetKey({ kind: 'project', id: 'p', partition: '' })).toBe(targetKey({ kind: 'project', id: 'p' }));
  expect(targetKey({ kind: 'project', id: 'p', partition: 'part' })).not.toBe(targetKey({ kind: 'project', id: 'p' }));
});

