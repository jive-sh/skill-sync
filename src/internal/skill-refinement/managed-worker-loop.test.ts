import { expect, test } from 'bun:test';
import { Data, Option } from 'effect';
import { describeManagedFailure, runManagedWorker } from './managed-worker-loop';

const unlogged = { onFailing: () => {}, onRecovered: () => {} };

test('an unavailable token pauses the worker and recovery drains feedback and runs steps', async () => {
  const stop = new AbortController();
  const calls: string[] = [];
  let turns = 0;
  await runManagedWorker({
    ...unlogged,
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

test('a connect failure is reported with its cause once per change: first failure, another reason, recovery', async () => {
  const stop = new AbortController();
  const outcomes = ['old daemon', 'old daemon', 'daemon not running', 'connected', 'daemon not running', 'daemon not running'];
  const reported: string[] = [];
  let waits = 0;
  await runManagedWorker({
    signal: stop.signal,
    wait: async () => { waits += 1; },
    connect: async () => {
      const outcome = outcomes.shift();
      if (outcomes.length === 0) stop.abort();
      if (outcome !== 'connected') throw new Error(String(outcome));
      return { sendFeedback: async () => ({ task: 'remote' }), workOnce: async () => false };
    },
    deliverNext: async () => false,
    onUnavailable: () => {},
    onFailing: ({ operation, cause }) => { reported.push(`${operation} failing: ${cause}`); },
    onRecovered: ({ operation, lastFailure }) => { reported.push(`${operation} recovered after: ${lastFailure}`); },
  });
  expect(reported).toEqual([
    'connection failing: old daemon',
    'connection failing: daemon not running',
    'connection recovered after: daemon not running',
    'connection failing: daemon not running',
  ]);
  // Every failed connect still waits and retries as before; only the reporting is once per change.
  expect(waits).toBe(5);
});

test('feedback and work failures are each reported with their cause once per change, and their recoveries', async () => {
  const stop = new AbortController();
  const feedback = ['intake HTTP 500', 'intake HTTP 500', 'no task named', 'ok', 'ok', 'intake HTTP 500'];
  const work = ['ok', 'take timed out', 'take timed out', 'ok', 'budgets failed', 'ok'];
  const reported: string[] = [];
  const unavailable: string[] = [];
  const outcome = (list: string[]) => {
    const next = list.shift();
    if (next !== 'ok') throw new Error(String(next));
  };
  await runManagedWorker({
    signal: stop.signal,
    wait: async () => {},
    connect: async () => ({
      sendFeedback: async () => ({ task: 'remote' }),
      workOnce: async () => {
        if (work.length === 1) stop.abort();
        outcome(work);
        return false;
      },
    }),
    deliverNext: async () => { outcome(feedback); return true; },
    onUnavailable: (operation) => { unavailable.push(operation); },
    onFailing: ({ operation, cause }) => { reported.push(`${operation} failing: ${cause}`); },
    onRecovered: ({ operation, lastFailure }) => { reported.push(`${operation} recovered after: ${lastFailure}`); },
  });
  expect(reported).toEqual([
    'feedback failing: intake HTTP 500',
    'work failing: take timed out',
    'feedback failing: no task named',
    'feedback recovered after: no task named',
    'work recovered after: take timed out',
    'work failing: budgets failed',
    'feedback failing: intake HTTP 500',
    'work recovered after: budgets failed',
  ]);
  // The existing per-failure signal still fires on every failure.
  expect(unavailable).toEqual(['feedback', 'feedback', 'work', 'feedback', 'work', 'work', 'feedback']);
});

test('a failure Convex names by a new request ID each turn is reported once, with the ID it first had', async () => {
  const stop = new AbortController();
  const ids = ['4ba15094a068a124', '567d30e18f21316e', '9f789e0c0f59a1ff'];
  const reported: string[] = [];
  await runManagedWorker({
    signal: stop.signal,
    wait: async () => {},
    connect: async () => ({
      sendFeedback: async () => ({ task: 'remote' }),
      workOnce: async () => {
        const id = ids.shift();
        if (ids.length === 0) stop.abort();
        throw new Error(`call=take; cause: [Request ID: ${id}] Server Error (WorkerRefused: not this worker's workflow)`);
      },
    }),
    deliverNext: async () => false,
    onUnavailable: () => {},
    onFailing: ({ operation, cause }) => { reported.push(`${operation} failing: ${cause}`); },
    onRecovered: () => {},
  });
  expect(reported).toEqual(["work failing: call=take; cause: [Request ID: 4ba15094a068a124] Server Error (WorkerRefused: not this worker's workflow)"]);
});

test("a failure's wrapped cause is described with it, as the platform's failed call keeps it off its fields", () => {
  class PlatformCallFailed extends Data.TaggedError('PlatformCallFailed')<{ readonly call: string; readonly cause: unknown }> {}
  expect(describeManagedFailure(new PlatformCallFailed({ call: 'take', cause: new Error('the managed deployment answered /api/mutation with HTTP 502, not JSON') })))
    .toBe('PlatformCallFailed: call=take; cause: the managed deployment answered /api/mutation with HTTP 502, not JSON');
  expect(describeManagedFailure(new Error('plain'))).toBe('plain');

  const refused = Object.assign(new Error('[Request ID: abc] Server Error'), {
    data: { tag: 'WorkerRefused', message: 'not installed' },
  });
  expect(describeManagedFailure(new PlatformCallFailed({ call: 'take', cause: refused })))
    .toBe('PlatformCallFailed: call=take; cause: [Request ID: abc] Server Error (WorkerRefused: not installed)');

  const badData = Object.assign(new Error('plain'), { data: { tag: 123, message: 'ignored' } });
  expect(describeManagedFailure(badData)).toBe('plain');
  expect(describeManagedFailure(Object.assign(new Error('null data'), { data: Option.getOrNull(Option.none()) }))).toBe('null data');
  expect(describeManagedFailure('raw failure')).toBe('raw failure');
});

test('feedback failure keeps the outbox retryable and does not block existing managed tasks', async () => {
  const stop = new AbortController();
  const calls: string[] = [];
  await runManagedWorker({
    ...unlogged,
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

test('the wait after each turn is told whether a call failed and whether the turn took a step', async () => {
  const stop = new AbortController();
  const turns: Array<{ readonly failed: boolean; readonly worked: boolean }> = [];
  const outcomes = ['idle', 'worked', 'failed'];
  await runManagedWorker({
    ...unlogged,
    signal: stop.signal,
    wait: async (_signal, turn) => {
      turns.push(turn);
      if (turns.length === 3) stop.abort();
    },
    connect: async () => ({
      sendFeedback: async () => ({ task: 'remote' }),
      workOnce: async () => {
        const outcome = outcomes.shift();
        if (outcome === 'failed') throw new Error('take failed');
        return outcome === 'worked';
      },
    }),
    deliverNext: async () => false,
    onUnavailable: () => {},
  });
  // A live wait sees whether another task waits once a step ends, so a turn that took one waits too.
  expect(turns).toEqual([{ failed: false, worked: false }, { failed: false, worked: true }, { failed: true, worked: false }]);
});
