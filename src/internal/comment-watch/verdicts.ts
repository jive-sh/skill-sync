/**
 * WHAT A CONVERSATION ASKS OF THE AGENT, decided one way for every place comments are left. A place only says what happened:
 * who wrote each post, whether it is for the agent, its words, and the reactions people left on it. This rule then decides,
 * the same everywhere:
 *
 *   a person's post for the agent whose words, the agent's tag aside, are 👍 or 👎 (any skin tone), or that start
 *   `clanker APPROVED`, is a verdict on the plan above it: the agent's last post before it, past any 👀, where that is a plan
 *   no earlier reply decided; no "yes" is a verdict;
 *   a person's 👍 on the newest plan approves it and 👎 rejects it, unless a reply decided that plan; a bot's reaction never
 *   counts, nor does any other emoji, the agent's own 👀 included;
 *   a post starting `clanker COMPLETE` is for the watch alone, never a comment (`settlement.ts` reads it);
 *   any other post for the agent is a comment, which answers the plan still pending above it, if there is one.
 *
 * All pure.
 */
import { Array as EffectArray, Option } from 'effect';
import { commandOfOption, isPlan, isReceipt } from './protocol';

export type Verdict = 'approved' | 'rejected';
/** The kind of event each verdict is. */
export const VERDICT_KIND = { approved: 'plan approved', rejected: 'plan rejected' } as const satisfies Record<Verdict, string>;

/**
 * Who wrote a post, as its place tells:
 * - `agent`: an agent of this watch, answering for the person;
 * - `order`: a person, in a post that tags the agent or mentions its bot: a comment, or a verdict where its words are one;
 * - `other`: anyone else, or anything else, a person's post that does neither included.
 */
export type Role = 'agent' | 'order' | 'other';

/** A reaction a person or a bot left on a post, by the emoji as the place gives it, skin tone and all. */
export interface Reaction {
  readonly emoji: string;
  readonly byBot: boolean;
}

/** A post as its place gives it, oldest first; `post` is the place's own, handed back in each reading. */
export interface Said<P> {
  readonly post: P;
  readonly role: Role;
  readonly text: string;
  /** None where the place shows no reactions (a Google Doc), or none were left. */
  readonly reactions: ReadonlyArray<Reaction>;
}

export type Reading<P> =
  /** A comment, with the agent's newest plan above it that nothing had decided yet: the plan it may ask to change. */
  | { readonly kind: 'comment'; readonly post: P; readonly pendingPlan: Option.Option<P> }
  /** A person's reply that decides the plan above it. */
  | { readonly kind: 'reply verdict'; readonly verdict: Verdict; readonly post: P; readonly plan: P }
  /** A person's reaction on the newest plan. */
  | { readonly kind: 'reaction verdict'; readonly verdict: Verdict; readonly plan: P };

/** Skin tones, and the variation selector some keyboards add: 👍🏽 is 👍. */
const MODIFIERS = /(?:[\u{1F3FB}-\u{1F3FF}]|\u{FE0F})/gu;
const EMOJI_VERDICTS: Readonly<Record<string, Verdict>> = { '👍': 'approved', '👎': 'rejected' };

/** The verdict an emoji gives, whatever its skin tone; none for any other. */
export const verdictOfEmojiOption = (emoji: string): Option.Option<Verdict> => {
  const normalized = emoji.replace(MODIFIERS, '').trim();
  return Object.hasOwn(EMOJI_VERDICTS, normalized) ? Option.fromUndefinedOr(EMOJI_VERDICTS[normalized]) : Option.none();
};

/** The verdict an emoji gives, whatever its skin tone; none for any other. */
export const verdictOfEmoji = (emoji: string): Verdict | null => Option.getOrNull(verdictOfEmojiOption(emoji));

/**
 * The verdict a post's words give: the APPROVED command at its start, or 👍 or 👎, alone or with the agent's tag before or
 * after; none for any other words, "yes" included. Whether the post is for the agent at all is its role's to say.
 */
export const verdictOfTextOption = (input: { readonly text: string; readonly tag: string }): Option.Option<Verdict> => {
  if (Option.contains(commandOfOption(input), 'APPROVED')) return Option.some('approved');
  const tag = new RegExp(`@${input.tag.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')}[\\s,:]*`, 'giu');
  return verdictOfEmojiOption(input.text.replace(tag, ' ').trim());
};

/**
 * The verdict a post's words give: the APPROVED command at its start, or 👍 or 👎, alone or with the agent's tag before or
 * after; none for any other words, "yes" included. Whether the post is for the agent at all is its role's to say.
 */
