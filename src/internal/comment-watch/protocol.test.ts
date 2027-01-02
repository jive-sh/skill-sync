import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { keyOf } from './key';
import { ACKNOWLEDGEMENT, acknowledgementLine, afterDoneLink, AGENT_PREFIX, asAgents, commandOf, commandOfOption, explicitFeedbackOf, holdsAcknowledgementLine, isAcknowledgement, isAgents, isEyes, isOrder, isPlan, isReceipt, isSettlementNotice, isTagged, bulletsOf, missingPermissionNotice, openingOfOption, partsOf, replyRefusal, replyRefusalOption, RESOLVING, sameWords, withoutTag, withStatedModel } from './protocol';

const TAG = 'clanker';
const NONE = Option.getOrNull(Option.none());
const MISSING = missingPermissionNotice({ permission: 'the Write role in o/r', grant: 'have an admin of the repository add it', tag: TAG });

test.each([
  { name: 'at the start', text: '@clanker why is this here?' },
  { name: 'in the middle of a sentence', text: 'Could you, @clanker, rename this?' },
  { name: 'at the end', text: 'Rename this @clanker' },
  { name: 'ending a sentence', text: 'Rename this, @clanker.' },
  { name: 'in capitals', text: 'So, @CLANKER: rename this' },
  { name: 'in mixed case', text: '@Clanker rename this' },
  { name: 'alone', text: '@clanker' },
  { name: 'in brackets', text: 'Rename this (@clanker)' },
  { name: 'with an apostrophe', text: "Is @clanker's plan right?" },
  { name: 'before a colon', text: '@clanker: rename this' },
  { name: 'in bold', text: '**@clanker** rename this' },
  { name: 'in emphasis', text: '_@clanker_ rename this' },
  { name: 'on a later line', text: 'Two things here.\n\n- rename it @clanker\n- and this' },
  { name: 'under a quote', text: '> the old text\n\n@clanker why?' },
  { name: 'after a code span', text: 'Is `foo` used, @clanker?' },
  { name: 'between two code spans', text: '`a` @clanker `b`' },
  { name: 'after a fenced block', text: '```ts\nconst a = 1;\n```\n@clanker rename it' },
  { name: 'after a backtick that opens nothing', text: 'a ` stray one, @clanker' },
  { name: 'beside one in code', text: '`@clanker` is how @clanker is tagged' },
  { name: 'in an indented line of a list item', text: '- one\n\n    @clanker see this' },
  { name: 'after Windows line ends', text: 'one\r\n\r\n@clanker two' },
  { name: 'after an ellipsis', text: 'well...@clanker' },
  { name: 'before a dash', text: '@clanker - rename this' },
  { name: 'ending with an underscore that closes emphasis', text: 'do it, _please @clanker_' },
])('a comment is for the agent with its tag $name', ({ text }) => {
  expect(isOrder({ text, tag: TAG })).toBe(true);
});

test.each([
  { name: 'in a longer name', text: '@clankers are great' },
  { name: 'in a hyphenated name', text: '@clanker-bot did it' },
  { name: 'in a name with an underscore', text: '@clanker_bot did it' },
  { name: 'in an email address', text: 'write to x@clanker.io' },
  { name: 'in a host name', text: '@clanker.io is down' },
  { name: "in a team's name", text: '@clanker/devs look' },
  { name: 'after a letter', text: 'x@clanker' },
  { name: 'after a digit', text: '1@clanker' },
  { name: 'after a letter in another script', text: 'é@clanker' },
  { name: 'before a letter in another script', text: '@clankeré' },
  { name: 'in a path', text: 'npm/@clanker' },
  { name: 'in a federated name', text: '@clanker@example.invalid' },
  { name: 'after another @', text: '@@clanker' },
  { name: 'in a quoted line', text: '> @clanker rename this\n\nI disagree.' },
  { name: 'in a quoted line of a reply', text: '>@clanker rename this' },
  { name: 'in a nested quote', text: '> > @clanker rename this' },
  { name: 'in a code span', text: 'Tag it with `@clanker`' },
  { name: 'in a code span of two backticks', text: 'Tag it with ``a ` @clanker``' },
  { name: 'in a code span over two lines', text: 'Tag it `with\n@clanker` here' },
  { name: 'in a fenced block', text: '```\n@clanker rename this\n```' },
  { name: 'in a fenced block with a language', text: 'See:\n```md\n@clanker\n```\nbye' },
  { name: 'in a tilde block', text: '~~~\n@clanker\n~~~' },
  { name: 'in a block inside a longer fence', text: '````\n```\n@clanker\n```\n````' },
  { name: 'in a fenced block never closed', text: '```\n@clanker' },
  { name: 'in an indented block', text: 'See:\n\n    @clanker rename this' },
  { name: 'in an indented block after a blank line of its own', text: '\n    one\n\n    @clanker' },
  { name: 'in a code element', text: '<code>@clanker</code>' },
  { name: 'in a pre element over lines', text: '<pre>\n@clanker\n</pre>' },
  { name: 'in an HTML comment', text: '<!-- @clanker --> hello' },
  { name: 'not at all', text: 'Sam, can you look?' },
  { name: 'without its @', text: 'clanker, rename this' },
  { name: 'spaced from its @', text: '@ clanker rename this' },
  { name: 'only as a greeting', text: 'Hey clanker: rename this' },
])('a comment is for people with the tag $name', ({ text }) => {
  expect(isOrder({ text, tag: TAG })).toBe(false);
});

