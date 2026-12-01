import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Result } from 'effect';
import { type IWriter, type WriterAvailability, type WriterBackend, type WriterSpend } from './interface';
import { resetAfter } from './reset';
import type { AccountReading } from '../agents/agent-tool';

const failureSpend = new WeakMap<OutsideServiceUnavailable, ReadonlyArray<WriterSpend>>();

export const unavailable = (tool: string, reason: string, spend?: WriterSpend) => {
  const failure = new OutsideServiceUnavailable({ service: tool, reason });
  if (spend !== undefined) failureSpend.set(failure, [spend]);
  return failure;
};

export const spendsOnFailure = (error: unknown): ReadonlyArray<WriterSpend> =>
  error instanceof OutsideServiceUnavailable ? failureSpend.get(error) ?? [] : [];

export function accountAvailability(account: AccountReading, now: number): WriterAvailability {
  if (account.identity === null && !(account.limits.state === 'none' && account.limits.reason.startsWith('signed in with '))) {
    return { available: false, reason: 'signed out or sign-in could not be verified' };
  }
  const exhausted = account.limits.state === 'reading' ? account.limits.windows
    .flatMap(window => window.usedPercent >= 100 && window.resetsAt !== null && window.resetsAt > now ? [window.resetsAt / 1000] : []) : [];
  return exhausted.length === 0 ? { available: true } : {
    available: false, retryAt: Math.max(...exhausted), reason: 'usage limit',
  };
}

export function selectWriter(backends: ReadonlyArray<WriterBackend>, now = () => Date.now() / 1000) {
  const blocked = new Map<string, number>();
  const readings = new Map<string, { readonly expires: number; readonly status: Promise<WriterAvailability> }>();
  const status = async (backend: WriterBackend): Promise<WriterAvailability> => {
    const retryAt = blocked.get(backend.tool);
    if (retryAt !== undefined && retryAt > now()) return { available: false, retryAt, reason: 'usage limit' };
    const previous = readings.get(backend.tool);
    if (previous !== undefined && previous.expires > now()) return previous.status;
    const status = backend.available().catch(() => ({ available: false as const, reason: 'availability check failed' }));
    readings.set(backend.tool, { expires: now() + 15, status });
    return status;
  };
  const available = async () => (await Promise.all(backends.map(async backend => ({ backend, status: await status(backend) }))))
    .filter(entry => entry.status.available).map(entry => entry.backend.tool);
  const run = <A, E, R>(use: (backend: WriterBackend) => Effect.Effect<A, E, R>) => Effect.gen(function* () {
    const reasons: string[] = [];
    const resets: number[] = [];
    for (const backend of backends) {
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
        blocked.set(backend.tool, reset);
        resets.push(reset);
      }
    }
    const retry = resets.length === 0 ? '' : ' retry at ' + new Date(Math.min(...resets) * 1000).toISOString();
    return yield* unavailable('writer', 'writers unavailable: ' + reasons.join(' / ') + retry);
  });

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
  return { writer, run, available, tools: backends.map(backend => backend.tool) };
}

export type WriterSelection = ReturnType<typeof selectWriter>;
