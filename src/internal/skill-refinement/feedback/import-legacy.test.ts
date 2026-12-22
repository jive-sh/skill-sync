import { expect, test } from 'bun:test';
import { importLegacyFeedback } from './import-legacy';
import type { FeedbackToSend } from './outbox';

test('legacy feedback is copied intact only after managed work is proven and the old queue drains', async () => {
  const first = { item: 'first', text: 'feedback', earlierTries: 'existing attempts and notes' };
  const source = [first];
  const copied: FeedbackToSend[] = [];
  let opened = false;
  const importQueue = (managedCompletedRealWork: boolean) => importLegacyFeedback({
    managedCompletedRealWork,
    withDrainedLegacyQueue: async (read) => {
      opened = true;
      return read((async function* () { yield* source; })());
    },
    commit: async (items) => { copied.push(...items); },
  });
  expect(await importQueue(false)).toBe(0);
  expect(opened).toBe(false);
  expect(await importQueue(true)).toBe(1);
  expect(copied).toEqual([first]);
  expect(source).toEqual([first]);
});
