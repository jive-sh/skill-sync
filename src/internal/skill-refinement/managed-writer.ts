/**
 * THE MACHINE'S ORDER OF INFERENCE SUBSCRIPTIONS, AS THE MANAGED WORKER'S STEPS CALL IT: the same selection the local
 * workflows use (`writer/selection.ts`), so a subscription one of them finds limited is skipped by the other until its reset.
 * The bundled runner (`runManagedTurn`) runs in its own Effect runtime, so it is handed plain answers and never this
 * runtime's errors: the text, that no subscription could do the work and until when, or a failure of the call's own.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Result } from 'effect';
import type { runManagedTurn } from 'skill-sync-managed-runtime';
import { resetAfter } from '../writer/limit';
import type { WriterSelection } from '../writer/selection';

/** The writer `runManagedTurn` takes. */
export type ManagedWriter = Parameters<typeof runManagedTurn>[0]['writer'];

export const managedWriter = (input: {
  readonly writers: WriterSelection;
  /** The order as records name it (`describeSubscriptions`), which every managed item's inputs include. */
  readonly runsOn: string;
  /** Unix seconds: when a refusal's stated reset is read from. */
  readonly now: () => number;
}): ManagedWriter => ({
  runsOn: input.runsOn,
  write: async (call) => {
    const result = await Effect.runPromise(Effect.result(Effect.gen(() => input.writers.writer.write(call))));
    if (Result.isSuccess(result)) {
      const { text, spend } = result.success;
      return { written: { text, spend: {
        // The subscription that answered, with its model, as the step's record names it.
        model: spend.tool === undefined ? spend.model : `${spend.tool} (${spend.model})`,
        inputTokens: spend.inputTokens, cacheReadTokens: spend.cacheReadTokens, cacheWriteTokens: spend.cacheWriteTokens,
        outputTokens: spend.outputTokens, costUsd: spend.costUsd,
      } } };
    }
    const failure = result.failure;
    if (failure instanceof OutsideServiceUnavailable) {
      const reset = resetAfter({ message: failure.reason, at: input.now() });
      return { unavailable: { service: failure.service, reason: failure.reason, retryAt: reset === null ? null : reset * 1000 } };
    }
    return { failed: failure.reason };
  },
});
