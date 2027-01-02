/**
 * WHAT AN APPROVED PLAN'S UPDATES ARE: posts in its conversation, between the acknowledgement of its Claim and its Done, each
 * written by its owning parent from the worker's real state as a worker report (`worker.ts`), and checked and timed as any
 * reply is:
 *
 *   check-in  once an hour while a worker turn runs, counted from the turn's start or the last check-in. It opens the same
 *             way every time, "<N> hour check-in:", N the whole hours since the turn started, then "- Done:" what was
 *             finished and "- Remaining:" what remains, in at most three sentences. Where no report comes within two
 *             minutes of the ask, it reads "<N> hour check-in: (@<tag> didn't give an update)" instead, in Alex's words.
 *             Comment watch › Ask for progress (`workflow/progress.ts`) asks for each one.
 *   Blocked   when the work needs the person's decision, which ends the worker's turn. Under "**Blocked**": "- Done:" what
 *             has shipped so far, "- Remaining:" what is left and why it can't go on without them, and the question, with
 *             each option a bullet of its own under it and the recommended one marked "(recommended)". The watch adds the
 *             last bullet, which says that an answer reaches the agent only as a reply that tags it. It is no Done: the plan
 *             stays open, and that answer, a comment like any other, starts the worker's next turn.
 *
 * Code holds each to its shape, and says why where words miss it. All pure.
 */
import { Array as EffectArray, Option } from 'effect';
import { AGENT_PREFIX, afterOpening, asAgents, DONE, isDone, isPlan, PLAN, replyRefusalOption, sentencesIn, withoutAgentPrefix } from './protocol';

/** How long after a worker turn starts, or after the plan's last check-in, the next one is asked for. */
export const PROGRESS_EVERY_SECONDS = 3600;
/** How long the owning parent has to report once it is asked: Alex, "if the agent isn't responding some time limit like 2 minutes". */
export const PROGRESS_REPORT_WITHIN_SECONDS = 2 * 60;
/** The most sentences a check-in's bullets hold in all: Alex asked for "brief no longer than 3 sentences". */
export const MAX_PROGRESS_SENTENCES = 3;

/** What the first bullet of a check-in or a Blocked post opens with: what was finished, or has shipped so far. */
const DONE_LABEL = 'Done:';
/** What the second opens with: what remains, and in a Blocked post why it can't go on without the person. */
const REMAINING_LABEL = 'Remaining:';
/** What a Blocked post opens with, on a line of its own. */
const BLOCKED_LABEL = '**Blocked**';
/** What the recommended option of a Blocked post's question ends with, before any full stop. */
const RECOMMENDED = /\s*\(recommended\)(\.?)$/i;
/** The words of a Blocked post's last bullet, the watch's own, either side of the agent's tag. */
const ANSWER_BEFORE_TAG = 'Answer by replying with @';
const ANSWER_AFTER_TAG = ": a reply without the tag doesn't reach the agent.";

/** Whether an agent's post is a check-in, reported by its parent or not: work is underway, and nothing is answered. */
export const isCheckIn = (text: string): boolean => /^\d+ hour check-in:/.test(afterOpening(text));

/** The whole hours a check-in asked for at `askedAt` counts since its worker turn started; at least one. */
export const checkInHours = (input: { readonly turnStartedAt: number; readonly askedAt: number }): number =>
  Math.max(1, Math.floor((input.askedAt - input.turnStartedAt) / 3600));

/** What every check-in opens with: Alex, "the prefix should always be the same". */
const checkInPrefix = (hours: number): string => `${hours} hour check-in:`;

/** A check-in its owning parent reported, as posted: its prefix on a line of its own, then the parent's bullets. */
export const checkIn = (input: { readonly hours: number; readonly words: string; readonly tag: string }): string =>
  asAgents({ text: `${checkInPrefix(input.hours)}\n${withoutAgentPrefix(input.words)}`, opening: Option.getOrNull(Option.none<string>()), tag: input.tag });

/**
 * A check-in no report came for in time, as posted, in Alex's words. It names the agent by its tag, which `asAgents` would
 * take out: check-ins go only to bot threads on Discord and Slack, where it pings no one, and a post starting 🤖: is never an order.
 */
