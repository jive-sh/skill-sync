/** Jev as Check style asks it: every question answered with its first option (a pass), except where a test says a part fails. */
import { Array as EffectArray, Effect, Option } from 'effect';
import { JevError, type ChoiceAnswer, type IJev, type JevAnswers, type JevQuestion } from '../../jev/interface';
import type { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';

export class FakeJev implements IJev {
  readonly requests: Array<Parameters<IJev['ask']>[0]> = [];
  /** Parts the test tells Jev to flag as fragments. */
  readonly fragmentsIn = new Set<string>();
  titleVerdict: 'clearer' | 'unrelated' | 'keep' | 'failed' = 'clearer';
  onTitle?: () => void;

  get asked(): ReadonlyArray<string> {
    return this.requests.map(({ state }) => (state as { readonly reply: string }).reply);
  }

  *ask<Q extends Readonly<Record<string, JevQuestion>>>(input: { readonly state: unknown; readonly questions: Q }): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable> {
    this.requests.push(input);
    if ('relevance' in input.questions) {
      Option.map(Option.fromUndefinedOr(this.onTitle), (callback) => callback());
      if (this.titleVerdict === 'failed') return yield* Effect.fail(new JevError({ reason: 'no title verdict' }));
    }
    const answers: Record<string, ChoiceAnswer> = {};
    for (const [key, question] of Object.entries(input.questions)) {
      if (question.type !== 'choice') continue;
      const labels = Object.keys(question.criteria);
      const fails = key.startsWith('plain_') && [...this.fragmentsIn].some((words) => question.instructions.includes(words));
      const choice = fails ? 'fragments' : labels.includes(this.titleVerdict) ? this.titleVerdict : Option.getOrThrow(EffectArray.head(labels));
      answers[key] = { choice, confidence: 0.9, probabilities: Object.fromEntries(labels.map((label) => [label, label === choice ? 0.9 : 0.1 / (labels.length - 1)])) };
    }
    return yield* Effect.succeed({ answers: answers as JevAnswers<Q>['answers'], model: 'fake-jev', inputTokens: 1, outputTokens: 1 });
  }
}
