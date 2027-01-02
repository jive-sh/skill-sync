/** The inference subscriptions as one writer, and skill refinement's intake, as the watch's agent step and hand-over reach them. */
import { Effect, Option } from 'effect';
import path from 'node:path';
import { makeIntake } from '../../skill-refinement/feedback/intake';
import type { IWriter } from '../../writer/interface';
import { handOverWith, type HandOverFeedback } from '../workflow/feedback';

/** A writer that answers each request with `answer(request)`, and keeps every request it was given. */
export class FakeWriter implements IWriter {
  readonly requests: Array<{ readonly system: string; readonly prompt: string }> = [];
  constructor(private readonly answer: (request: { readonly system: string; readonly prompt: string }) => string = () => '{"lesson": null}') {}

  *write(input: { readonly system: string; readonly prompt: string }) {
    this.requests.push(input);
    const text = this.answer(input);
    return yield* Effect.succeed({ text, spend: { tool: Option.some('fake:.fake'), model: 'fake-model', inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, costUsd: 0 }, earlierAttempts: [] });
  }
}

/**
 * Skill refinement's real intake in `folder`, as the daemon hands it the watch's feedback. `losesAnswers` answers that many
 * hand-overs with a failure after the item is in, as a daemon stopped before its answer reaches the watch would.
 */
export const refinementIntake = (folder: string, { losesAnswers = 0 }: { readonly losesAnswers?: number } = {}) => {
  const intake = makeIntake({ intake: path.join(folder, 'intake'), intakes: [path.join(folder, 'intake')], installed: path.join(folder, 'installed') });
  let lost = 0;
  const handOver: HandOverFeedback = handOverWith(async (item) => {
    const id = await Effect.runPromise(intake.add(item));
    if (lost < losesAnswers) {
      lost += 1;
      throw new Error('the answer was lost on the way back');
    }
    return id;
  });
  /** Every item in the intake, with its words. */
  const items = () => Effect.runPromise(Effect.gen(function* () {
    const open = yield* intake.open();
    return yield* Effect.forEach(open, (id) => Effect.map(intake.text(id), (text) => ({ id, text })));
  }));
  return { handOver, items };
};
