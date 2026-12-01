import { expect, test } from 'bun:test';
import { runManagedWorker } from './managed-worker-loop';

test('an unavailable token pauses the worker and recovery drains feedback and runs steps', async () => {
  const stop = new AbortController();
  const calls: string[] = [];
  let turns = 0;
  await runManagedWorker({
    signal: stop.signal,
    wait: async () => { calls.push('wait'); },
    connect: async () => {
      turns += 1;
      if (turns === 1) throw new Error('token unavailable');
      return {
        sendFeedback: async () => ({ task: 'remote' }),
        workOnce: async () => { calls.push('work'); stop.abort(); return true; },
      };
    },
    deliverNext: async (send) => { calls.push((await send({ item: 'queued', text: 'feedback' })).task); return true; },
    onUnavailable: () => { calls.push('unavailable'); },
  });
  expect(calls).toEqual(['unavailable', 'wait', 'remote', 'work']);
});

test('feedback failure keeps the outbox retryable and does not block existing managed tasks', async () => {
  const stop = new AbortController();
  const calls: string[] = [];
  await runManagedWorker({
    signal: stop.signal,
    wait: async () => { throw new Error('should already be stopped'); },
    connect: async () => ({
      sendFeedback: async () => { throw new Error('intake unavailable'); },
      workOnce: async () => { calls.push('work'); stop.abort(); return false; },
    }),
    deliverNext: async (send) => { await send({ item: 'queued', text: 'feedback' }); return true; },
    onUnavailable: (operation) => { calls.push(operation); },
  });
  expect(calls).toEqual(['feedback', 'work']);
});