export const checkInWithoutUpdate = (input: { readonly hours: number; readonly tag: string }): string =>
  `${AGENT_PREFIX} ${checkInPrefix(input.hours)} (@${input.tag} didn't give an update)`;

/** The last bullet of a Blocked post, without its "- ": how the person's answer reaches the agent, by its tag, as `checkInWithoutUpdate`'s does. */
const answerWords = (tag: string): string => `${ANSWER_BEFORE_TAG}${tag}${ANSWER_AFTER_TAG}`;

/** A Blocked report, as posted: its label on a line of its own, the parent's bullets, then the watch's bullet on how to answer. */
export const blocked = (input: { readonly words: string; readonly tag: string }): string =>
  `${asAgents({ text: `${BLOCKED_LABEL}\n${withoutAgentPrefix(input.words)}`, opening: Option.getOrNull(Option.none<string>()), tag: input.tag })}\n- ${answerWords(input.tag)}`;

/** Whether a post's first line, after 🤖:, is the heading of an update: a check-in's prefix, or the Blocked label. */
export const isUpdateHeading = (line: string): boolean => /^\d+ hour check-in:$/.test(line.trim()) || line.trim() === BLOCKED_LABEL;

/**
 * An update's part as Check style judges it, without the words code requires or adds (none where that is all it is): the
 * "Done:" or "Remaining:" its bullet opens with, the "(recommended)" its option ends with, and the watch's last bullet of a
 * Blocked post. Pure.
 */
export const judgedUpdateWords = (text: string): string => {
  const trimmed = text.trim();
  const maybeTag = trimmed.startsWith(ANSWER_BEFORE_TAG) && trimmed.endsWith(ANSWER_AFTER_TAG)
    ? Option.some(trimmed.slice(ANSWER_BEFORE_TAG.length, trimmed.length - ANSWER_AFTER_TAG.length))
    : Option.none<string>();
  if (Option.exists(maybeTag, (tag) => /^\S+$/.test(tag))) return '';
  return trimmed.replace(new RegExp(`^(?:${DONE_LABEL}|${REMAINING_LABEL})\\s*`), '').replace(RECOMMENDED, '$1').trim();
};

/** A bullet, with the bullets nested one level under it. */
interface Bullet {
  readonly text: string;
  readonly nested: ReadonlyArray<string>;
}

const BULLET_LINE = /^(\s*)(?:[-*+]|\d+[.)])(?:\s+(.*))?$/;

/** The bullets of words, each with the ones nested under it, or why the words are not bullets nested one level at most. */
const outline = (words: string): ReadonlyArray<Bullet> | { readonly refused: string } => {
  const top: Array<{ text: string; nested: string[]; nestedAt: Option.Option<number> }> = [];
  for (const line of withoutAgentPrefix(words).split(/\r\n?|\n/)) {
    if (line.trim() === '') continue;
    const maybeBullet = Option.fromNullOr(BULLET_LINE.exec(line));
    const maybeLast = EffectArray.last(top);
    if (Option.isNone(maybeBullet)) {
      // An indented line goes on with the bullet above it.
      if (Option.isNone(maybeLast) || !/^\s/.test(line)) return { refused: 'write every part as a bullet starting with "- "' };
      const last = maybeLast.value;
      const lastNestedIndex = last.nested.length - 1;
      const maybeLastNested = lastNestedIndex >= 0 ? EffectArray.get(last.nested, lastNestedIndex) : Option.none<string>();
      if (Option.isSome(maybeLastNested)) last.nested[lastNestedIndex] = `${maybeLastNested.value} ${line.trim()}`;
      else last.text += ` ${line.trim()}`;
      continue;
    }
    const indent = Option.getOrElse(Option.fromUndefinedOr(maybeBullet.value[1]), () => '').length;
    const text = Option.getOrElse(Option.fromUndefinedOr(maybeBullet.value[2]), () => '').trim();
    if (indent === 0) { top.push({ text, nested: [], nestedAt: Option.none() }); continue; }
    if (Option.isNone(maybeLast)) return { refused: 'start with a bullet that is not indented' };
    const last = maybeLast.value;
    if (Option.exists(last.nestedAt, (at) => indent > at)) return { refused: 'nest bullets one level deep at most: an option or a detail is one bullet' };
    if (Option.isNone(last.nestedAt)) last.nestedAt = Option.some(indent);
    last.nested.push(text);
  }
  return top.map(({ text, nested }) => ({ text, nested }));
};

