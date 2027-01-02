import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Context, Effect, Option, Result, String as EffectString } from 'effect';
import { WRITER_AVAILABILITY_DEFAULTS, type InferenceSubscription, type IWriter, type UsageObservation, type WriterAvailability, type WriterSpend } from './interface';
import { resetAfter } from './limit';
import type { AccountReading } from '../agents/agent-tool';
import type { UsageWindow } from '../wire';

const EMPTY_SPENDS: ReadonlyArray<WriterSpend> = [];
const EMPTY_BACKENDS: readonly InferenceSubscription[] = [];
const failureSpend = new WeakMap<OutsideServiceUnavailable, ReadonlyArray<WriterSpend>>();

export const unavailable = (tool: string, reason: string, spend?: WriterSpend) => {
  const failure = new OutsideServiceUnavailable({ service: tool, reason });
  const maybeSpend = Option.fromUndefinedOr(spend);
  if (Option.isSome(maybeSpend)) failureSpend.set(failure, [maybeSpend.value]);
  return failure;
};

export const spendsOnFailure = (error: unknown): ReadonlyArray<WriterSpend> =>
  error instanceof OutsideServiceUnavailable
    ? Option.getOrElse(Option.fromUndefinedOr(failureSpend.get(error)), () => EMPTY_SPENDS)
    : EMPTY_SPENDS;

/**
 * Whether a limit counts against a model: a limit on the whole account does, and one on one model (`weekly Fable`) only
 * where the model asked for is that one. Pure.
 */
export const windowAppliesTo = (input: { readonly window: Pick<UsageWindow, 'name'>; readonly model: string }): boolean => {
  const maybeScope = EffectString.match(input.window.name, /^\S+ (.+)$/).pipe(
    Option.flatMap((match) => EffectArray.get(match, 1)),
  );
  return Option.match(maybeScope, {
    onNone: () => true,
    onSome: (scope) => input.model.toLowerCase().includes(scope.toLowerCase()),
  });
};

/**
 * Whether a subscription's account may be tried: not where its sign-in cannot be verified, and not while a limit its reading
 * shows on the model it asks for is used up, until that limit resets (`retryAt`, unix seconds). A reading that is a saved
 * copy counts too: it is the newest the account gave. `now` is in milliseconds, as readings are. Pure.
 */
export function accountAvailability(input: { readonly account: AccountReading; readonly model: string; readonly now: number }): WriterAvailability {
  const { account, model, now } = input;
  const maybeIdentity = Option.fromNullOr(account.identity);
  if (Option.isNone(maybeIdentity) && !(account.limits.state === 'none' && account.limits.reason.startsWith('signed in with '))) {
    return { ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.none(), unauthorized: true, reason: 'signed out or sign-in could not be verified' };
  }
  const planCode = Option.flatMap(maybeIdentity, (identity) => Option.fromNullOr(identity.plan));
  if (account.limits.state !== 'reading') {
    return {
      ...WRITER_AVAILABILITY_DEFAULTS,
      available: true,
      planCode,
      windows: account.limits.state === 'none' ? Option.some([]) : Option.none(),
    };
  }
  // CLI output can include arbitrary text in the scope. Only publish recognized quota labels.
  const readings = account.limits.windows.filter(({ name }) =>
    /^(?:limit|monthly|weekly|daily|\d+-(?:day|hour|minute))(?: (?:Opus|Sonnet|Haiku|Fable))?$/i.test(name));
  const windows = readings.length === 0
    ? Option.none()
    : Option.some(readings.map(({ name, usedPercent, resetsAt }) => {
      // Retain expired timestamps so the diagram can distinguish a passed reset from an unknown one.
      const maybeReset = Option.fromNullOr(resetsAt);
      const maybeValidReset = Option.filter(maybeReset, (reset) => reset > 0 && new Date(reset).getTime() === reset);
      const hasRemaining = Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100
        && (Option.isNone(maybeReset) || Option.exists(maybeValidReset, (reset) => reset > now));
      return {
        window: name,
        remainingPercent: hasRemaining ? 100 - usedPercent : null,
        ...Option.match(maybeValidReset, { onNone: () => ({}), onSome: (reset) => ({ resetsAt: reset }) }),
      };
    }));
  const validUntilSeconds = Math.min(...account.limits.windows.flatMap((w) =>
    Option.toArray(Option.fromNullOr(w.resetsAt).pipe(Option.filter((reset) => reset > now), Option.map((reset) => reset / 1000)))));
  const validUntil = Number.isFinite(validUntilSeconds) ? Option.some(validUntilSeconds) : Option.none<number>();
  const observedAt = account.limits.source === 'account' && Option.isNone(Option.fromUndefinedOr(account.limits.cliFailure))
    ? Option.some(account.limits.asOf)
    : Option.none<number>();
  const usedUp = account.limits.windows
    .filter((window) => {
      const maybeReset = Option.fromNullOr(window.resetsAt);
      return window.usedPercent >= 100
        && (Option.isNone(maybeReset) || maybeReset.value > now)
        && windowAppliesTo({ window, model });
    })
    .sort((a, b) => Option.getOrElse(Option.fromNullOr(b.resetsAt), () => Infinity) - Option.getOrElse(Option.fromNullOr(a.resetsAt), () => Infinity));
  return Option.match(EffectArray.head(usedUp), {
    onNone: (): WriterAvailability => ({ available: true, windows, planCode, validUntil, observedAt }),
    onSome: (latest): WriterAvailability => ({
      available: false,
      windows,
      planCode,
      reason: `its ${latest.name} limit is used up`,
      validUntil,
      observedAt,
      retryAt: Option.map(Option.fromNullOr(latest.resetsAt), (reset) => reset / 1000),
      unauthorized: false,
    }),
  });
}

