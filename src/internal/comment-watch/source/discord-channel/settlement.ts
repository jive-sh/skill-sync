import { isPlan } from '../../protocol';
import type { ThreadActivity } from '../interface';
import type { BaseMessage } from './api';
import { isWritten } from './messages';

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
  const events = new Set(activity.map((a) => a.event));
  const replies = new Set(activity.map((a) => a.reply));
  for (const message of messages) {
    if (message.channel_id !== thread) return false;
    if (message.type === 21 && message.message_reference?.message_id === thread) continue;
    if (!isWritten(message)) return false;
    if (message.author.id !== bot) {
      if (!events.has(message.id)) return false;
    } else if (isPlan(message.content) ? !plans.has(message.id) : !replies.has(message.id)) return false;
  }
  return true;
};