/** Whether a bullet opens with `label` and says something after it, or in the bullets under it. */
const says = (maybeBullet: Option.Option<Bullet>, label: string): boolean =>
  Option.exists(maybeBullet, (bullet) => bullet.text.startsWith(label) && (bullet.text.slice(label.length).trim() !== '' || bullet.nested.some((n) => n !== '')));

/** Why words could never be an update in a conversation: not bullets, a plan, or the Done. None where they are none of these. */
const shapeRefusalOption = (words: string): Option.Option<string> => {
  const posted = `${AGENT_PREFIX} ${withoutAgentPrefix(words)}`;
  if (isPlan(posted)) return Option.some(`an update is no plan: leave out the ${PLAN} line`);
  if (isDone(posted)) return Option.some(`an update never starts "${DONE.trim()}", which marks the Done`);
  return replyRefusalOption(words);
};

/**
 * Why words are not a check-in's bullets; none where they are. They follow the protocol every agent reply follows
 * (`replyRefusal`): two bullets in order, "Done:" what was finished and "Remaining:" what remains, details nested one level
 * under them, in at most `MAX_PROGRESS_SENTENCES` sentences in all, the labels apart.
 */
export const progressRefusalOption = (words: string): Option.Option<string> => {
  const maybeWhy = shapeRefusalOption(words);
  if (Option.isSome(maybeWhy)) return maybeWhy;
  const bullets = outline(words);
  if ('refused' in bullets) return Option.some(bullets.refused);
  if (bullets.length !== 2 || !says(EffectArray.get(bullets, 0), DONE_LABEL) || !says(EffectArray.get(bullets, 1), REMAINING_LABEL)) {
    return Option.some(`a check-in is two bullets in order, each saying something: "${DONE_LABEL}" what was finished, and "${REMAINING_LABEL}" what remains`);
  }
  const sentences = bullets.flatMap((b) => [b.text, ...b.nested]).map(judgedUpdateWords).filter((text) => text !== '')
    .reduce((n, text) => n + sentencesIn(text), 0);
  return sentences > MAX_PROGRESS_SENTENCES
    ? Option.some(`a check-in holds at most ${MAX_PROGRESS_SENTENCES} sentences in all its bullets, and fewer where they say it. This one holds ${sentences}`)
    : Option.none();
};

export const progressRefusal = (words: string): string | null => Option.getOrNull(progressRefusalOption(words));

/**
 * Why words are not a Blocked report; none where they are. They follow the protocol every agent reply follows
 * (`replyRefusal`): three bullets in order, "Done:" what has shipped so far, "Remaining:" what is left and why it can't go on
 * without the person, and the question, with each option a bullet of its own under it, two at least, one of them marked
 * "(recommended)" at its end.
 */
export const blockedRefusalOption = (words: string): Option.Option<string> => {
  const maybeWhy = shapeRefusalOption(words);
  if (Option.isSome(maybeWhy)) return maybeWhy;
  const bullets = outline(words);
  if ('refused' in bullets) return Option.some(bullets.refused);
  const maybeDone = EffectArray.get(bullets, 0);
  const maybeRemaining = EffectArray.get(bullets, 1);
  const maybeQuestion = EffectArray.get(bullets, 2);
  if (bullets.length !== 3 || !says(maybeDone, DONE_LABEL) || !says(maybeRemaining, REMAINING_LABEL) || Option.isNone(maybeQuestion)) {
    return Option.some(`a Blocked report is three bullets in order: "${DONE_LABEL}" what has shipped so far, "${REMAINING_LABEL}" what is left and why it can't go on without the person, and the question, with each option a bullet of its own under it`);
  }
  const question = maybeQuestion.value;
  if (!question.text.includes('?')) return Option.some('the third bullet of a Blocked report is the question for the person, with its question mark');
  if (question.nested.length < 2) return Option.some('put each option of the question on a bullet of its own under it, two at least');
  const recommended = question.nested.filter((option) => RECOMMENDED.test(option)).length;
  return recommended === 1 ? Option.none() : Option.some('mark the one option you recommend, and only that one, by ending it with "(recommended)"');
};

export const blockedRefusal = (words: string): string | null => Option.getOrNull(blockedRefusalOption(words));
