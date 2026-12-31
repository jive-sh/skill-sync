import { Option, Schema } from 'effect';

/**
 * THE MANAGED WORKER'S WAIT: between turns that find no work, the laptop's managed worker waits on the organization's live
 * `workers:waiting` query instead of asking `budgets` and `take` every 5 seconds. jive-daemon holds the subscription, with
 * the session skill-sync never sees, and answers when the answer changes (`AwaitOrganizationWorkerQuery`).
 */

/** What one wait on the live query ended with. */
export type LiveWaitOutcome =
  /** The query's answer, which differs from the one skipped. */
  | { readonly _tag: 'Answer'; readonly valueJson: string }
  /** The wait ran out, or a newer wait replaced it, with no new answer. */
  | { readonly _tag: 'Ended' }
  /** This jive-daemon or organization can't wait live (too old, or refused): the worker asks on a timer for a while. */
  | { readonly _tag: 'Unsupported'; readonly reason: string }
  /** jive-daemon couldn't be asked, as when it restarts: the worker tries again soon. */
  | { readonly _tag: 'Failed'; readonly reason: string };

/** One wait on the live query, through jive-daemon: its answer that differs from `maybeSkipJson`, or why there was none. */
export type AwaitLiveAnswer = (ask: {
  readonly maybeSkipJson: Option.Option<string>;
  readonly waitSeconds: number;
  readonly signal: AbortSignal;
}) => Promise<LiveWaitOutcome>;

/** Renews this machine's model report, answering how soon to renew it again, or none when the organization refused it. */
export type RenewModelReport = () => Promise<Option.Option<number>>;

/** How long a wait lasts at most: jive-daemon's own limit, so an expired session is refused within it. */
export const LIVE_WAIT_SECONDS = 600;
/** How soon a take is asked again while the answer that sent it still shows a task: as for warm machines (`WARM_RETAKE_AFTER_MS`). */
export const RETAKE_AFTER_MS = 60_000;
/** How long the worker asks on a timer, as before, after the live wait was refused, before it tries waiting live again. */
export const FALLBACK_FOR_MS = 10 * 60_000;
/** How often the model report is renewed when the organization doesn't say: within its three-minute lifetime. */
export const RENEW_REPORT_EVERY_MS = 120_000;

/**
 * The steps this machine's managed worker serves: every step it has code for that isn't on a compute resource, which the
 * organization's launcher runs on machines of its own. A copy of skill refinement's `longLivedSteps`, which the release
 * skill-sync pins doesn't export. Pure.
 */
export const servedSteps = <Graph>(input: {
  readonly workflows: ReadonlyArray<{ readonly name: string; readonly graph: Graph; readonly runnableSteps: Readonly<Record<string, unknown>> }>;
  readonly computeStepsOf: (graph: Graph) => ReadonlyArray<string>;
}): ReadonlyArray<{ readonly workflow: string; readonly step: string }> =>
  input.workflows.flatMap((workflow) => {
    const onCompute = new Set(input.computeStepsOf(workflow.graph));
    return Object.keys(workflow.runnableSteps).filter(step => !onCompute.has(step)).map(step => ({ workflow: workflow.name, step }));
  });

/** The answer: the served steps that could hand out a task now, each with the flows at its heads. */
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Struct({
  workflow: Schema.String, step: Schema.String, heads: Schema.Array(Schema.String),
}))));
/** Whether an answer shows a step that could hand out a task; none for an answer that isn't one. */
const showsTask = (valueJson: string): Option.Option<boolean> => Option.map(decodeAnswer(valueJson), steps => steps.length > 0);

/**
 * Something on this machine that changed what the worker should do now: a feedback item queued, a limit changed. Wakes
 * are counted, so one that comes while nobody waits is still seen by the next wait.
 */
export class Wakes {
  private count = 0;
  private readonly waiting = new Set<() => void>();

  wake(): void {
    this.count += 1;
    for (const resume of [...this.waiting]) resume();
  }

  /** How many wakes there have been. */
  get seen(): number {
    return this.count;
  }

  /** Resolves once there have been more wakes than `seen`, or when `signal` aborts. */
  after(seen: number, signal: AbortSignal): Promise<void> {
    if (this.count > seen || signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const resume = () => {
        this.waiting.delete(resume);
        signal.removeEventListener('abort', resume);
        resolve();
      };
      this.waiting.add(resume);
      signal.addEventListener('abort', resume, { once: true });
    });
  }
}

/** The clock the wait reads, and its sleep, which ends early when `signal` aborts; a test gives its own. */
export interface WaitClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}
export const SYSTEM_CLOCK: WaitClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => signal.aborted ? Promise.resolve() : new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  }),
};

/** What the turn a wait follows did. */
export interface FinishedTurn {
  /** A call failed: the worker waits `failedWaitMs` and tries again, as before. */
  readonly failed: boolean;
  /** It took a step, whose take reported this machine's models. */
  readonly worked: boolean;
}

/**
 * Waits between the managed worker's turns: until the live answer shows a task it hasn't asked `take` for, something on
 * this machine wakes it, or a refused take is due again (`RETAKE_AFTER_MS`). Beside each wait it renews the model report
 * on the organization's schedule, so the activity view keeps showing this machine's models, without ending the wait.
 * After a turn that failed it waits `failedWaitMs` as before; where the live wait is refused it asks on that timer for
 * `FALLBACK_FOR_MS`, then tries again.
 */
