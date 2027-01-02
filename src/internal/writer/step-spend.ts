/** WHAT A STEP'S MODEL CALLS SPENT, ON ITS RECORD: every attempt's, the subscriptions that refused included, as each lands. */
import { AgentStep } from '@jive-sh/workflow-platform';
import { Effect, Option, Result } from 'effect';
import type { WriterInput } from './interface';
import { spendsOnFailure } from './selection';

interface RecordedSpend {
  readonly tool?: Option.Option<string> | string;
  readonly model: string;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

interface RecordedWritten {
  readonly text: string;
  readonly spend: RecordedSpend;
  readonly earlierAttempts?: ReadonlyArray<RecordedSpend>;
}

const EMPTY_SPENDS: ReadonlyArray<RecordedSpend> = [];
const stepModels = new WeakMap<object, Set<string>>();
/** Every model a step's record names, with this one. */
export const namesOnStep = (step: object, model: string) => {
  const names = Option.getOrElse(Option.fromUndefinedOr(stepModels.get(step)), () => new Set<string>());
  names.add(model);
  stepModels.set(step, names);
  return [...names].join(', ');
};

const toolOf = (tool: Option.Option<string> | string | undefined): Option.Option<string> =>
  typeof tool === 'string' ? Option.some(tool) : Option.flatten(Option.fromUndefinedOr(tool));

/** Puts one model call's spend on the step's record as it lands. */
const recordWriterSpend = (id: string, spend: RecordedSpend) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => {
  const maybeTool = toolOf(spend.tool);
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
export const writeWithSpend = <W extends RecordedWritten, E>(
  writer: { readonly write: (input: WriterInput) => Effect.fn.Return<W, E> },
  id: string,
  input: WriterInput,
): Effect.Effect<W, E, AgentStep> => Effect.gen(function* () {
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
