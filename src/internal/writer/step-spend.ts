/** WHAT A STEP'S MODEL CALLS SPENT, ON ITS RECORD: every attempt's, the subscriptions that refused included, as each lands. */
import { AgentStep } from '@jive-sh/workflow-platform';
import { Effect, Result } from 'effect';
import type { IWriter, WriterSpend } from './interface';
import { spendsOnFailure } from './selection';

const stepModels = new WeakMap<object, Set<string>>();
/** Every model a step's record names, with this one. */
export const namesOnStep = (step: object, model: string) => {
  const names = stepModels.get(step) ?? new Set<string>();
  names.add(model);
  stepModels.set(step, names);
  return [...names].join(', ');
};

/** Puts one model call's spend on the step's record as it lands. */
const recordWriterSpend = (id: string, spend: WriterSpend) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => {
  step.usage(spend.tool === undefined ? id : id + ' [' + spend.tool + ']', namesOnStep(step, spend.tool === undefined ? spend.model : spend.tool + ' (' + spend.model + ')'), { input_tokens: spend.inputTokens, cache_read_input_tokens: spend.cacheReadTokens, cache_creation_input_tokens: spend.cacheWriteTokens, output_tokens: spend.outputTokens });
}));

/** One writer call inside an agent step, its spend and every earlier attempt's on the step's record. */
export const writeWithSpend = (writer: IWriter, id: string, input: Parameters<IWriter['write']>[0]) => Effect.gen(function* () {
  const result = yield* Effect.result(Effect.gen(() => writer.write(input)));
  if (Result.isFailure(result)) {
    for (const spend of spendsOnFailure(result.failure)) yield* recordWriterSpend(id, spend);
    return yield* Effect.fail(result.failure);
  }
  for (const spend of result.success.earlierAttempts ?? []) yield* recordWriterSpend(id, spend);
  yield* recordWriterSpend(id, result.success.spend);
  return result.success;
});
