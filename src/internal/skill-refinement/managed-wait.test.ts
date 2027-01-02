import { expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { computeResourcesOf } from 'skill-sync-managed-runtime/activity';
import { skillRefinement, workflows } from 'skill-sync-managed-runtime';
import {
  FALLBACK_FOR_MS, LIVE_WAIT_SECONDS, makeManagedWaiter, RENEW_REPORT_EVERY_MS, RETAKE_AFTER_MS, servedSteps, Wakes,
  type AwaitLiveAnswer, type LiveWaitOutcome, type WaitClock,
} from './managed-wait';
import { runManagedWorker } from './managed-worker-loop';

/** Lets every promise chain that can move, move: the wait's own and the fakes'. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** A clock that moves only when the test moves it, its sleeps ending as it passes them. */
const virtualClock = () => {
  let time = 0;
  const sleeping: Array<{ readonly at: number; readonly wake: () => void }> = [];
  const clock: WaitClock = {
    now: () => time,
    sleep: (ms, signal) => signal.aborted ? Promise.resolve() : new Promise(resolve => {
      const sleeper = { at: time + ms, wake: () => resolve() };
      sleeping.push(sleeper);
      signal.addEventListener('abort', () => {
        const index = sleeping.indexOf(sleeper);
        if (index >= 0) sleeping.splice(index, 1);
        resolve();
      }, { once: true });
    }),
  };
  /** Moves the clock to `until`, ending each sleep due on the way, in order. */
  const advanceTo = async (until: number) => {
    for (;;) {
      await settle();
      const due = EffectArray.head(sleeping.filter(sleeper => sleeper.at <= until).sort((a, b) => a.at - b.at));
      if (Option.isNone(due)) break;
      sleeping.splice(sleeping.indexOf(due.value), 1);
      time = due.value.at;
      due.value.wake();
    }
    time = until;
    await settle();
  };
  return { clock, advanceTo, now: () => time };
};

const IDLE = '[]';
const task = (head: string) => JSON.stringify([{ workflow: skillRefinement.name, step: 'draft', heads: [head] }]);

/**
 * The organization as the live wait sees it: its answer now, every wait asked, and how many are open. A wait answers at
 * once when the answer differs from the one skipped, at the change otherwise, and ends when its time is up.
 */
const organization = (clock: WaitClock) => {
  let answer = IDLE;
  let maybeUnsupported = Option.none<string>();
  const asked: Array<{ readonly maybeSkipJson: Option.Option<string>; readonly waitSeconds: number }> = [];
  const open = new Set<(outcome: LiveWaitOutcome) => void>();
  const awaitAnswer: AwaitLiveAnswer = ({ maybeSkipJson, waitSeconds, signal }) => {
    asked.push({ maybeSkipJson, waitSeconds });
    if (Option.isSome(maybeUnsupported)) return Promise.resolve({ _tag: 'Unsupported', reason: maybeUnsupported.value });
    if (!Option.contains(maybeSkipJson, answer)) return Promise.resolve({ _tag: 'Answer', valueJson: answer });
    return new Promise(resolve => {
      const finish = (outcome: LiveWaitOutcome) => {
        open.delete(finish);
        resolve(outcome);
      };
      open.add(finish);
      // A change answers every wait open on the old answer, as a subscription does.
      const ends = new AbortController();
      void clock.sleep(waitSeconds * 1000, AbortSignal.any([signal, ends.signal])).then(() => finish(signal.aborted ? { _tag: 'Failed', reason: 'closed' } : { _tag: 'Ended' }));
      signal.addEventListener('abort', () => ends.abort(), { once: true });
    });
  };
  return {
    awaitAnswer,
    asked,
    open,
    set(next: string) {
      answer = next;
      for (const finish of [...open]) finish({ _tag: 'Answer', valueJson: next });
    },
    refuse(reason: string) {
      maybeUnsupported = Option.some(reason);
    },
  };
};

/** The managed worker as service.ts runs it, over the virtual clock: its turns, takes and model reports, counted. */
const startWorker = (input: { readonly takes: (answer: () => string) => boolean } = { takes: () => false }) => {
  const { clock, advanceTo, now } = virtualClock();
  const org = organization(clock);
  const stop = new AbortController();
  const wakes = new Wakes();
  const counts = { turns: 0, budgets: 0, takes: 0, reports: 0, fallbacks: [] as string[] };
  let current = IDLE;
  const waiter = makeManagedWaiter({
    awaitAnswer: org.awaitAnswer,
    renewReport: async () => { counts.reports += 1; return Option.some(RENEW_REPORT_EVERY_MS); },
    wakes, failedWaitMs: 5_000, clock,
    onFallback: (reason) => { counts.fallbacks.push(reason); },
  });
  const delivered: string[] = [];
  const queued: string[] = [];
  const running = runManagedWorker({
    signal: stop.signal,
    wait: (signal, turn) => waiter.wait(signal, turn),
    connect: async () => ({
      sendFeedback: async (item) => { delivered.push(item.item); return { task: 't' }; },
      workOnce: async () => {
        counts.turns += 1;
        counts.budgets += 1;
        counts.takes += 1;
        return input.takes(() => current);
      },
    }),
    deliverNext: async (send) => {
      const maybeItem = Option.fromUndefinedOr(queued.shift());
      if (Option.isNone(maybeItem)) return false;
      await send({ item: maybeItem.value, text: 'feedback' });
      return true;
    },
    onUnavailable: () => {}, onFailing: () => {}, onRecovered: () => {},
  });
  return {
    org, counts, wakes, delivered, now, advanceTo,
    /** Puts a task at the head of a queue the machine serves. */
    arrive(head: string) { current = task(head); org.set(current); },
    /** Takes the task there is, as the organization's take would. */
    clear() { current = IDLE; org.set(IDLE); },
    queue(item: string) { queued.push(item); wakes.wake(); },
    async stop() { stop.abort(); await settle(); await running; },
  };
};

test('an idle hour costs one take at the start, a live wait every 10 minutes and a model report every 2, and no budgets or take after', async () => {
  const worker = startWorker();
  await worker.advanceTo(60 * 60_000);
  expect({ budgets: worker.counts.budgets, takes: worker.counts.takes }).toEqual({ budgets: 1, takes: 1 });
  expect(worker.counts.reports).toBe(30);
  // The first wait answers at once; each one after lasts its 10 minutes.
  expect(worker.org.asked.length).toBeLessThanOrEqual(8);
  expect(worker.org.asked.every(({ waitSeconds }) => waitSeconds <= LIVE_WAIT_SECONDS)).toBe(true);
  expect(worker.org.open.size).toBe(1);
  await worker.stop();
  expect(worker.org.open.size).toBe(0);
});

test('a task that arrives is asked for once, at once, and nothing more is asked while nothing changes', async () => {
  const worker = startWorker({ takes: () => false });
  await worker.advanceTo(100_000);
  const before = worker.counts.takes;
  worker.arrive('f1');
  await worker.advanceTo(100_000);
  expect(worker.counts.takes).toBe(before + 1);
  await worker.stop();
});

test('a step taken is followed by a wait that sees whether another task waits, so a task costs one take', async () => {
  let workerRef: Option.Option<ReturnType<typeof startWorker>> = Option.none();
  const worker = startWorker({
    takes: (answer) => {
      if (answer() === IDLE) return false;
      Option.map(workerRef, (active) => active.clear());
      return true;
    },
  });
  workerRef = Option.some(worker);
  await worker.advanceTo(30_000);
  const before = worker.counts.takes;
  worker.arrive('f1');
  await worker.advanceTo(30_000);
  expect(worker.counts.takes).toBe(before + 1);
  worker.arrive('f2');
  await worker.advanceTo(31_000);
  expect(worker.counts.takes).toBe(before + 2);
  await worker.stop();
});

test('a take refused for what the answer does not show is asked again once a minute, and at once when the answer changes', async () => {
  const worker = startWorker({ takes: () => false });
  await worker.advanceTo(1_000);
  worker.arrive('f1');
  await worker.advanceTo(1_000);
  const first = worker.counts.takes;
  await worker.advanceTo(1_000 + RETAKE_AFTER_MS - 1);
  expect(worker.counts.takes).toBe(first);
  await worker.advanceTo(1_000 + 5 * RETAKE_AFTER_MS);
  expect(worker.counts.takes).toBe(first + 5);
  worker.arrive('f2');
  await worker.advanceTo(1_000 + 5 * RETAKE_AFTER_MS);
  expect(worker.counts.takes).toBe(first + 6);
  await worker.stop();
});

test('a task that arrives while the machine is reconnecting is in the first answer after, and is taken', async () => {
  const worker = startWorker({ takes: () => false });
  await worker.advanceTo(10_000);
  const before = worker.counts.takes;
  // The connection drops: the open wait fails, and the worker waits 5 s before it asks again, as after any failure.
  for (const finish of [...worker.org.open]) finish({ _tag: 'Failed', reason: 'jive-daemon closed the connection' });
  worker.arrive('f1');
  await worker.advanceTo(16_000);
  expect(worker.counts.takes).toBeGreaterThanOrEqual(before + 1);
  expect(Option.getOrThrow(EffectArray.last(worker.org.asked)).maybeSkipJson).toEqual(Option.some(task('f1')));
  await worker.stop();
});

test('a feedback item queued while the machine waits is sent at once', async () => {
  const worker = startWorker();
  await worker.advanceTo(200_000);
  worker.queue('item-1');
  await worker.advanceTo(200_000);
  expect(worker.delivered).toEqual(['item-1']);
  await worker.stop();
});

test('where the live wait is refused, the machine asks every 5 seconds as before, and tries waiting live again after 10 minutes', async () => {
  const worker = startWorker();
  worker.org.refuse('workers:waiting is not a function of this organization');
  await worker.advanceTo(60_000);
  expect(worker.counts.fallbacks).toEqual(['workers:waiting is not a function of this organization']);
  // One take at the start, then one every 5 seconds.
  expect(worker.counts.takes).toBeGreaterThanOrEqual(12);
  const asked = worker.org.asked.length;
  await worker.advanceTo(FALLBACK_FOR_MS - 1);
  expect(worker.org.asked.length).toBe(asked);
  await worker.advanceTo(FALLBACK_FOR_MS + 10_000);
  expect(worker.org.asked.length).toBeGreaterThan(asked);
  // Asking on a timer, its takes report the models: no renewal is sent.
  expect(worker.counts.reports).toBe(0);
  await worker.stop();
});

test("the steps a machine serves are skill refinement's, but those on a compute resource", () => {
  const computeStepsOf = (graph: Parameters<typeof computeResourcesOf>[0]) => computeResourcesOf(graph).flatMap(resource => resource.steps);
  expect(servedSteps({ workflows, computeStepsOf })).toEqual(Object.keys(skillRefinement.runnableSteps).map(step => ({ workflow: skillRefinement.name, step })));
  const launched = { name: 'reports', graph: 'with a machine', runnableSteps: { gather: {}, render: {} } };
  expect(servedSteps({ workflows: [launched], computeStepsOf: () => ['render'] })).toEqual([{ workflow: 'reports', step: 'gather' }]);
});

test('a task whose step failed and went back to the same head is asked for again at once, though the answer is unchanged', async () => {
  let taken = 0;
  // The step runs twice and fails each time, so the same task heads the queue again; the third take is given nothing.
  const worker = startWorker({ takes: (answer) => answer() !== IDLE && ++taken <= 2 });
  await worker.advanceTo(100_000);
  expect(worker.counts.takes).toBe(1);
  worker.arrive('failing');
  await worker.advanceTo(101_000);
  expect(worker.counts.takes).toBe(4);
  // Given nothing while the answer still shows the task, it is asked again only after the minute.
  await worker.advanceTo(100_000 + RETAKE_AFTER_MS - 1_000);
  expect(worker.counts.takes).toBe(4);
  await worker.stop();
});
