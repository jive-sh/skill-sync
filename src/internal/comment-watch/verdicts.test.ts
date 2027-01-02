/**
 * The one rule every place decides plan verdicts by: a person's 👍 or 👎 or the APPROVED command, in a reply for the agent or
 * as a reaction on the newest plan. No "yes" is a verdict, tagged or not.
 */
import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { newestPlan, newestPlanOption, readConversation, verdictOfEmoji, verdictOfEmojiOption, verdictOfText, verdictOfTextOption, type Reaction, type Reading, type Role, type Said } from './verdicts';

const TAG = 'clanker';
const PLAN = '🤖: **Plan**\nDo it.';
const TONES = [
  { tone: 'no skin tone', modifier: '' },
  { tone: 'light', modifier: '\u{1F3FB}' },
  { tone: 'medium-light', modifier: '\u{1F3FC}' },
  { tone: 'medium', modifier: '\u{1F3FD}' },
  { tone: 'medium-dark', modifier: '\u{1F3FE}' },
  { tone: 'dark', modifier: '\u{1F3FF}' },
  { tone: 'the variation selector', modifier: '\u{FE0F}' },
];

const by = (role: Role) => (input: { readonly post: string; readonly text: string; readonly reactions?: ReadonlyArray<Reaction> }): Said<string> => ({ role, reactions: [], ...input });
const agent = by('agent');
const person = by('order');
const other = by('other');
const fromPerson = (emoji: string): Reaction => ({ emoji, byBot: false });
const fromBot = (emoji: string): Reaction => ({ emoji, byBot: true });
const read = (posts: ReadonlyArray<Said<string>>) => readConversation({ posts, tag: TAG });
/** A comment, and the plan it answers while that plan awaits a verdict. */
const comment = (input: { readonly post: string; readonly pendingPlan?: string }): Reading<string> => ({ kind: 'comment', post: input.post, pendingPlan: Option.fromNullishOr(input.pendingPlan) });

test.each(TONES.flatMap(({ tone, modifier }) => [
  { name: `👍 with ${tone}`, emoji: `👍${modifier}`, verdict: 'approved' },
  { name: `👎 with ${tone}`, emoji: `👎${modifier}`, verdict: 'rejected' },
]))('$name is a verdict', ({ emoji, verdict }) => {
  expect(verdictOfEmoji(emoji)).toBe(verdict as never);
});

test.each([
  { name: '👀', emoji: '👀' },
  { name: '❤️', emoji: '❤️' },
  { name: '👌', emoji: '👌' },
  { name: '✅', emoji: '✅' },
  { name: 'GitHub\'s "+1"', emoji: '+1' },
  { name: 'two 👍', emoji: '👍👍' },
  { name: '👍 and 👎', emoji: '👍👎' },
  { name: 'nothing', emoji: '' },
])('$name is no verdict', ({ emoji }) => {
  expect(Option.fromNullOr(verdictOfEmoji(emoji))).toEqual(Option.none());
});

test.each([
  { name: 'the APPROVED command', text: 'clanker APPROVED', verdict: 'approved' },
  { name: 'the APPROVED command with the @ and words after it', text: '@Clanker APPROVED, go ahead', verdict: 'approved' },
  ...TONES.flatMap(({ tone, modifier }) => [
    { name: `👍 with ${tone}`, text: `👍${modifier}`, verdict: 'approved' },
    { name: `👎 with ${tone}`, text: `👎${modifier}`, verdict: 'rejected' },
    { name: `👍 with ${tone} after the tag`, text: `@clanker 👍${modifier}`, verdict: 'approved' },
    { name: `👎 with ${tone} before the tag`, text: `👎${modifier} @clanker`, verdict: 'rejected' },
  ]),
  { name: '👍 in whitespace', text: ' \t👍\n ', verdict: 'approved' },
  { name: '👎 in whitespace', text: '\n👎  ', verdict: 'rejected' },
  { name: '👍 after the tag in capitals and a comma', text: '@CLANKER, 👍', verdict: 'approved' },
  { name: '👎 after the tag and a colon', text: '@clanker: 👎', verdict: 'rejected' },
  { name: '👍 between whitespace and the tag', text: '  @clanker   👍🏽  ', verdict: 'approved' },
])('a reply of $name is a verdict', ({ text, verdict }) => {
  expect(verdictOfText({ text, tag: TAG })).toBe(verdict as never);
});