export const verdictOfText = (input: { readonly text: string; readonly tag: string }): Verdict | null =>
  Option.getOrNull(verdictOfTextOption(input));

/** What each post asks, in the conversation's order, then what the reactions on its newest plan ask. */
export const readConversation = <P>(input: { readonly posts: ReadonlyArray<Said<P>>; readonly tag: string }): ReadonlyArray<Reading<P>> => {
  const { posts } = input;
  const readings: Array<Reading<P>> = [];
  const decided = new Set<number>();
  const maybeNewest = newestPlanIndexOption(posts);
  const reactions = Option.match(Option.flatMap(maybeNewest, (idx) => EffectArray.get(posts, idx)), {
    onNone: () => new Set<Verdict>(),
    onSome: (planPost) => new Set(planPost.reactions.flatMap((r) => (r.byBot ? [] : Option.toArray(verdictOfEmojiOption(r.emoji))))),
  });
  /** The agent's newest plan before post `i`, unless a reply before `i` or a reaction already decided it. */
  const pendingBefore = (i: number): Option.Option<P> => {
    const planIdx = posts.slice(0, i).findLastIndex((p) => p.role === 'agent' && isPlan(p.text));
    if (planIdx === -1 || decided.has(planIdx) || (Option.contains(maybeNewest, planIdx) && reactions.size > 0)) return Option.none();
    return Option.map(EffectArray.get(posts, planIdx), (p) => p.post);
  };
  posts.forEach((said, i) => {
    if (said.role !== 'order') return;
    if (Option.contains(commandOfOption({ text: said.text, tag: input.tag }), 'COMPLETE')) return;
    const maybeVerdict = verdictOfTextOption({ text: said.text, tag: input.tag });
    if (Option.isSome(maybeVerdict)) {
      const aboveIdx = posts.slice(0, i).findLastIndex((p) => p.role === 'agent' && !isReceipt(p.text));
      const maybeAbove = aboveIdx === -1 ? Option.none<Said<P>>() : EffectArray.get(posts, aboveIdx);
      if (Option.isSome(maybeAbove) && isPlan(maybeAbove.value.text) && !decided.has(aboveIdx)) {
        decided.add(aboveIdx);
        readings.push({ kind: 'reply verdict', verdict: maybeVerdict.value, post: said.post, plan: maybeAbove.value.post });
        return;
      }
    }
    readings.push({ kind: 'comment', post: said.post, pendingPlan: pendingBefore(i) });
  });
  if (Option.isSome(maybeNewest) && !decided.has(maybeNewest.value)) {
    const maybeNewestPost = EffectArray.get(posts, maybeNewest.value);
    if (Option.isSome(maybeNewestPost)) {
      for (const verdict of (['approved', 'rejected'] as const).filter((v) => reactions.has(v))) {
        readings.push({ kind: 'reaction verdict', verdict, plan: maybeNewestPost.value.post });
      }
    }
  }
  return readings;
};

/** The approval that stands for each plan: a person's reply or their reaction, and none where they rejected it as well. */
export const approvals = <P>(readings: ReadonlyArray<Reading<P>>): ReadonlyArray<Exclude<Reading<P>, { readonly kind: 'comment' }>> => {
  const verdicts = readings.filter((r) => r.kind !== 'comment');
  return verdicts.filter((v) => v.verdict === 'approved' && !verdicts.some((other) => other.verdict === 'rejected' && other.plan === v.plan));
};

const newestPlanIndexOption = (posts: ReadonlyArray<Pick<Said<unknown>, 'role' | 'text'>>): Option.Option<number> => {
  const idx = posts.findLastIndex((p) => p.role === 'agent' && isPlan(p.text));
  return idx === -1 ? Option.none() : Option.some(idx);
};

/** The newest plan of a conversation: the one post whose reactions can decide anything, which a place reads them for. */
export const newestPlanOption = <P>(posts: ReadonlyArray<Omit<Said<P>, 'reactions'>>): Option.Option<P> =>
  Option.map(Option.flatMap(newestPlanIndexOption(posts), (idx) => EffectArray.get(posts, idx)), (p) => p.post);

/** The newest plan of a conversation: the one post whose reactions can decide anything, which a place reads them for. */
export const newestPlan = <P>(posts: ReadonlyArray<Omit<Said<P>, 'reactions'>>): P | undefined =>
  Option.getOrUndefined(newestPlanOption(posts));
