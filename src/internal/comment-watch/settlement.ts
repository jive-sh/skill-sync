/**
 * WHEN A DISCUSSION CAN BE SETTLED, decided one way for every place comments are left. A place only says what happened: who
 * wrote each post and its words. Which ✅ (🎉 on GitHub) is fresh, and where the discussion started, are each place's to
 * read, since what a place tells of reactions differs. This rule then decides, the same everywhere:
 *
 *   a discussion can be settled once the agent has posted its **Done** (`isDone`); its latest Done is the one that counts;
 *   a person's post starting `clanker COMPLETE` after that Done settles it, whoever they are;
 *   it stays open while a plan posted after the Done is not rejected, or while a comment after the Done has no agent post
 *   after it: the agent's work on it is not finished, or new feedback waits for an answer.
 *
 * All pure.
 */
import { commandOf, isDone, isPlan, isReceipt } from './protocol';
import { readConversation, type Said } from './verdicts';

export interface SettleReading<P> {
  /** The agent's latest **Done**. */
  readonly done: P;
  /** Each post starting `clanker COMPLETE` after the Done, oldest first. */
  readonly commands: ReadonlyArray<P>;
  /** Why the discussion stays open now; none where a person's signal settles it. */
  readonly open: string | null;
}

/** What a discussion's posts say of settling it; none before the agent's first **Done**. */
export const readSettlement = <P>(input: { readonly posts: ReadonlyArray<Said<P>>; readonly tag: string }): SettleReading<P> | null => {
  const { posts, tag } = input;
  const at = posts.findLastIndex((p) => p.role === 'agent' && isDone(p.text));
  if (at === -1) return null;
  const readings = readConversation({ posts, tag });
  const indexOf = new Map(posts.map((p, i) => [p.post, i] as const));
  const rejected = new Set(readings.flatMap((r) => (r.kind !== 'comment' && r.verdict === 'rejected' ? [r.plan] : [])));
  const planWaits = posts.some((p, i) => i > at && p.role === 'agent' && isPlan(p.text) && !rejected.has(p.post));
  const answered = (i: number) => posts.slice(i + 1).some((p) => p.role === 'agent' && !isReceipt(p.text));
  const feedbackWaits = readings.some((r) => r.kind === 'comment' && indexOf.get(r.post)! > at && !answered(indexOf.get(r.post)!));
  return {
    done: posts[at]!.post,
    commands: posts.slice(at + 1).filter((p) => p.role === 'order' && commandOf({ text: p.text, tag }) === 'COMPLETE').map((p) => p.post),
    open: planWaits ? 'a plan posted after the Done is not finished' : feedbackWaits ? 'feedback after the Done has no answer yet' : null,
  };
};
