/**
 * THE STYLE GUIDE A REPLY IS HELD TO, and how Jev judges a draft against it: the person reviews hundreds of replies at once.
 * The rule that can be counted, sentences per bullet, is code at `skill-sync reply` (`replyRefusal`), so a draft that breaks
 * it is refused at once; the rest is judgment, asked of Jev part by part by Post reply's Check style. The same guide and
 * questions are in jive-agentic-workflow-comment-answering.
 */
import type { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect } from 'effect';
import type { ChoiceAnswer, ChoiceQuestion, IJev, JevError } from '../jev/interface';
import { partsOf, PLAN, SENTENCES_PER_BULLET } from './protocol';

export const STYLE_GUIDE: ReadonlyArray<string> = [
  'As short as possible while complete: only what the person needs to understand or approve; never what stays unchanged, mechanics, or restated context.',
  'Plain English a reader understands cold: complete sentences, no jargon or internal ids without a link.',
  `Each bullet at most ${SENTENCES_PER_BULLET} sentences.`,
  'Links what it names (a heading, a doc tab, a file, a commit, a PR) instead of describing where it is.',
];

/** How many drafts of one reply Check style sends back to drafting; the next that fails is not posted. */
export const SENDS_BACK = 2;

/** One option Jev may choose: what it means, and, where choosing it fails the draft, what the drafter is told. */
interface StyleOption {
  readonly means: string;
  readonly fails: string | null;
}

interface StyleQuestion {
  readonly asks: string;
  readonly options: Readonly<Record<string, StyleOption>>;
}

/** What each part of a reply is asked: a bullet, or a paragraph outside any bullet. */
const PART_QUESTIONS: Readonly<Record<string, StyleQuestion>> = {
  need: {
    asks: "This is one part of a reply an agent posts to a person's comment; the person reviews hundreds of these at once. What does this part hold?",
    options: {
      needed: { means: 'Something the person needs to understand or approve: an answer, a change that will be made, or a decision left to them.', fails: null },
      unchanged: { means: 'What stays the same, is not affected or needs no change.', fails: 'says what stays unchanged: cut it' },
      mechanics: { means: 'How the work is carried out, or why it is done that way, beyond what the person needs to approve it.', fails: "explains mechanics they don't need to approve: keep only the change" },
      restated: { means: 'Something the person already said or knows, or that another part of the reply already says.', fails: 'restates what they said or what another part says: cut it' },
    },
  },
  plain: {
    asks: 'How does this part read to someone who has not seen the work?',
    options: {
      plain: { means: 'Plain English in complete sentences, understood without any other context.', fails: null },
      jargon: { means: "Uses a term, internal name or id the reader can't know, with no link and no explanation; a linked name is fine.", fails: 'uses jargon or internal ids without a link: say it plainly or link it' },
      fragments: { means: 'Notes or fragments rather than complete sentences.', fails: 'is notes, not sentences: write it as sentences' },
      tangled: { means: 'Long or tangled sentences that take more than one reading.', fails: 'is hard to follow: split or shorten its sentences' },
    },
  },
  links: {
    asks: 'Does this part link what it names?',
    options: {
      linked: { means: 'Every heading, doc tab, file, commit or pull request it names is a link, or it names none.', fails: null },
      described: { means: 'It names or describes where something is (a heading, a doc tab, a file, a commit, a pull request) without linking to it.', fails: 'names or describes where something is without linking it: link it instead' },
    },
  },
};

/** What the reply as a whole is asked. */
const REPLY_QUESTION: StyleQuestion = {
  asks: 'Does any part of this reply repeat another, or could a part be dropped without the person losing anything they need?',
  options: {
    short: { means: 'No: each part says something the others do not, and the person needs each one.', fails: null },
    longer: { means: 'Yes: two parts say the same thing, or a part adds nothing the person needs.', fails: 'The reply as a whole could say the same in fewer words: merge or cut parts' },
  },
};

const asJev = (question: StyleQuestion, instructions: string): ChoiceQuestion =>
  ({ type: 'choice', instructions, criteria: Object.fromEntries(Object.entries(question.options).map(([label, option]) => [label, option.means])) });

/** A part Jev judges, with how a reason names it: "Bullet 4", "Paragraph 1", and its opening words. */
interface JudgedPart {
  readonly text: string;
  readonly label: string;
}

const OPENING_CHARACTERS = 60;

/** The parts of a reply Jev judges: every bullet and paragraph, the plan's heading left out. Pure. */
export const judgedParts = (words: string): ReadonlyArray<JudgedPart> => {
  const counts = { bullet: 0, paragraph: 0 };
  return partsOf(words).flatMap((part) => {
    const text = part.bullet ? part.text.trim() : part.text.replace(PLAN, '').replace(/^[\s:.-]+/, '').trim();
    if (text === '') return [];
    const kind = part.bullet ? 'bullet' : 'paragraph';
    counts[kind] += 1;
    const opening = text.length > OPENING_CHARACTERS ? `${text.slice(0, OPENING_CHARACTERS)}…` : text;
    return [{ text, label: `${part.bullet ? 'Bullet' : 'Paragraph'} ${counts[kind]} ("${opening}")` }];
  });
};

const questionKey = (input: { readonly question: string; readonly part: number }) => `${input.question}_${input.part + 1}`;

/** Every question Jev is asked about a reply, in one request, keyed so each answer finds its part. Pure. */
export const styleQuestions = (words: string): Readonly<Record<string, ChoiceQuestion>> => ({
  ...Object.fromEntries(judgedParts(words).flatMap((part, i) => Object.entries(PART_QUESTIONS).map(([question, asked]) =>
    [questionKey({ question, part: i }), asJev(asked, `${asked.asks} The part: "${part.text}"`)]))),
  short: asJev(REPLY_QUESTION, REPLY_QUESTION.asks),
});

/** Why a reply fails the style guide, from Jev's answers: one reason for each question whose chosen option fails it; none where it passes. Pure. */
export const styleFailures = (input: { readonly words: string; readonly answers: Readonly<Record<string, ChoiceAnswer>> }): ReadonlyArray<string> => {
  const failure = (question: StyleQuestion, key: string): string | null => {
    const answer = input.answers[key];
    return answer === undefined ? `Jev gave no answer to ${key}` : question.options[answer.choice]?.fails ?? null;
  };
  const ofParts = judgedParts(input.words).flatMap((part, i) => Object.entries(PART_QUESTIONS).flatMap(([question, asked]) => {
    const fails = failure(asked, questionKey({ question, part: i }));
    return fails === null ? [] : [`${part.label}: ${fails}`];
  }));
  const ofReply = failure(REPLY_QUESTION, 'short');
  return [...ofParts, ...(ofReply === null ? [] : [ofReply])];
};

/** What Jev made of a reply: why it fails the guide (none where it passes), and what answered. */
export interface StyleJudgement {
  readonly failures: ReadonlyArray<string>;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Asks Jev whether a reply, its agent's words without 🤖: or its opening link, meets the style guide. */
export const judgeStyle = (input: { readonly jev: IJev; readonly words: string }): Effect.Effect<StyleJudgement, JevError | OutsideServiceUnavailable> => Effect.gen(function* () {
  const asked = yield* Effect.gen(() => input.jev.ask({ state: { reply: input.words }, questions: styleQuestions(input.words) }));
  return { failures: styleFailures({ words: input.words, answers: asked.answers }), model: asked.model, inputTokens: asked.inputTokens, outputTokens: asked.outputTokens };
});