test.each([
  { name: '"no"', text: 'no' },
  { name: '"yes"', text: 'yes' },
  { name: '"Yes!"', text: 'Yes!' },
  { name: '"YES."', text: 'YES.' },
  { name: '"yes" in whitespace', text: '  yes \n' },
  { name: '"yes" after the tag', text: '@clanker yes' },
  { name: '"yes" after the tag and a comma', text: '@Clanker, yes!' },
  { name: '"yes" after the tag and a colon', text: '@clanker: yes' },
  { name: '"approved" in lower case', text: 'clanker approved' },
  { name: 'more than a "yes"', text: 'yes, but rename it' },
  { name: '"yes please"', text: 'yes please' },
  { name: '"ok"', text: 'ok' },
  { name: 'a 👍 with words after it', text: '👍 looks good' },
  { name: 'a 👍 with words before it', text: 'looks good 👍' },
  { name: 'words, the tag and a 👍', text: 'thanks @clanker 👍' },
  { name: 'two 👍', text: '👍👍' },
  { name: '👍 and 👎', text: '👍 👎' },
  { name: 'another emoji', text: '👀' },
  { name: '❤️', text: '❤️' },
  { name: 'a 👍 tagging someone else', text: '@sam 👍' },
  { name: 'a 👍 after a longer name', text: '@clankers 👍' },
  { name: 'the tag alone', text: '@clanker' },
  { name: 'nothing', text: '' },
])('a reply of $name is no verdict', ({ text }) => {
  expect(Option.fromNullOr(verdictOfText({ text, tag: TAG }))).toEqual(Option.none());
});

test('a tag holding what a pattern would read as syntax is matched as written', () => {
  expect(verdictOfText({ text: '@c.l+ 👍', tag: 'c.l+' })).toBe('approved');
  expect(verdictOfText({ text: 'c.l+ APPROVED', tag: 'c.l+' })).toBe('approved');
  expect(Option.fromNullOr(verdictOfText({ text: '@c.l+ yes', tag: 'c.l+' }))).toEqual(Option.none());
  expect(Option.fromNullOr(verdictOfText({ text: '@cxl 👍', tag: 'c.l+' }))).toEqual(Option.none());
  expect(Option.fromNullOr(verdictOfText({ text: '@cllll 👍', tag: 'c.l+' }))).toEqual(Option.none());
});

