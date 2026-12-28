/**
 * A managed model claim selects exactly one subscription. Local and managed calls share its reset time.
 * Convert failures at the platform boundary and keep CLI diagnostics on the machine.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Option, pipe, Result, Schema } from 'effect';
import { ManagedUnavailable, type runManagedTurn } from 'skill-sync-managed-runtime';
import type { SelectedModel } from 'skill-sync-managed-runtime/activity';
import { boundWriter } from './model-bindings';
import { resetAfter } from '../writer/limit';
import { WriterError, type Written } from '../writer/interface';
import { unavailable, type WriterSelection } from '../writer/selection';

/** The package and its source may use different constructors for the same managed refusal. */
const isRefusal = Schema.is(Schema.Struct({
  _tag: Schema.Literal('OutsideServiceUnavailable'), service: Schema.String, reason: Schema.String,
}));

/** The writer `runManagedTurn` takes. */
export type ManagedWriter = Parameters<typeof runManagedTurn>[0]['writer'];

/** The subscription that answered, with its model, as the managed step records it. */
const reported = ({ text, spend }: Written, tool = spend.tool, model = spend.model) => ({
  text, spend: {
    model: tool === undefined ? model : `${tool} (${model})`,
    inputTokens: spend.inputTokens, cacheReadTokens: spend.cacheReadTokens, cacheWriteTokens: spend.cacheWriteTokens,
    outputTokens: spend.outputTokens, costUsd: spend.costUsd,
  },
  maybeUsage: Option.none(),
});

/** The task records this for others to read. The CLI's own words can name an account or a folder of this machine. */
const FAILED = 'the writer failed to write';

export const managedWriter = (input: {
  readonly writers: WriterSelection;
  /** Only the public names of the configured resources and their declared models. */
  readonly runsOn: string;
  /** Unix seconds: when a refusal's stated reset is read from. */
  readonly now: () => number;
  /** Given each failure's own words where the task gets only `FAILED` or the connector's name, for this machine's log. */
  readonly onWithheldFailure: (reason: string) => void;
}): ManagedWriter => {
  const resetTime = (reason: string) => Option.map(Option.fromNullishOr(resetAfter({ message: reason, at: input.now() })), (seconds) => seconds * 1000);
  const toManaged = <E>(error: E) => error instanceof OutsideServiceUnavailable
    ? new ManagedUnavailable({ service: error.service, reason: error.reason, retryAt: resetTime(error.reason) })
    : error;

  const selection = (run: WriterSelection['run'], choice?: SelectedModel): Option.Option.Value<ManagedWriter['maybeSelection']> => ({
    run: (use) => {
      const connector = choice?.connector;
      const selected = run((backend) => {
        const comparison = use({
          tool: connector ?? backend.tool, provider: backend.provider, model: choice?.model ?? backend.model,
          *write(call) {
            if (choice && (boundWriter(input.writers, choice) !== backend ||
              !(yield* Effect.promise(() => input.writers.status(backend))).available)) {
              return yield* Effect.fail(new ManagedUnavailable({
                service: choice.connector, reason: 'writer binding changed', retryAt: Option.none(),
              }));
            }
            const written = yield* pipe(
              Effect.gen(() => backend.write(call)),
              Effect.tapError((failure) => failure instanceof WriterError ? Effect.sync(() => input.onWithheldFailure(failure.reason)) : Effect.void),
              Effect.mapError(failure => {
                if (failure instanceof WriterError) return new WriterError({ reason: connector ? connector + ' failed to write' : FAILED });
                if (!connector) return toManaged(failure);
                const retryAt = resetTime(failure.reason);
                const retry = Option.isSome(retryAt) ? ' retry at ' + new Date(retryAt.value).toISOString() : '';
                return new ManagedUnavailable({ service: connector, reason: 'writer unavailable' + retry, retryAt });
              }),
            );
            return reported(written, connector ?? backend.tool, choice?.model ?? backend.model);
          },
        });
        return Effect.mapError(comparison, (error) => isRefusal(error) ? unavailable(error.service, error.reason) : error);
      });
      return Effect.mapError(selected, error => connector && error instanceof OutsideServiceUnavailable
        ? new ManagedUnavailable({ service: connector, reason: 'writer unavailable', retryAt: resetTime(error.reason) })
        : toManaged(error));
    },
  });

  return {
    maybeSelection: Option.some(selection(input.writers.run)),
    selectionFor: choice => Option.map(
      Option.fromUndefinedOr(boundWriter(input.writers, choice)), (backend) => selection(input.writers.only(backend), { ...choice })),
    runsOn: input.runsOn,
    write: async (call) => {
      const result = await Effect.runPromise(Effect.result(Effect.gen(() => input.writers.writer.write(call))));
      if (Result.isSuccess(result)) return { written: reported(result.success) };
      const failure = result.failure;
      if (failure instanceof OutsideServiceUnavailable) {
        return { unavailable: { service: failure.service, reason: failure.reason, maybeRetryAt: resetTime(failure.reason) } };
      }
      input.onWithheldFailure(failure.reason);
      return { failed: FAILED };
    },
  };
};
