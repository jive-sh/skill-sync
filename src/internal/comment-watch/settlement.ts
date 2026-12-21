/**
 * WHEN A DISCUSSION IS SETTLED, decided one way for every place comments are left. A place reports only facts: the
 * discussion's posts, who wrote each and its words, and, where it can read them, who left a ✅ (🎉 on GitHub) on the post that
 * started the discussion and on the agent's latest **Done**. This rule then decides, the same everywhere and from those facts
 * alone, never from when the watch first saw them or how often it read them:
 *
 *   a person's post starting `clanker COMPLETE` settles the discussion, wherever it is in it;
 *   a person's ✅ on the post that started the discussion settles it;
 *   a person's ✅ on the agent's latest Done settles it.
 *
 * Whoever gives a signal, it counts, and nothing holds it back: the discussion needs no Done, and neither a pending plan nor an
 * unanswered comment keeps it open. Each signal is named by the post it is on and who gave it, so the same facts give the same
 * signals on every read. All pure.
 */
import { Option } from 'effect';
import { keyOf } from './key';
import { commandOf, isDone } from './protocol';
import type { SettleSignal, Target } from './source/interface';
import type { Said } from './verdicts';

/** What a place reads of one discussion. */
export interface SettleFacts<P> {
  /** The discussion's posts, oldest first. */
  readonly posts: ReadonlyArray<Said<P>>;
  readonly tag: string;
  /** The post that started the discussion. */
  readonly original: P;
  /**
   * Who left the settling reaction on the original post and on the latest Done (`latestDone`), by the place's own id for
   * each person. None where the place counts no reactions: Google Docs shows programs none, and Confluence says only whether
   * this account left one.
   */
  readonly checks: Option.Option<{ readonly emoji: string; readonly original: ReadonlyArray<string>; readonly done: ReadonlyArray<string> }>;
}

/** One signal that settles a discussion: the post it is on, and for a reaction, who left it. */
export interface SettleGiven<P> {
  readonly post: P;
  readonly person: Option.Option<string>;
  /** What the signal was, for the step's record: `✅ on the Done`, `clanker COMPLETE`. */
  readonly said: string;
}

/** The agent's latest Done in a discussion, whose ✅ settles it; none before the agent has posted one. */
export const latestDone = <P>(posts: ReadonlyArray<Said<P>>): Option.Option<P> =>
  Option.fromNullishOr(posts.findLast((p) => p.role === 'agent' && isDone(p.text))?.post);

/** Every signal that settles the discussion now, oldest post first; none where nothing does. */
export const readSettlement = <P>(facts: SettleFacts<P>): ReadonlyArray<SettleGiven<P>> => {
  const { posts, tag, original, checks } = facts;
  const commands = posts.filter((p) => p.role === 'order' && commandOf({ text: p.text, tag }) === 'COMPLETE')
    .map((p): SettleGiven<P> => ({ post: p.post, person: Option.none(), said: `${tag} COMPLETE` }));
  if (Option.isNone(checks)) return commands;
  const { emoji } = checks.value;
  const on = (post: P, people: ReadonlyArray<string>, where: string) =>
    [...new Set(people)].map((person): SettleGiven<P> => ({ post, person: Option.some(person), said: `${emoji} on ${where}` }));
  const maybeDone = Option.filter(latestDone(posts), (done) => done !== original);
  return [
    ...on(original, checks.value.original, 'the first post'),
    ...(Option.isSome(maybeDone) ? on(maybeDone.value, checks.value.done, 'the Done') : []),
    ...commands,
  ];
};

/**
 * The settle signals a discussion gives now, as the workflow takes them: each named by the place, the discussion, the post it
 * is on and who gave it, so a signal read again is the same signal.
 */
export const settleSignals = <P>(input: {
  readonly facts: SettleFacts<P>;
  /** The source's id (`ICommentSource.id`). */
  readonly source: string;
  readonly discussion: string;
  readonly conversation: string;
  readonly ref: string;
  readonly target: Target;
  readonly url: string;
  /** The place's own id for a post of the discussion, the same on every read. */
  readonly idOf: (post: P) => string;
}): ReadonlyArray<SettleSignal> => readSettlement(input.facts).map((given) => ({
  key: keyOf({ of: input.source, id: `settle/${input.discussion}/${input.idOf(given.post)}${Option.match(given.person, { onNone: () => '', onSome: (person) => `/${person}` })}` }),
  discussion: input.discussion, conversation: input.conversation, ref: input.ref, target: input.target, url: input.url, said: given.said,
}));
