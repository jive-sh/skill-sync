/** WHAT A STEP'S MODEL CALLS SPENT, ON ITS RECORD: every attempt's, the subscriptions that refused included, as each lands. */
import { AgentStep } from '@jive-sh/workflow-platform';
import { Effect, Option, Result } from 'effect';
import type { IWriter, WriterSpend } from './interface';
import { spendsOnFailure } from './selection';

const EMPTY_SPENDS: ReadonlyArray<WriterSpend> = [];
const stepModels = new WeakMap<object, Set<string>>();
/** Every model a step's record names, with this one. */
export const namesOnStep = (step: object, model: string) => {
  const names = Option.getOrElse(Option.fromUndefinedOr(stepModels.get(step)), () => new Set<string>());
  names.add(model);
  stepModels.set(step, names);
  return [...names].join(', ');
};

/** Puts one model call's spend on the step's record as it lands. */
const recordWriterSpend = (id: string, spend: WriterSpend) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => {
  const maybeTool = Option.fromUndefinedOr(spend.tool);
  const label = Option.match(maybeTool, { onNone: () => id, onSome: (tool) => id + ' [' + tool + ']' });
  const model = Option.match(maybeTool, { onNone: () => spend.model, onSome: (tool) => tool + ' (' + spend.model + ')' });
  step.usage(label, namesOnStep(step, model), {
    input_tokens: spend.inputTokens,
    cache_read_input_tokens: spend.cacheReadTokens,
    cache_creation_input_tokens: spend.cacheWriteTokens,
    output_tokens: spend.outputTokens,
  });
}));

/** One writer call inside an agent step, its spend and every earlier attempt's on the step's record. */
export const writeWithSpend = (writer: IWriter, id: string, input: Parameters<IWriter['write']>[0]) => Effect.gen(function* () {
  const result = yield* Effect.result(Effect.gen(() => writer.write(input)));
  if (Result.isFailure(result)) {
    for (const spend of spendsOnFailure(result.failure)) yield* recordWriterSpend(id, spend);
    return yield* Effect.fail(result.failure);
  }
  const earlierAttempts = Option.getOrElse(Option.fromUndefinedOr(result.success.earlierAttempts), () => EMPTY_SPENDS);
  for (const spend of earlierAttempts) yield* recordWriterSpend(id, spend);
  yield* recordWriterSpend(id, result.success.spend);
  return result.success;
});