/** SQLite steps select a declared order for the duration of the step. Managed claims use only(). */
export const WriterGroup = Context.Reference<string | undefined>('skill-sync/WriterGroup', { defaultValue: () => undefined });

/**
 * THE CONFIGURED ORDER, KEPT: each call goes to the first subscription that may be tried. One whose limit reading shows it
 * used up is skipped while the reading still does: the account's one reading (`accountReading`), asked again at most every
 * `ACCOUNT_READ_MS` and from the first reset it shows. One that refuses for a usage limit is skipped at once, until the
 * reset its refusal states. One that cannot do the work for another reason outside the step (an
 * overload, a sign-in, a CLI that cannot start) passes the call to the next, and is tried again on the next call. Any other
 * failure fails the call: the next subscription is not tried for the step's own fault.
 */
export function selectWriter(backends: ReadonlyArray<InferenceSubscription>, now = () => Date.now() / 1000,
  routing?: { readonly groups: ReadonlyMap<string, readonly InferenceSubscription[]>; readonly defaultGroup: string }) {
  const blocked = new Map<string, { readonly until: number; readonly reason: string }>();
  const block = (tool: string, until: number, reason: string) => {
    if (until > now()) blocked.set(tool, { until, reason });
  };
  const status = async (backend: InferenceSubscription, observation: Option.Option<UsageObservation> = Option.none()): Promise<WriterAvailability> => {
    const maybePrior = Option.fromUndefinedOr(blocked.get(backend.tool));
    if (Option.isSome(observation) && Option.isSome(maybePrior) && maybePrior.value.until > now()) {
      return { ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.some(maybePrior.value.until), unauthorized: false, reason: maybePrior.value.reason };
    }
    const reading = await backend.available(observation).catch((): WriterAvailability =>
      ({ ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.none(), unauthorized: true, reason: 'availability check failed' }));
    const maybeHeld = Option.fromUndefinedOr(blocked.get(backend.tool));
    if (Option.isNone(maybeHeld) || maybeHeld.value.until <= now() || (!reading.available && reading.unauthorized)) return reading;
    return { ...reading, available: false, retryAt: Option.some(maybeHeld.value.until), unauthorized: false, reason: maybeHeld.value.reason };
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
        if (Option.isSome(reading.retryAt)) resets.push(reading.retryAt.value);
        continue;
      }
      const result = yield* Effect.result(use(backend));
      if (Result.isSuccess(result)) return result.success;
      if (!(result.failure instanceof OutsideServiceUnavailable)) return yield* Effect.fail(result.failure);
      reasons.push(backend.tool + ' ' + result.failure.reason);
      const maybeReset = resetAfter({ message: result.failure.reason, at: now() });
      if (Option.isSome(maybeReset)) {
        block(backend.tool, maybeReset.value, result.failure.reason);
        resets.push(maybeReset.value);
      }
    }
    const retry = resets.length === 0 ? '' : ' retry at ' + new Date(Math.min(...resets) * 1000).toISOString();
    return yield* unavailable('writer', 'writers unavailable: ' + reasons.join(' / ') + retry);
  });

  const maybeRouting = Option.fromUndefinedOr(routing);
  const run = <A, E, R>(use: (backend: InferenceSubscription) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(WriterGroup, (group) => {
      const choices = Option.match(maybeRouting, {
        onNone: () => backends,
        onSome: (table) => {
          const key = Option.getOrElse(Option.fromUndefinedOr(group), () => table.defaultGroup);
          return Option.getOrElse(Option.fromUndefinedOr(table.groups.get(key)), () => EMPTY_BACKENDS);
        },
      });
      return runWith(choices)(use);
    });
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