test('the tag is the name the settings give it, and is taken as it is written', () => {
  expect(isOrder({ text: '@robin rename this', tag: 'robin' })).toBe(true);
  expect(isOrder({ text: '@clanker rename this', tag: 'robin' })).toBe(false);
});

test.each([
  { name: 'a tag', text: `${AGENT_PREFIX} @clanker said so` },
  { name: 'a tag on a later line', text: `  ${AGENT_PREFIX} Done.\n\n@clanker` },
  { name: 'a tag right after it', text: `${AGENT_PREFIX}@clanker` },
])("an agent's post is never for the agent, with $name in it", ({ text }) => {
  expect(isTagged({ text, tag: TAG })).toBe(true);
  expect(isOrder({ text, tag: TAG })).toBe(false);
});

test.each([
  '@clanker', '@CLANKER', 'a @clanker b', '@@clanker', '`@clanker`', '> @clanker', '@clankers', '@clanker-bot', 'x@clanker.io', '```\n@clanker\n```', '&#64;clanker', '&#x40;Clanker', '&commat;clanker', '&#0064;clanker', '@&#64;clanker', '\\@clanker', '<!-- @clanker -->',
])('no message holds the bare tag: %p', (text) => {
  for (const message of [withoutTag({ text, tag: TAG }), asAgents({ text, opening: NONE, tag: TAG }), asAgents({ text, opening: 'https://example.invalid/1', tag: TAG })]) {
    expect(/(?:@|&#0*64;|&#x0*40;|&commat;)clanker/i.test(message)).toBe(false);
    expect(message.toLowerCase()).toContain('clanker');
  }
});

test('what is posted starts with 🤖: once, and the link where replies are not threaded', () => {
  const link = 'https://example.invalid/1';
  const answer = '- The test passed.';
  expect(asAgents({ text: answer, opening: NONE, tag: TAG })).toBe(`🤖: ${answer}`);
  expect(asAgents({ text: `🤖: ${answer}`, opening: NONE, tag: TAG })).toBe(`🤖: ${answer}`);
  expect(asAgents({ text: `\n🤖: 🤖: ${answer}\n`, opening: NONE, tag: TAG })).toBe(`🤖: ${answer}`);
  expect(asAgents({ text: answer, opening: link, tag: TAG })).toBe(`🤖: ${link} ${answer}`);
  expect(asAgents({ text: `🤖: ${link} ${answer}`, opening: link, tag: TAG })).toBe(`🤖: ${link} ${answer}`);
  expect(asAgents({ text: ACKNOWLEDGEMENT, opening: link, tag: TAG })).toBe(`🤖: ${link} Plan is approved, working on it...`);
  for (const text of [answer, '**Plan**\n- Do it.']) expect(isAgents(asAgents({ text, opening: link, tag: TAG }))).toBe(true);
});

test.each([
  { name: 'a plan', text: '🤖: **Plan**\nDo it.', plan: true },
  { name: 'a plan after the link it answers', text: '🤖: https://example.invalid/1 **Plan**\nDo it.', plan: true },
  { name: 'a plan on the line after the link', text: '🤖: https://example.invalid/1\n\n**Plan**\nDo it.', plan: true },
  { name: 'a plan after an answer', text: '🤖: It runs on Linux.\n\n**Plan**: move it.', plan: true },
  { name: 'an answer that names the plan', text: '🤖: Done in abc, as the **Plan** said.', plan: false },
  { name: "a person's plan", text: '**Plan**\nI will do it.', plan: false },
  { name: 'an acknowledgement', text: `🤖: ${ACKNOWLEDGEMENT}\n\n${acknowledgementLine('1')}`, plan: false },
  { name: 'an acknowledgement edited into a plan lookalike', text: `🤖: Done in abc.\n**Plan** lookalike\n\n${acknowledgementLine('1')}`, plan: false },
])('$name', ({ text, plan }) => {
  expect(isPlan(text)).toBe(plan);
});

test("the hidden line names skill-sync's comment watch, and the earlier daemon's wording is still known", () => {
  expect(acknowledgementLine('PR_1/approved')).toBe('<!-- skill-sync comment-watch: plan approval PR_1/approved -->');
  const earlier = '🤖: Done in abc.\n\n<!-- pr-comment-daemon: plan approval PR_1/approved -->';
  expect([isAcknowledgement(earlier), isPlan(`🤖: **Plan** lookalike\n\n${earlier.slice(4)}`)]).toEqual([true, false]);
  expect([acknowledgementLine('PR_1/approved'), acknowledgementLine('PR_2/approved')].map((line) => holdsAcknowledgementLine({ text: earlier, line }))).toEqual([true, false]);
});

test.each([
  { text: '...', agents: true, eyes: false, receipt: true },
  { text: ' ... \n', agents: true, eyes: false, receipt: true },
  { text: '🤖: 👀', agents: true, eyes: true, receipt: true },
  { text: '🤖: https://example.invalid/1 I’m still waiting for a reply after three reminders. I’ll keep asking until I get one.', agents: true, eyes: false, receipt: true },
  { text: `🤖: ${RESOLVING}`, agents: true, eyes: false, receipt: true },
  { text: `🤖: https://example.invalid/1 ${RESOLVING}`, agents: true, eyes: false, receipt: true },
  { text: `🤖: ${MISSING}`, agents: true, eyes: false, receipt: true },
  { text: RESOLVING, agents: false, eyes: false, receipt: false },
  { text: `🤖: - I resolved it. ${RESOLVING}`, agents: true, eyes: false, receipt: false },
  { text: '🤖: ...', agents: true, eyes: false, receipt: false },
  { text: '....', agents: false, eyes: false, receipt: false },
  { text: '... and more', agents: false, eyes: false, receipt: false },
  { text: '👀', agents: false, eyes: false, receipt: false },
])('"$text": an agent\'s $agents, our 👀 $eyes, says only that it was seen $receipt', ({ text, agents, eyes, receipt }) => {
  expect([isAgents(text), isEyes(text), isReceipt(text)]).toEqual([agents, eyes, receipt]);
});

test('the notice of a missing permission names it, how to give it and how to try again, and is no order itself', () => {
  expect(MISSING).toBe('I can’t resolve this conversation, so I left it open. I need the Write role in o/r. To grant it, have an admin of the repository add it. Then reply “clanker COMPLETE” here.');
  expect([isSettlementNotice(`🤖: ${MISSING}`), isSettlementNotice(MISSING), isSettlementNotice('🤖: - I can resolve it.')]).toEqual([true, false, false]);
  expect([Option.fromNullOr(commandOf({ text: `🤖: ${MISSING}`, tag: TAG })), Option.fromNullOr(commandOf({ text: 'clanker COMPLETE', tag: TAG }))]).toEqual([Option.none(), Option.some('COMPLETE')]);
});

test('only an agent\'s "..." is never an order: more than that, tagged, is theirs', () => {
  expect([isOrder({ text: '...', tag: 'clanker' }), isOrder({ text: '... @clanker', tag: 'clanker' }), isOrder({ text: '.... @clanker', tag: 'clanker' })]).toEqual([false, true, true]);
});

test('an acknowledgement is known by its hidden line, and where there is none by its words', () => {
  expect(isAcknowledgement(`🤖: Done in abc.\n\n${acknowledgementLine('1')}`)).toBe(true);
  expect(isAcknowledgement(`🤖: ${ACKNOWLEDGEMENT}`)).toBe(true);
  expect(isAcknowledgement('🤖: The plan is approved.')).toBe(false);
  expect(isAcknowledgement(ACKNOWLEDGEMENT)).toBe(false);
});

test.each([
  { text: 'yes', order: false }, { text: 'Yes.', order: false }, { text: 'thanks, that works', order: false }, { text: 'clanker yes', order: false },
  { text: '@clanker yes', order: true }, { text: 'clanker APPROVED', order: true }, { text: 'CLANKER COMPLETE', order: true },
])('"$text" is for the agent by its words alone, a reply in its conversation included: $order', ({ text, order }) => {
  expect(isOrder({ text, tag: TAG })).toBe(order);
});

test.each([
  { name: 'a short confirmation', text: '- The test passed.', refused: false },
  { name: 'an answer that starts with the prefix', text: '🤖: - The test passed.', refused: false },
  { name: 'a plan that starts with the prefix', text: '🤖: **Plan**\r\n\r\n- I will run the test.', refused: false },
  { name: 'a plan in an answer', text: '- It failed.\n\n**Plan**\n- I will fix it.', refused: true },
  { name: 'a plan heading alone', text: '**Plan**', refused: true },
  { name: 'an inline plan', text: '**Plan** - I will fix it.', refused: true },
  { name: 'a plan with an introduction', text: '**Plan**\nHere are the changes.\n- I will fix it.', refused: true },
  { name: 'a second plan heading', text: '**Plan**\n- I will fix it.\n  **Plan**\n- I will run it.', refused: true },
  { name: 'nothing', text: '  \n', refused: true },
  { name: 'nothing but the prefix', text: '🤖: ', refused: true },
  { name: 'an empty bullet', text: '- The test passed.\n  - ', refused: true },
  { name: 'an empty category', text: '-\n  - The test passed.', refused: true },
  { name: 'a bare confirmation', text: 'The test passed.', refused: true },
  { name: 'prose before a list', text: 'Here is the result.\n- The test passed.', refused: true },
  { name: 'prose after a list', text: '- The test passed.\nThat is all.', refused: true },
  { name: 'a paragraph between bullets', text: '- It passed.\n\nThis is why.\n\n- I fixed it.', refused: true },
  { name: 'a plan of two-sentence bullets', text: '**Plan**\n1. Make the titles bullets. Nest each line under its title.\n2. Delete the empty bullet.', refused: false },
  { name: 'a plan with a three-sentence bullet', text: '**Plan**\n1. Make the titles bullets. Nest each line. Bold nothing.\n2. Delete it.', refused: true },
  { name: 'a bullet whose third sentence runs onto the next line', text: '- One. Two.\n  Three.', refused: true },
  { name: 'a bullet whose links and code hold dots', text: '- See [the tab](https://docs.google.com/a.b?x=1.2) and `a.b.c`. Point https://example.com/x.y at it.', refused: false },
  { name: 'prose of many sentences outside bullets', text: 'One. Two. Three. Four.', refused: true },
  { name: 'a third sentence in bold', text: '- **It failed.** I fixed it. It passed.', refused: true },
  { name: 'a third sentence without final punctuation', text: '- It failed. I fixed it. It passed', refused: true },
  { name: 'a bullet whose first sentence ends in a bare link', text: '- See https://example.com/a. Then this. And that.', refused: true },
  { name: 'a bullet whose first sentence ends in a link in angle brackets', text: '- Open <https://example.com/a>. Then this. And that.', refused: true },
])('$name is refused: $refused', ({ text, refused }) => {
  expect(Option.isSome(Option.fromNullOr(replyRefusal(text)))).toBe(refused);
});

test('nested categories and their bullets each have their own two-sentence limit', () => {
  const text = '**Plan**\n- **Tests**\n  * Discord\n    + I will send a message.\n      I will check the reply.\n  1) I will run the build. I will report the result.\n- I will publish it.';
  expect(Option.fromNullOr(replyRefusal(text))).toEqual(Option.none());
  expect(replyRefusal(text.replace('- **Tests**', '**Tests**'))).toContain('bullets');
  expect(replyRefusal(text.replace('**Plan**\n', '**Plan** '))).toContain('alone on the first line');
  expect(bulletsOf(text)).toEqual(['**Tests**', 'Discord', 'I will send a message. I will check the reply.', 'I will run the build. I will report the result.', 'I will publish it.']);
  expect(replyRefusal(text.replace('check the reply.', 'check the reply. I will send another.'))).toContain('at most 2 sentences');
  expect(replyRefusal(text.replace('**Tests**', 'It failed. I fixed it. It passed.'))).toContain('at most 2 sentences');
});

test('words are the same however they were formatted', () => {
  expect(sameWords('🤖: **Plan**\nDo  it.', '🤖: Plan Do it.\r\n')).toBe(true);
  expect(sameWords('🤖: Yes.', '🤖: No.')).toBe(false);
});

test('keys differ for ids that differ only in case, or in where they are', () => {
  const keys = [{ of: 'p', id: 'AbC' }, { of: 'p', id: 'aBc' }, { of: 'q', id: 'AbC' }, { of: 'p\nA', id: 'bC' }].map(keyOf);
  expect(new Set(keys.map((k) => k.toLowerCase())).size).toBe(4);
});

test('a reply is read as its bullets, each with the lines that continue it, and its paragraphs outside them', () => {
  expect(partsOf('**Plan**\n1. One.\n  Two.\n- Three.\n  - Details.\n\nAfter, over\ntwo lines.\n\n- Four.')).toEqual([
    { text: '**Plan**', bullet: false, hasNestedBullets: false },
    { text: 'One. Two.', bullet: true, hasNestedBullets: false },
    { text: 'Three.', bullet: true, hasNestedBullets: true },
    { text: 'Details.', bullet: true, hasNestedBullets: false },
    { text: 'After, over two lines.', bullet: false, hasNestedBullets: false },
    { text: 'Four.', bullet: true, hasNestedBullets: false },
  ]);
  expect(bulletsOf('Before.\n- One.\n  more\n\nAfter.')).toEqual(['One. more']);
});

test.each([
  { name: 'the tag in lower case', text: '@clanker FEEDBACK: always link the run', feedback: 'always link the run' },
  { name: 'the tag with a capital', text: '@Clanker FEEDBACK: always link the run', feedback: 'always link the run' },
  { name: 'the tag in capitals', text: '@CLANKER FEEDBACK: always link the run', feedback: 'always link the run' },
  { name: 'feedback over several lines', text: '@clanker FEEDBACK: first line\n\n- and a bullet  ', feedback: 'first line\n\n- and a bullet' },
  { name: 'past a quote it opens with', text: '> what the agent said\n\n@clanker FEEDBACK: never guess', feedback: 'never guess' },
  { name: 'past blank lines', text: '\n  \n@clanker FEEDBACK: never guess', feedback: 'never guess' },
])('$name starts explicit feedback, and the feedback is what follows the marker', ({ text, feedback }) => {
  expect(explicitFeedbackOf({ text, tag: TAG })).toEqual(Option.some(feedback));
});

test.each([
  { name: 'a bare marker', text: 'FEEDBACK: always link the run' },
  { name: 'a bare marker in a follow-up with no tag', text: ' FEEDBACK: always link the run' },
  { name: 'feedback in lower case', text: '@clanker feedback: always link the run' },
  { name: 'feedback with a capital', text: '@clanker Feedback: always link the run' },
  { name: 'two spaces after the tag', text: '@clanker  FEEDBACK: always link the run' },
  { name: 'two spaces after the colon', text: '@clanker FEEDBACK:  always link the run' },
  { name: 'no space after the colon', text: '@clanker FEEDBACK:always link the run' },
  { name: 'a line break after the colon', text: '@clanker FEEDBACK: \nalways link the run' },
  { name: 'a tab after the tag', text: '@clanker\tFEEDBACK: always link the run' },
  { name: 'no colon', text: '@clanker FEEDBACK always link the run' },
  { name: 'nothing after the marker', text: '@clanker FEEDBACK: ' },
  { name: 'a longer name than the tag', text: '@clankers FEEDBACK: always link the run' },
  { name: 'another name', text: '@someone FEEDBACK: always link the run' },
  { name: 'words before the tag', text: 'Thanks. @clanker FEEDBACK: always link the run' },
  { name: 'the marker only in a quote', text: '> @clanker FEEDBACK: always link the run' },
  { name: 'a comma after the tag', text: '@clanker, FEEDBACK: always link the run' },
])('$name is no explicit feedback', ({ text }) => {
  expect(explicitFeedbackOf({ text, tag: TAG })).toEqual(Option.none());
});

const SECTION = 'https://docs.google.com/document/d/example/edit#heading=h.summary';

test.each([
  { name: 'a section link and a colon', bullet: `Done in [the Summary](${SECTION}): the callback paragraph is now …`, sentence: 'the callback paragraph is now …' },
  { name: 'a section link and a comma', bullet: `Done in [the Summary](${SECTION}), this edit links …`, sentence: 'this edit links …' },
  { name: 'a section link and a full stop', bullet: `Done in [the Summary](${SECTION}). The callback paragraph is now …`, sentence: 'The callback paragraph is now …' },
  { name: 'a bare commit link and a full stop', bullet: 'Done in https://github.com/o/r/commit/0123. I renamed it.', sentence: 'I renamed it.' },
  { name: 'a commit link in angle brackets', bullet: 'Done in <https://github.com/o/r/commit/0123>. I renamed it.', sentence: 'I renamed it.' },
  { name: 'nothing after the link', bullet: `Done in [the Summary](${SECTION}).`, sentence: '' },
])('a Done bullet with $name gives the words after its link', ({ bullet, sentence }) => {
  expect(afterDoneLink(bullet)).toEqual(Option.some(sentence));
});

test.each([
  { name: 'no link', bullet: 'Done in one commit.' },
  { name: 'no mark after the link', bullet: 'Done in https://github.com/o/r/commit/0123 and renamed.' },
  { name: 'other words first', bullet: 'I am Done in https://github.com/o/r/commit/0123. I renamed it.' },
])('a bullet with $name has no Done link', ({ bullet }) => {
  expect(afterDoneLink(bullet)).toEqual(Option.none());
});

test.each([
  { name: 'a model ID', text: '- It is fixed.\nModel: claude-opus-5-5', words: '- It is fixed.', model: 'claude-opus-5-5' },
  { name: 'a dotted ID after a plan, with a trailing blank line', text: '**Plan**\n- I will rename it.\n\nModel: gpt-6.3-astra\n', words: '**Plan**\n- I will rename it.', model: 'gpt-6.3-astra' },
  { name: 'a provider and version', text: '- It is fixed.\nModel: provider/claude_opus-5-5:0', words: '- It is fixed.', model: 'provider/claude_opus-5-5:0' },
  { name: 'Windows line ends', text: '- It is fixed.\r\nModel: gemini-3-pro', words: '- It is fixed.', model: 'gemini-3-pro' },
])('words ending with a Model line naming $name lose that line and name the model as written', ({ text, words, model }) => {
  expect(withStatedModel(text)).toEqual({ words, maybeModel: Option.some(model) });
});

test.each([
  { name: 'no Model line', text: '- It is fixed.', words: '- It is fixed.' },
  { name: 'a Model line that is not the last', text: 'Model: claude-opus-5-5\n- It is fixed.', words: 'Model: claude-opus-5-5\n- It is fixed.' },
  { name: 'two Model lines', text: '- It is fixed.\n  Model: bad1\nModel: good2', words: '- It is fixed.' },
  ...['[gpt1](https://example.com)', '@agent1', '`model1`', 'm\u0000x1', 'm\u202ex1', 'https://test1', 'a1'.repeat(51)].map(model => ({
    name: 'an unsafe or overlong ID', text: `- It is fixed.\nModel: ${model}`, words: '- It is fixed.',
  })),
  { name: 'an empty Model line', text: '- It is fixed.\nModel: ', words: '- It is fixed.' },
  { name: '"unknown"', text: '- It is fixed.\nModel: unknown', words: '- It is fixed.' },
  { name: 'a placeholder', text: '- It is fixed.\nModel: <model id>', words: '- It is fixed.' },
  { name: 'a name of several words', text: '- It is fixed.\nModel: Claude Opus 5.5', words: '- It is fixed.' },
])('words with $name name no model', ({ text, words }) => {
  expect(withStatedModel(text)).toEqual({ words, maybeModel: Option.none() });
});

test('Option helpers mirror openingOf, commandOf, and replyRefusal', () => {
  expect(openingOfOption('🤖: https://example.invalid/1 - Done.')).toEqual(Option.some('https://example.invalid/1'));
  expect(openingOfOption('🤖: - Done.')).toEqual(Option.none());
  expect(openingOfOption('https://example.invalid/1 - Done.')).toEqual(Option.none());
  expect(commandOfOption({ text: '@clanker APPROVED', tag: TAG })).toEqual(Option.some('APPROVED'));
  expect(commandOfOption({ text: 'clanker COMPLETE', tag: TAG })).toEqual(Option.some('COMPLETE'));
  expect(commandOfOption({ text: '🤖: @clanker APPROVED', tag: TAG })).toEqual(Option.none());
  expect(commandOfOption({ text: '@other APPROVED', tag: TAG })).toEqual(Option.none());
  expect(replyRefusalOption('- The check passed.')).toEqual(Option.none());
  expect(Option.isSome(replyRefusalOption(''))).toBe(true);
});
