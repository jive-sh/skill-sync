import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Context, Effect, Result } from 'effect';
import { type InferenceSubscription, type IWriter, type WriterAvailability, type WriterSpend } from './interface';
import { resetAfter } from './limit';
import type { AccountReading } from '../agents/agent-tool';
import type { UsageWindow } from '../wire';

const failureSpend = new WeakMap<OutsideServiceUnavailable, ReadonlyArray<WriterSpend>>();

export const unavailable = (tool: string, reason: string, spend?: WriterSpend) => {
  const failure = new OutsideServiceUnavailable({ service: tool, reason });
  if (spend !== undefined) failureSpend.set(failure, [spend]);
  return failure;
};

export const spendsOnFailure = (error: unknown): ReadonlyArray<WriterSpend> =>
  error instanceof OutsideServiceUnavailable ? failureSpend.get(error) ?? [] : [];

/**
 * Whether a limit counts against a model: a limit on the whole account does, and one on one model (`weekly Fable`) only
 * where the model asked for is that one. Pure.
 */
export const windowAppliesTo = (input: { readonly window: Pick<UsageWindow, 'name'>; readonly model: string }): boolean => {
  const scope = /^\S+ (.+)$/.exec(input.window.name)?.[1];
  return scope === undefined || input.model.toLowerCase().includes(scope.toLowerCase());
};

/**
 * Whether a subscription's account may be tried: not where its sign-in cannot be verified, and not while a limit its reading
 * shows on the model it asks for is used up, until that limit resets (`retryAt`, unix seconds). A reading that is a saved
 * copy counts too: it is the newest the account gave. `now` is in milliseconds, as readings are. Pure.
 */
export function accountAvailability(input: { readonly account: AccountReading; readonly model: string; readonly now: number }): WriterAvailability {
  const { account, model, now } = input;
  if (account.identity === null && !(account.limits.state === 'none' && account.limits.reason.startsWith('signed in with '))) {
    return { available: false, unauthorized: true, reason: 'signed out or sign-in could not be verified' };
  }
  const plan = account.identity?.plan == null ? {} : { planCode: account.identity.plan };
  if (account.limits.state !== 'reading') return { available: true, ...plan, windows: account.limits.state === 'none' ? [] : null };
  // CLI output can include arbitrary text in the scope. Only publish recognized quota labels.
  const readings = account.limits.windows.filter(({ name }) =>
    /^(?:limit|monthly|weekly|daily|\d+-(?:day|hour|minute))(?: (?:Opus|Sonnet|Haiku|Fable))?$/i.test(name));
  const windows = readings.length === 0 ? null : readings.map(({ name, usedPercent, resetsAt }) => {
    // Retain expired timestamps so the diagram can distinguish a passed reset from an unknown one.
    const validReset = resetsAt !== null && resetsAt > 0 && new Date(resetsAt).getTime() === resetsAt;
    return {
      window: name,
      remainingPercent: Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100
        && (resetsAt === null || (validReset && resetsAt > now)) ? 100 - usedPercent : null,
      ...(validReset ? { resetsAt } : {}),
    };
  });
  const validUntil = Math.min(...account.limits.windows.flatMap(w => w.resetsAt !== null && w.resetsAt > now ? [w.resetsAt / 1000] : []));
  const validity = Number.isFinite(validUntil) ? { validUntil } : {};
  const usedUp = account.limits.windows
    .filter((window) => window.usedPercent === 100 && (window.resetsAt === null || window.resetsAt > now) && windowAppliesTo({ window, model }))
    .sort((a, b) => (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity));
  const latest = usedUp[0];
  return latest === undefined ? { available: true, windows, ...plan, ...validity }
    : { available: false, windows, ...plan, reason: `its ${latest.name} limit is used up`, ...validity,
      ...(latest.resetsAt === null ? {} : { retryAt: latest.resetsAt / 1000 }) };
}

/** SQLite steps select a declared order for the duration of the step. Managed claims use only(). */
export const WriterGroup = Context.Reference<string | undefined>('skill-sync/WriterGroup', { defaultValue: () => undefined });

