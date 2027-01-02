/**
 * A managed model claim selects exactly one subscription. Local and managed calls share its reset time.
 * Convert failures at the platform boundary and keep CLI diagnostics on the machine.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Option, pipe, Result, Schema } from 'effect';
import { ManagedUnavailable, type runManagedTurn } from 'skill-sync-managed-runtime';
import type { SelectedModel } from 'skill-sync-managed-runtime/activity';
import { boundWriterOption } from './model-bindings';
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
const reported = ({ text, spend }: Written, maybeTool: Option.Option<string> = spend.tool, model = spend.model) => ({
  text, spend: {
    model: Option.match(maybeTool, { onNone: () => model, onSome: (tool) => `${tool} (${model})` }),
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
  const resetTime = (reason: string) => Option.map(resetAfter({ message: reason, at: input.now() }), (seconds) => seconds * 1000);
  const toManaged = <E>(error: E) => error instanceof OutsideServiceUnavailable
    ? new ManagedUnavailable({ service: error.service, reason: error.reason, retryAt: resetTime(error.reason) })
    : error;

  const selection = (run: WriterSelection['run'], maybeChoice: Option.Option<SelectedModel> = Option.none()): Option.Option.Value<ManagedWriter['maybeSelection']> => ({
    run: (use) => {
      const maybeConnector = Option.map(maybeChoice, (choice) => choice.connector);
      const selected = run((backend) => {
        const tool = Option.getOrElse(maybeConnector, () => backend.tool);
        const model = Option.getOrElse(Option.map(maybeChoice, (choice) => choice.model), () => backend.model);
        const comparison = use({
          tool, provider: backend.provider, model,
          *write(call) {
            if (Option.isSome(maybeChoice) && (
              !Option.exists(boundWriterOption(input.writers, maybeChoice.value), (found) => found === backend) ||
              !(yield* Effect.promise(() => input.writers.status(backend))).available
            )) {
              return yield* Effect.fail(new ManagedUnavailable({
                service: maybeChoice.value.connector, reason: 'writer binding changed', retryAt: Option.none(),
              }));
            }
            const written = yield* pipe(
              Effect.gen(() => backend.write(call)),
              Effect.tapError((failure) => failure instanceof WriterError ? Effect.sync(() => input.onWithheldFailure(failure.reason)) : Effect.void),
              Effect.mapError((failure) => {
                if (failure instanceof WriterError) {
                  return new WriterError({
                    reason: Option.match(maybeConnector, { onNone: () => FAILED, onSome: (connector) => connector + ' failed to write' }),
                  });
                }
                if (Option.isNone(maybeConnector)) return toManaged(failure);
                const retryAt = resetTime(failure.reason);
                const retry = Option.match(retryAt, { onNone: () => '', onSome: (at) => ' retry at ' + new Date(at).toISOString() });
                return new ManagedUnavailable({ service: maybeConnector.value, reason: 'writer unavailable' + retry, retryAt });
              }),
            );
            return reported(written, Option.some(tool), model);
          },
        });
        return Effect.mapError(comparison, (error) => isRefusal(error) ? unavailable(error.service, error.reason) : error);
      });
      return Effect.mapError(selected, (error) => Option.isSome(maybeConnector) && error instanceof OutsideServiceUnavailable
        ? new ManagedUnavailable({ service: maybeConnector.value, reason: 'writer unavailable', retryAt: resetTime(error.reason) })
        : toManaged(error));
    },
  });

  return {
    maybeSelection: Option.some(selection(input.writers.run)),
    selectionFor: (choice) => Option.map(
      boundWriterOption(input.writers, choice),
      (backend) => selection(input.writers.only(backend), Option.some({ ...choice })),
    ),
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
