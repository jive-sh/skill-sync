import type { FeedbackToSend } from './feedback/outbox';

type SendFeedback = (item: FeedbackToSend) => Promise<{ readonly task: string }>;

interface ManagedConnection {
  readonly sendFeedback: SendFeedback;
  /** True when the platform took a step, even if the step failed and was reported. */
  workOnce(): Promise<boolean>;
}

export const runManagedWorker = async (input: {
  readonly signal: AbortSignal;
  readonly wait: (signal: AbortSignal) => Promise<void>;
  readonly connect: () => Promise<ManagedConnection>;
  readonly deliverNext: (send: SendFeedback) => Promise<boolean>;
  readonly onUnavailable: (operation: 'connection' | 'feedback' | 'work') => void;
}): Promise<void> => {
  while (!input.signal.aborted) {
    let connection: ManagedConnection;
    try {
      connection = await input.connect();
    } catch {
      input.onUnavailable('connection');
      if (!input.signal.aborted) await input.wait(input.signal);
      continue;
    }
    if (input.signal.aborted) return;

    // Give queued managed work a turn even when an intake item is still waiting for its receipt.
    let sent = false;
    try {
      sent = await input.deliverNext(connection.sendFeedback);
    } catch {
      input.onUnavailable('feedback');
    }
    if (input.signal.aborted) return;

    let worked = false;
    try {
      worked = await connection.workOnce();
    } catch {
      input.onUnavailable('work');
    }
    if (!input.signal.aborted && !sent && !worked) await input.wait(input.signal);
  }
};
