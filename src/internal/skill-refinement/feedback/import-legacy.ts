import type { FeedbackToSend } from './outbox';

/** Copies a drained legacy queue into the managed outbox. The caller holds the legacy runner paused during the copy. */
export const importLegacyFeedback = async (input: {
  readonly managedCompletedRealWork: boolean;
  readonly withDrainedLegacyQueue: <T>(read: (queue: AsyncIterable<FeedbackToSend>) => Promise<T>) => Promise<T>;
  readonly commit: (items: ReadonlyArray<FeedbackToSend>) => Promise<void>;
}): Promise<number> => {
  if (!input.managedCompletedRealWork) return 0;
  return input.withDrainedLegacyQueue(async (queue) => {
    const items: FeedbackToSend[] = [];
    for await (const item of queue) items.push(item);
    await input.commit(items);
    return items.length;
  });
};
