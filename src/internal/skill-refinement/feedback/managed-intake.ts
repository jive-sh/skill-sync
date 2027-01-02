import { Predicate, String as EffectString } from 'effect';
import type { FeedbackToSend } from './outbox';
import type { OrganizationSiteSender } from '../managed-worker-credentials';

export const makeManagedIntake = (send: OrganizationSiteSender) => {
  return async (item: FeedbackToSend): Promise<{ readonly task: string }> => {
    const response = await send('/worker/feedback', {}, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(item),
    });
    if (!response.ok) throw new Error('Organization rejected feedback with HTTP ' + response.status);
    const receipt: unknown = await response.json();
    if (!Predicate.isObject(receipt) || !('task' in receipt)) {
      throw new Error('Feedback acknowledgement did not name a task');
    }
    const task = receipt['task'];
    if (!Predicate.isString(task) || EffectString.isEmpty(task)) {
      throw new Error('Feedback acknowledgement did not name a task');
    }
    return { task };
  };
};
