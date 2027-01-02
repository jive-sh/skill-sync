import { Array as EffectArray } from 'effect';
import { ordinaryRequest } from './notice';
import { isAcknowledgement, isReceipt } from './protocol';
import type { Said } from './verdicts';

/** Intake can be missing even behind a committed cursor. Only restore unanswered
 * ordinary requests. Commands and approvals have their own authorization rules. */
export const unansweredOrders = <P>(posts: readonly Said<P>[], tag: string): ReadonlySet<P> => {
  const orders = new Set<P>();
  for (const { role, text, post } of EffectArray.reverse(posts)) {
    if (role === 'agent' && !isReceipt(text) && !isAcknowledgement(text)) break;
    if (role === 'order' && ordinaryRequest({ text, tag })) orders.add(post);
  }
  return orders;
};