/**
 * THE CONFIGURED ORDER, KEPT: each call goes to the first subscription that may be tried. One whose limit reading shows it
 * used up is skipped while the reading, asked again at most every 15 seconds, still does; one that refuses for a usage limit
 * is skipped until the reset its refusal states. One that cannot do the work for another reason outside the step (an
 * overload, a sign-in, a CLI that cannot start) passes the call to the next, and is tried again on the next call. Any other
 * failure fails the call: the next subscription is not tried for the step's own fault.
 */
export function selectWriter(backends: ReadonlyArray<InferenceSubscription>, now = () => Date.now() / 1000,
  routing?: { readonly groups: ReadonlyMap<string, readonly InferenceSubscription[]>; readonly defaultGroup: string }) {
  const blocked = new Map<string, { readonly until: number; readonly reason: string }>();
  const readings = new Map<InferenceSubscription, { expires: number; readonly status: Promise<WriterAvailability> }>();
  const block = (tool: string, until: number, reason: string) => {
    if (until > now()) blocked.set(tool, { until, reason });
  };
  const status = async (backend: InferenceSubscription): Promise<WriterAvailability> => {
    let cached = readings.get(backend);
    if (cached === undefined || cached.expires <= now()) {
      const reading = backend.available().catch((): WriterAvailability =>
        ({ available: false, unauthorized: true, reason: 'availability check failed' }));
      cached = { expires: now() + 15, status: reading };
      readings.set(backend, cached);
    }
    const reading = await cached.status;
    cached.expires = Math.min(cached.expires, reading.validUntil ?? Infinity, reading.available ? Infinity : reading.retryAt ?? Infinity);
    const held = blocked.get(backend.tool);
    if (held === undefined || held.until <= now() || (!reading.available && reading.unauthorized)) return reading;
    return { ...reading, available: false, retryAt: held.until, reason: held.reason };
  };
  const available = async () => (await Promise.all(backends.map(async backend => ({ backend, status: await status(backend) }))))
    .filter(entry => entry.status.available).map(entry => entry.backend);
  const runWith = (choices: readonly InferenceSubscription[]) => <A, E, R>(use: (backend: InferenceSubscription) => Effect.Effect<A, E, R>) => Effect.gen(function* () {
    const reasons: string[] = [];
    const resets: number[] = [];
    for (const backend of choices) {
      const reading = yield* Effect.promise(() => status(backend));
      if (!reading.available) {
        reasons.push(backend.tool + ' ' + reading.reason);
        if (reading.retryAt !== undefined) resets.push(reading.retryAt);
        continue;
      }
      const result = yield* Effect.result(use(backend));
      if (Result.isSuccess(result)) return result.success;
      if (!(result.failure instanceof OutsideServiceUnavailable)) return yield* Effect.fail(result.failure);
      reasons.push(backend.tool + ' ' + result.failure.reason);
      const reset = resetAfter({ message: result.failure.reason, at: now() });
      if (reset !== null) {
        block(backend.tool, reset, result.failure.reason);
        resets.push(reset);
      }
    }
    const retry = resets.length === 0 ? '' : ' retry at ' + new Date(Math.min(...resets) * 1000).toISOString();
    return yield* unavailable('writer', 'writers unavailable: ' + reasons.join(' / ') + retry);
  });

  const run = <A, E, R>(use: (backend: InferenceSubscription) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(WriterGroup, group => runWith(routing ? routing.groups.get(group ?? routing.defaultGroup) ?? [] : backends)(use));
  // A managed claim can use just its selected account. Keep the same limit and sign-in state as local calls.
  const only = (backend: InferenceSubscription) => runWith(backends.includes(backend) ? [backend] : []);
  const writer: IWriter = {
    *write(input) {
      const earlierAttempts: WriterSpend[] = [];
      const written = yield* Effect.tapError(
        run(backend => Effect.tapError(Effect.gen(() => backend.write(input)), error => Effect.sync(() => {
          earlierAttempts.push(...spendsOnFailure(error));
        }))),
        error => Effect.sync(() => {
          if (error instanceof OutsideServiceUnavailable && earlierAttempts.length > 0) failureSpend.set(error, earlierAttempts);
        }),
      );
      return { ...written, earlierAttempts };
    },
  };
  return { writer, run, only, status, available, tools: backends.map(backend => backend.tool), backends };
}

export type WriterSelection = ReturnType<typeof selectWriter>;