test.each<{ readonly name: string; readonly posts: ReadonlyArray<Said<string>>; readonly readings: ReadonlyArray<Reading<string>> }>([
  { name: 'a post for the agent is a comment', posts: [person({ post: 'asked', text: '@clanker rename it' })], readings: [comment({ post: 'asked' })] },
  {
    name: 'a 👍 after a plan approves it',
    posts: [person({ post: 'asked', text: 'rename it' }), agent({ post: 'plan', text: PLAN }), person({ post: 'verdict', text: '👍' })],
    readings: [comment({ post: 'asked' }), { kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a 👎 with a skin tone after a plan rejects it',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'verdict', text: '👎🏽' })],
    readings: [{ kind: 'reply verdict', verdict: 'rejected', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a tagged "yes" after a plan approves nothing: it is a comment that answers the plan',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'verdict', text: '@clanker Yes!' })],
    readings: [comment({ post: 'verdict', pendingPlan: 'plan' })],
  },
  {
    name: 'a reply starting the APPROVED command after a plan approves it',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'verdict', text: 'clanker APPROVED' })],
    readings: [{ kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a tagged 👍 after a plan approves it',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'verdict', text: '@clanker 👍🏿' })],
    readings: [{ kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }],
  },
  {
    name: "a 👍 past the agent's 👀 decides the plan above it",
    posts: [agent({ post: 'plan', text: PLAN }), agent({ post: 'eyes', text: '🤖: 👀' }), person({ post: 'verdict', text: '👍' })],
    readings: [{ kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a 👎 past another automation\'s "..." decides the plan above it',
    posts: [agent({ post: 'plan', text: PLAN }), agent({ post: 'seen', text: '...' }), person({ post: 'verdict', text: '👎' })],
    readings: [{ kind: 'reply verdict', verdict: 'rejected', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a 👍 after a comment of theirs still decides the plan, the agent\'s last post',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'asked', text: 'and rename it' }), person({ post: 'verdict', text: '👍' })],
    readings: [comment({ post: 'asked', pendingPlan: 'plan' }), { kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a plan further down an answer is a plan',
    posts: [agent({ post: 'plan', text: '🤖: It is there because of X.\n\n**Plan**\nMove it.' }), person({ post: 'verdict', text: '👍' })],
    readings: [{ kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a 👍 after an answer that is no plan is a comment',
    posts: [agent({ post: 'answer', text: '🤖: Because.' }), person({ post: 'thumb', text: '👍' })],
    readings: [comment({ post: 'thumb' })],
  },
  {
    name: 'a 👍 with no agent post above it is a comment',
    posts: [person({ post: 'thumb', text: '👍' })],
    readings: [comment({ post: 'thumb' })],
  },
  {
    name: 'a 👍 after an acknowledgement is a comment',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'verdict', text: 'clanker APPROVED' }), agent({ post: 'ack', text: '🤖: Plan is approved, working on it...' }), person({ post: 'thumb', text: '👍' })],
    readings: [{ kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }, comment({ post: 'thumb' })],
  },
  {
    name: 'a second verdict on one plan is a comment',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'no', text: '👎' }), person({ post: 'yes', text: '👍' })],
    readings: [{ kind: 'reply verdict', verdict: 'rejected', post: 'no', plan: 'plan' }, comment({ post: 'yes' })],
  },
  {
    name: 'a verdict on the next plan decides that plan',
    posts: [
      agent({ post: 'first plan', text: PLAN }), person({ post: 'no', text: '👎' }), agent({ post: 'next plan', text: '🤖: **Plan**\nDo that.' }), person({ post: 'yes', text: '👍🏻' }),
    ],
    readings: [{ kind: 'reply verdict', verdict: 'rejected', post: 'no', plan: 'first plan' }, { kind: 'reply verdict', verdict: 'approved', post: 'yes', plan: 'next plan' }],
  },
  {
    name: "someone's 👍 that is not for the agent is nothing",
    posts: [agent({ post: 'plan', text: PLAN }), other({ post: 'thumb', text: '👍' }), other({ post: 'tagged', text: '@clanker 👍' })],
    readings: [],
  },
  {
    name: "an agent's own 👍 is nothing",
    posts: [agent({ post: 'plan', text: PLAN }), agent({ post: 'thumb', text: '🤖: 👍' })],
    readings: [],
  },
  {
    name: "another account's agent's plan is no plan: a 👍 after it is a comment",
    posts: [other({ post: 'theirs', text: PLAN }), person({ post: 'thumb', text: '👍' })],
    readings: [comment({ post: 'thumb' })],
  },
])('$name', ({ posts, readings }) => {
  expect(read(posts)).toEqual(readings);
});

test.each<{ readonly name: string; readonly posts: ReadonlyArray<Said<string>>; readonly readings: ReadonlyArray<Reading<string>> }>([
  { name: "a person's 👍 on the newest plan approves it", posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👍')] })], readings: [{ kind: 'reaction verdict', verdict: 'approved', plan: 'plan' }] },
  { name: "a person's 👎 on the newest plan rejects it", posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👎')] })], readings: [{ kind: 'reaction verdict', verdict: 'rejected', plan: 'plan' }] },
  ...TONES.map(({ tone, modifier }) => ({
    name: `a 👍 with ${tone} approves it`, posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson(`👍${modifier}`)] })], readings: [{ kind: 'reaction verdict' as const, verdict: 'approved' as const, plan: 'plan' }],
  })),
  {
    name: 'a 👍 and a 👎 on it are both given, approval first',
    posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👎'), fromPerson('👍🏾')] })],
    readings: [{ kind: 'reaction verdict', verdict: 'approved', plan: 'plan' }, { kind: 'reaction verdict', verdict: 'rejected', plan: 'plan' }],
  },
  {
    name: "two people's 👍 are one approval",
    posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👍'), fromPerson('👍🏽')] })],
    readings: [{ kind: 'reaction verdict', verdict: 'approved', plan: 'plan' }],
  },
  { name: "a bot's 👍 and 👎 are nothing", posts: [agent({ post: 'plan', text: PLAN, reactions: [fromBot('👍'), fromBot('👎🏻')] })], readings: [] },
  { name: "the agent's own 👀 is nothing", posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👀'), fromBot('👀')] })], readings: [] },
  { name: 'any other emoji is nothing', posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('❤️'), fromPerson('✅'), fromPerson('👌')] })], readings: [] },
  {
    name: "a bot's 👎 beside a person's 👍 leaves the approval alone",
    posts: [agent({ post: 'plan', text: PLAN, reactions: [fromBot('👎'), fromPerson('👍')] })],
    readings: [{ kind: 'reaction verdict', verdict: 'approved', plan: 'plan' }],
  },
  {
    name: 'a 👍 on an older plan is nothing',
    posts: [agent({ post: 'old plan', text: PLAN, reactions: [fromPerson('👍')] }), person({ post: 'asked', text: 'rename it too' }), agent({ post: 'plan', text: '🤖: **Plan**\nDo that.' })],
    readings: [comment({ post: 'asked', pendingPlan: 'old plan' })],
  },
  {
    name: 'a 👍 on the newest plan counts past an answer after it',
    posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👍')] }), agent({ post: 'answer', text: '🤖: Because.' })],
    readings: [{ kind: 'reaction verdict', verdict: 'approved', plan: 'plan' }],
  },
  {
    name: 'a 👍 on a plan a reply decided is nothing',
    posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👍')] }), person({ post: 'verdict', text: '👎' })],
    readings: [{ kind: 'reply verdict', verdict: 'rejected', post: 'verdict', plan: 'plan' }],
  },
  {
    name: 'a reply deciding an older plan leaves a 👍 on the newest to count',
    posts: [agent({ post: 'old plan', text: PLAN }), person({ post: 'verdict', text: '👎' }), agent({ post: 'plan', text: '🤖: **Plan**\nDo that.', reactions: [fromPerson('👍')] })],
    readings: [{ kind: 'reply verdict', verdict: 'rejected', post: 'verdict', plan: 'old plan' }, { kind: 'reaction verdict', verdict: 'approved', plan: 'plan' }],
  },
  {
    name: 'a reaction verdict comes after every reply',
    posts: [agent({ post: 'plan', text: PLAN, reactions: [fromPerson('👍')] }), person({ post: 'asked', text: '@clanker and this' })],
    readings: [comment({ post: 'asked' }), { kind: 'reaction verdict', verdict: 'approved', plan: 'plan' }],
  },
  { name: "a 👍 on a person's comment is nothing more than the comment", posts: [person({ post: 'asked', text: '@clanker rename it', reactions: [fromPerson('👍')] })], readings: [comment({ post: 'asked' })] },
  { name: 'a 👍 on an answer that is no plan is nothing', posts: [agent({ post: 'answer', text: '🤖: Because.', reactions: [fromPerson('👍')] })], readings: [] },
  { name: 'a 👍 on an acknowledgement is nothing', posts: [agent({ post: 'ack', text: '🤖: Plan is approved, working on it...', reactions: [fromPerson('👍')] })], readings: [] },
  { name: "a 👍 on another account's agent's plan is nothing", posts: [other({ post: 'theirs', text: PLAN, reactions: [fromPerson('👍')] })], readings: [] },
])('$name', ({ posts, readings }) => {
  expect(read(posts)).toEqual(readings);
});

