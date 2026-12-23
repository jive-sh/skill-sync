/**
 * THE MACHINE'S ORDER OF INFERENCE SUBSCRIPTIONS, AS THE MANAGED WORKER'S STEPS CALL IT: the same selection the local
 * workflows use (`writer/selection.ts`), so a subscription one of them finds limited is skipped by the other until its reset.
 * One comparison stays on a single subscription. An unavailable subscription restarts the comparison on the next
 * one. Each platform recognizes its own failure class, so convert at the boundary in both directions.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Option, Result, Schema } from 'effect';
import { ManagedUnavailable, type runManagedTurn } from 'skill-sync-managed-runtime';
import { resetAfter } from '../writer/limit';
import type { Written } from '../writer/interface';
import { unavailable, type WriterSelection } from '../writer/selection';

/** The package and its source may use different constructors for the same managed refusal. */
const isRefusal = Schema.is(Schema.Struct({
  _tag: Schema.Literal('OutsideServiceUnavailable'), service: Schema.String, reason: Schema.String,
}));

/** The writer `runManagedTurn` takes. */
export type ManagedWriter = Parameters<typeof runManagedTurn>[0]['writer'];

/** The subscription that answered, with its model, as the managed step records it. */
const reported = ({ text, spend }: Written, tool = spend.tool) => ({
  text, spend: {
    model: tool === undefined ? spend.model : `${tool} (${spend.model})`,
    inputTokens: spend.inputTokens, cacheReadTokens: spend.cacheReadTokens, cacheWriteTokens: spend.cacheWriteTokens,
    outputTokens: spend.outputTokens, costUsd: spend.costUsd,
  },
});

export const managedWriter = (input: {
  readonly writers: WriterSelection;
  /** The order as records name it (`describeSubscriptions`), which every managed item's inputs include. */
  readonly runsOn: string;
  /** Unix seconds: when a refusal's stated reset is read from. */
  readonly now: () => number;
}): ManagedWriter => {
  const resetTime = (reason: string) => Option.map(Option.fromNullishOr(resetAfter({ message: reason, at: input.now() })), (seconds) => seconds * 1000);
  const toManaged = <E>(error: E) => error instanceof OutsideServiceUnavailable
    ? new ManagedUnavailable({ service: error.service, reason: error.reason, retryAt: resetTime(error.reason) })
    : error;

  return {
    selection: {
      run: (use) => {
        const selected = input.writers.run((backend) => {
          const comparison = use({
            tool: backend.tool, provider: backend.provider, model: backend.model,
            *write(call) {
              return reported(yield* Effect.mapError(Effect.gen(() => backend.write(call)), toManaged), backend.tool);
            },
          });
          return Effect.mapError(comparison, (error) => isRefusal(error) ? unavailable(error.service, error.reason) : error);
        });
        return Effect.mapError(selected, toManaged);
      },
    },
    runsOn: input.runsOn,
    write: async (call) => {
      const result = await Effect.runPromise(Effect.result(Effect.gen(() => input.writers.writer.write(call))));
      if (Result.isSuccess(result)) return { written: reported(result.success) };
      const failure = result.failure;
      if (failure instanceof OutsideServiceUnavailable) {
        return { unavailable: { service: failure.service, reason: failure.reason, retryAt: Option.getOrNull(resetTime(failure.reason)) } };
      }
      return { failed: failure.reason };
    },
  };
};
