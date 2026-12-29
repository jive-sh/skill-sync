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
    if (typeof receipt !== 'object' || receipt === null || !('task' in receipt) || typeof receipt.task !== 'string' || receipt.task.length === 0) {
      throw new Error('Feedback acknowledgement did not name a task');
    }
    return { task: receipt.task };
  };
};