test.each<{ readonly name: string; readonly posts: ReadonlyArray<Said<string>>; readonly plan: Option.Option<string> }>([
  {
    name: "the agent's newest plan, past later answers",
    posts: [agent({ post: 'first', text: PLAN }), person({ post: 'asked', text: 'and that' }), agent({ post: 'second', text: '🤖: **Plan**\nDo that.' }), agent({ post: 'answer', text: '🤖: Because.' })],
    plan: Option.some('second'),
  },
  {
    name: "no acknowledgement, nor a plan of anyone else's",
    posts: [agent({ post: 'plan', text: PLAN }), other({ post: 'theirs', text: PLAN }), person({ post: 'mine', text: PLAN }), agent({ post: 'ack', text: '🤖: Plan is approved, working on it...' })],
    plan: Option.some('plan'),
  },
  { name: 'none where the agent posted no plan', posts: [person({ post: 'asked', text: '@clanker why?' }), agent({ post: 'answer', text: '🤖: Because.' })], plan: Option.none() },
  { name: 'none in an empty conversation', posts: [], plan: Option.none() },
])('the newest plan is $name', ({ posts, plan }) => {
  expect(Option.fromUndefinedOr(newestPlan(posts))).toEqual(plan);
});

test.each<{ readonly name: string; readonly posts: ReadonlyArray<Said<string>>; readonly readings: ReadonlyArray<Reading<string>> }>([
  {
    name: 'a comment under a plan nothing decided answers that plan',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'asked', text: '@clanker use the other name' })],
    readings: [comment({ post: 'asked', pendingPlan: 'plan' })],
  },
  {
    name: 'a comment past an answer still answers the plan above it',
    posts: [agent({ post: 'plan', text: PLAN }), agent({ post: 'answer', text: '🤖: Because.' }), person({ post: 'asked', text: '@clanker and this' })],
    readings: [comment({ post: 'asked', pendingPlan: 'plan' })],
  },
  {
    name: 'a comment after a reply decided the plan answers none',
    posts: [agent({ post: 'plan', text: PLAN }), person({ post: 'verdict', text: '👍' }), person({ post: 'asked', text: '@clanker and this' })],
    readings: [{ kind: 'reply verdict', verdict: 'approved', post: 'verdict', plan: 'plan' }, comment({ post: 'asked' })],
  },
  {
    name: 'a comment after a revised plan answers the revised one',
    posts: [agent({ post: 'first', text: PLAN }), person({ post: 'change', text: '@clanker not that' }), agent({ post: 'second', text: '🤖: **Plan**\nDo that.' }), person({ post: 'again', text: '@clanker nearly' })],
    readings: [comment({ post: 'change', pendingPlan: 'first' }), comment({ post: 'again', pendingPlan: 'second' })],
  },
])('$name', ({ posts, readings }) => {
  expect(read(posts)).toEqual(readings);
});

