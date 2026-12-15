import { isPlan } from '../../protocol';
import type { ThreadActivity } from '../interface';
import { compareSnowflakes, type BaseMessage } from './api';
import { isWritten, postsOf, wordsOf } from './messages';
import { proposalBody, proposalPrefix } from './approval';

export const checked = (message: BaseMessage): boolean =>
  message.reactions?.some((r) => r.me && r.emoji.id == null && r.emoji.name === '✅') === true;

/** Discord cannot add a missing checkmark after archival. Account for every plan, including older ones
 * that no longer appear in the watch's current proposal cursor, and every message not yet seen by Find. */
export const threadComplete = (input: {
  readonly messages: ReadonlyArray<BaseMessage>;
  readonly activity: ReadonlyArray<ThreadActivity>;
  readonly thread: string;
  readonly plan: string;
  readonly bot: string;
}): boolean => {
  const { messages, activity, thread, plan, bot } = input;
  const approvals = activity.filter((a) => a.kind === 'plan approved');
  if (approvals.some((a) => !a.completion || a.marked === null) || activity.some((a) => !a.reply)) return false;
  const last = messages.at(-1);
  if (!last || last.author.id !== bot || !approvals.some((a) => a.completion === last.id && a.message === last.message_reference?.message_id)) return false;

  const byId = new Map(messages.map((m) => [m.id, m]));
  const plans = new Set(approvals.map((a) => a.message));
  if (!plans.has(plan)) return false;
  for (const id of plans) {
    const original = byId.get(id);
    if (!original || original.author.id !== bot || !isPlan(original.content) || !checked(original)) return false;
  }
  const events = new Map(activity.map((a) => [a.event, a]));
  const replies = new Map(activity.map((a) => [a.reply, a]));
  const starts = approvals.filter((a) => a.purpose === 'acknowledgement');
  const firstPlan = [...plans].sort(compareSnowflakes)[0]!;
  if (approvals.some((a) => byId.get(a.completion!)?.message_reference?.message_id !== a.message)) return false;
  for (const message of messages) {
    if (message.channel_id !== thread) return false;
    if (message.type === 21 && message.message_reference?.message_id === thread) continue;
    if (!isWritten(message)) return false;
  }
  const posts = postsOf({ messages, bot });
  const related = new Set(plans);
  for (const post of posts) {
    if (!post.byBot || plans.has(post.first.id)) continue;
    const words = wordsOf(post);
    const body = proposalBody(words);
    if (starts.some((a) => compareSnowflakes(post.first.id, a.reply!) < 0 && body.startsWith(proposalPrefix(a.url)))) {
      related.add(post.first.id);
    } else if (isPlan(words)) return false;
  }
  for (const post of posts) {
    const id = post.first.id;
    if (post.byBot && plans.has(id)) continue;
    const known = post.byBot ? replies.get(id) : events.get(id);
    // Unrelated work can arrive and get a conversational reply even before the first worker claims its plan.
    if (!known || (compareSnowflakes(id, firstPlan) > 0 && known.kind !== 'plan approved' && !related.has(known.reply!))) return false;
  }
  return true;
};
