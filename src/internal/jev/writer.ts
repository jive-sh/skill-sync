import type { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Option, Result, Schema, SchemaIssue } from 'effect';
import { jsonIn, type InferenceSubscription, type WriterSpend } from '../writer/interface';
import { spendsOnFailure, type WriterSelection } from '../writer/selection';
import { JevError, type IJev, type JevAnswers, type JevQuestion } from './interface';

/**
 * JEV'S QUESTIONS ANSWERED BY A GENERATIVE WRITER, for when TypeSafe cannot answer (`JevWithFallback`). The writer is
 * given the same state and questions and returns the answers as JSON; each probability is the model's own estimate, not a
 * classifier's measured one. The writers are tried in their order (`selectWriter`): one that refuses passes the questions
 * to the next. A reply that is not the JSON asked for goes back to the same writer once with what was wrong, then fails.
 */

const formatIssue = SchemaIssue.makeFormatterDefault();
const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** The answer one question takes, as the writer is told to write it. */
const answerSchema = (question: JevQuestion) => {
  if (question.type === 'noul') return Probability;
  const labels = Object.keys(question.criteria);
  return Schema.Struct({
    choice: Schema.Literals(labels),
    probabilities: Schema.Struct(Object.fromEntries(labels.map(label => [label, Schema.optionalKey(Probability)]))),
  }).check(Schema.makeFilter(answer =>
    Option.isSome(Option.fromUndefinedOr(answer.probabilities[answer.choice]))
    || `the chosen option "${answer.choice}" has no probability`,
  ));
};

const SYSTEM = 'You answer questions about one state the way a classifier does: for a yes-or-no question, how likely the answer is yes; for a question with options, the option that fits best and how likely each option is. Each probability is your own estimate, from 0 to 1. Write nothing but the JSON object asked for.';

const wireQuestions = (questions: Readonly<Record<string, JevQuestion>>) =>
  Object.fromEntries(Object.entries(questions).map(([key, question]) => [
    key,
    question.type === 'choice'
      ? {
        ...question,
        criteria: Object.fromEntries(Object.entries(question.criteria).map(([label, desc]) => [
          label,
          typeof desc === 'string' ? desc : Option.getOrNull(desc),
        ])),
      }
      : question,
  ]));

const questionsPrompt = (input: { readonly state: unknown; readonly questions: Readonly<Record<string, JevQuestion>> }) => [
  'State:', JSON.stringify(input.state, undefined, 1), '',
  'Questions, by key:', JSON.stringify(wireQuestions(input.questions), undefined, 1), '',
  'Return one JSON object, {"answers": {...}}, with every question\'s key in "answers":',
  '- a question of type "noul" (yes or no): a number from 0 to 1, the probability that the answer is yes.',
  '- a question of type "choice": {"choice": "<the option that fits best, named exactly as in its criteria>", "probabilities": {"<option>": <0 to 1>, ...}}. List every option you give any probability, the chosen one included; an option left out counts as 0.',
].join('\n');

/** A writer's call counted as Jev counts tokens: everything it read, and what it wrote. */
const tokensOf = (spends: ReadonlyArray<WriterSpend>) => ({
  inputTokens: spends.reduce((sum, s) => sum + s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens, 0),
  outputTokens: spends.reduce((sum, s) => sum + s.outputTokens, 0),
});

class WriterJev implements IJev {
  constructor(private readonly writers: WriterSelection) {}

  *ask<Q extends Readonly<Record<string, JevQuestion>>>(input: { readonly state: unknown; readonly questions: Q }): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable> {
    const reply = Schema.Struct({ answers: Schema.Struct(Object.fromEntries(Object.entries(input.questions).map(([key, question]) => [key, answerSchema(question)]))) });
    const decode = (text: string) => Effect.mapError(
      Schema.decodeUnknownEffect(Schema.fromJsonString(reply), { onExcessProperty: 'error' })(jsonIn(text)),
      error => formatIssue(error.issue),
    );
    const prompt = questionsPrompt(input);
    const answeredOn = (backend: InferenceSubscription) => Effect.gen(function* () {
      const spends: WriterSpend[] = [];
      const write = (text: string) => Effect.tap(
        Effect.tapError(Effect.gen(() => backend.write({ system: SYSTEM, prompt: text })), error => Effect.sync(() => { spends.push(...spendsOnFailure(error)); })),
        written => Effect.sync(() => { spends.push(written.spend); }),
      );
      const first = yield* write(prompt);
      const decoded = yield* Effect.result(decode(first.text));
      const answers = Result.isSuccess(decoded)
        ? decoded.success.answers
        : (yield* Effect.mapError(
          decode((yield* write(`${prompt}\n\nYour answer was:\n${first.text}\n\nIt was not the JSON asked for (${decoded.failure}). Return only the JSON again, with every question's key.`)).text),
          reason => new JevError({ reason: `${backend.tool} did not answer Jev's questions as the JSON asked for, twice: ${reason}` }),
        )).answers;
      return { answers, model: `jev fallback: ${backend.tool} (${backend.model})`, ...tokensOf(spends) };
    });
    const asked = yield* Effect.catchTag(
      this.writers.run(answeredOn),
      'WriterError',
      error => Effect.fail(new JevError({ reason: `the writer answering for Jev failed: ${error.reason}` })),
    );
    const answers: Record<string, unknown> = {};
    for (const [key, question] of Object.entries(input.questions)) {
      if (question.type === 'noul') {
        answers[key] = asked.answers[key];
        continue;
      }
      const answer = asked.answers[key] as { readonly choice: string; readonly probabilities: Readonly<Record<string, number | undefined>> };
      const probabilities: Record<string, number> = Object.fromEntries(
        Object.keys(question.criteria).map(label => [
          label,
          Option.getOrElse(Option.fromUndefinedOr(answer.probabilities[label]), () => 0),
        ]),
      );
      const confidence = Option.getOrElse(Option.fromUndefinedOr(probabilities[answer.choice]), () => 0);
      answers[key] = { choice: answer.choice, confidence, probabilities };
    }
    return { answers: answers as JevAnswers<Q>['answers'], model: asked.model, inputTokens: asked.inputTokens, outputTokens: asked.outputTokens };
  }
}

export const writerJev = (writers: WriterSelection): IJev => new WriterJev(writers);