export const makeManagedWaiter = (input: {
  readonly awaitAnswer: AwaitLiveAnswer;
  readonly renewReport: RenewModelReport;
  readonly wakes: Wakes;
  readonly failedWaitMs: number;
  readonly clock: WaitClock;
  /** Called when the live wait is refused, and again only when its reason changes. */
  readonly onFallback: (reason: string) => void;
}) => {
  const { clock, wakes } = input;
  let maybeAnswer = Option.none<string>();
  let maybeTried = Option.none<{ readonly answer: string; readonly at: number }>();
  let fallbackUntil = 0;
  let maybeFallbackReason = Option.none<string>();
  let renewAt = clock.now() + RENEW_REPORT_EVERY_MS;
  let maybeRenewal = Option.none<Promise<void>>();
  /** The wakes the turns so far could have seen: one after them makes the next wait end at once. */
  let seenWakes = wakes.seen;

  /** Sleeps `ms`, or until something on this machine wakes the worker. */
  const pause = async (ms: number, signal: AbortSignal) => {
    const done = new AbortController();
    const either = AbortSignal.any([signal, done.signal]);
    await Promise.race([clock.sleep(ms, either), wakes.after(seenWakes, either)]);
    done.abort();
  };

  /** Renews the model report each time it is due, until `signal` aborts; one renewal at a time, a late one included. */
  const keepReportRenewed = async (signal: AbortSignal) => {
    while (!signal.aborted) {
      if (Option.isSome(maybeRenewal)) await maybeRenewal.value;
      await clock.sleep(Math.max(0, renewAt - clock.now()), signal);
      if (signal.aborted) return;
      const renewal = input.renewReport().catch(() => Option.none<number>()).then((maybeRenewIn) => {
        renewAt = clock.now() + Option.getOrElse(maybeRenewIn, () => RENEW_REPORT_EVERY_MS);
      });
      maybeRenewal = Option.some(renewal);
      await renewal;
      maybeRenewal = Option.none();
    }
  };

  /** Waits on the live answer until it shows a task not yet asked for, a wake, a retake due, or a reason to stop waiting live. */
  const watchLive = async (signal: AbortSignal): Promise<void> => {
    while (!signal.aborted) {
      const now = clock.now();
      // A take the answer sent gave nothing, for a reason the answer doesn't show: it is asked again, slowly.
      const maybeRetakeAt = Option.flatMap(maybeTried, tried =>
        Option.contains(maybeAnswer, tried.answer) ? Option.some(tried.at + RETAKE_AFTER_MS) : Option.none());
      if (Option.exists(maybeRetakeAt, at => now >= at)) {
        maybeTried = Option.map(maybeTried, tried => ({ ...tried, at: now }));
        return;
      }
      const until = Math.min(now + LIVE_WAIT_SECONDS * 1000, ...Option.toArray(maybeRetakeAt));
      const done = new AbortController();
      const either = AbortSignal.any([signal, done.signal]);
      const outcome = await Promise.race([
        input.awaitAnswer({ maybeSkipJson: maybeAnswer, waitSeconds: Math.max(1, Math.ceil((until - now) / 1000)), signal: either }),
        wakes.after(seenWakes, either).then(() => 'woken' as const),
      ]);
      // Ends the other: a wake closes the wait's connection, so jive-daemon ends its subscription.
      done.abort();
      if (outcome === 'woken') return;
      if (outcome._tag === 'Ended') continue;
      if (outcome._tag === 'Failed') return pause(input.failedWaitMs, signal);
      const maybeShows = outcome._tag === 'Answer' ? showsTask(outcome.valueJson) : Option.none<boolean>();
      if (outcome._tag === 'Unsupported' || Option.isNone(maybeShows)) {
        const reason = outcome._tag === 'Unsupported' ? outcome.reason : 'the organization answered something other than its steps';
        if (!Option.contains(maybeFallbackReason, reason)) input.onFallback(reason);
        maybeFallbackReason = Option.some(reason);
        fallbackUntil = now + FALLBACK_FOR_MS;
        maybeAnswer = Option.none();
        return;
      }
      maybeFallbackReason = Option.none();
      maybeAnswer = Option.some(outcome.valueJson);
      const isTried = Option.exists(maybeTried, tried => tried.answer === outcome.valueJson);
      if (maybeShows.value && !isTried) {
        maybeTried = Option.some({ answer: outcome.valueJson, at: clock.now() });
        return;
      }
    }
  };

  /** One wait, until the worker should take a turn. */
  const waitOnce = async (signal: AbortSignal, turn: FinishedTurn): Promise<void> => {
    if (turn.worked) {
      // What was tried no longer stands, and the take reported the models. The answer is asked for afresh, not skipped: a
      // step that failed puts its task back at the same head, which leaves the answer as it was.
      maybeTried = Option.none();
      maybeAnswer = Option.none();
      renewAt = clock.now() + RENEW_REPORT_EVERY_MS;
    }
    if (turn.failed) return pause(input.failedWaitMs, signal);
    // Asking on a timer, each take reports the models itself, and after a step the next is asked for at once, as before.
    if (clock.now() < fallbackUntil) return turn.worked ? Promise.resolve() : pause(input.failedWaitMs, signal);
    const renewing = new AbortController();
    void keepReportRenewed(AbortSignal.any([signal, renewing.signal]));
    try {
      await watchLive(signal);
    } finally {
      renewing.abort();
    }
  };

  return {
    /** Waits until the worker should take a turn, after `turn`. */
    async wait(signal: AbortSignal, turn: FinishedTurn): Promise<void> {
      await waitOnce(signal, turn);
      // Wakes until now are for the turn after this wait, which reads their cause; a later one ends the next wait at once.
      seenWakes = wakes.seen;
    },
  };
};
export type ManagedWaiter = ReturnType<typeof makeManagedWaiter>;