test.each([
  { name: '"yes"', text: '@clanker FEEDBACK: yes' },
  { name: 'a 👍', text: '@clanker FEEDBACK: 👍' },
  { name: '"yes" with the tag in capitals', text: '@Clanker FEEDBACK: Yes!' },
  { name: 'the APPROVED command', text: '@clanker FEEDBACK: APPROVED' },
])('explicit feedback of $name is never a verdict, so it approves no plan', ({ text }) => {
  expect(Option.fromNullOr(verdictOfText({ text, tag: TAG }))).toEqual(Option.none());
  expect(read([agent({ post: 'plan', text: PLAN }), person({ post: 'feedback', text })])).toEqual([comment({ post: 'feedback', pendingPlan: 'plan' })]);
});

test('Option verdict helpers handle matches, non-matches, and prototype keys safely', () => {
  expect(verdictOfEmojiOption('👍🏽')).toEqual(Option.some('approved'));
  expect(verdictOfEmojiOption('👎')).toEqual(Option.some('rejected'));
  expect(verdictOfEmojiOption('toString')).toEqual(Option.none());
  expect(verdictOfTextOption({ text: 'clanker APPROVED', tag: TAG })).toEqual(Option.some('approved'));
  expect(verdictOfTextOption({ text: '@clanker toString', tag: TAG })).toEqual(Option.none());
  expect(newestPlanOption([agent({ post: 'plan', text: PLAN })])).toEqual(Option.some('plan'));
  expect(newestPlanOption([])).toEqual(Option.none());
});
