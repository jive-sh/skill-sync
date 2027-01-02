import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Layer, Option, pipe, Schema, String as EffectString } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import fs from 'node:fs';
import { Jev, JevError, type IJev, type JevAnswers, type JevQuestion } from './interface';

/**
 * A response of Jev's that is not an answer: an outside failure where Jev could not answer at all (a 408, 429 or 5xx, or
 * the model asked for unknown to it: `HTTP 400 … "Unknown model: jev-latest"` for 15 hours on 2026-11-26), else `JevError`.
 */
export const jevRefused = (input: { readonly status: number; readonly text: string }): JevError | OutsideServiceUnavailable => {
  const reason = `HTTP ${input.status}: ${input.text.slice(0, 600)}`;
  // 402: the organization has no TypeSafe credit left, which no item caused; counted as tries, it blocked 15 items on 2026-12-02.
  return input.status === 402 || input.status === 408 || input.status === 429 || input.status >= 500 || /unknown model/i.test(input.text)
    ? new OutsideServiceUnavailable({ service: 'jev', reason })
    : new JevError({ reason });
};

const SYSTEM_ONE_URL = 'https://api.typesafe.ai/v1/systemone';

/** The answer shapes this workflow asks for, as TypeSafe's API returns them. */
const Answer = Schema.Union([
  Schema.Struct({ type: Schema.Literal('noul'), noul: Schema.Finite }),
  Schema.Struct({ type: Schema.Literal('choice'), choice: Schema.String, confidence: Schema.Finite, probabilities: Schema.Record(Schema.String, Schema.Finite) }),
]);
const SystemOneResponse = Schema.Struct({
  model: Schema.String,
  answers: Schema.Record(Schema.String, Answer),
  usage: Schema.Struct({ input_tokens: Schema.Finite, output_tokens: Schema.Finite }),
});

/** The model alias every workflow here asks. */
export const JEV_MODEL = 'jev-latest';

/** TypeSafe's API key, read at each call: `TYPESAFE_API_KEY`, else the file the console's key was saved in; empty while neither holds one. */
export const typesafeApiKeyFrom = (keyFile: string | null) => (): string =>
  Option.getOrElse(
    Option.fromUndefinedOr(process.env['TYPESAFE_API_KEY']),
    () => Option.match(Option.fromNullOr(keyFile), {
      onNone: () => '',
      onSome: (file) => (fs.existsSync(file) ? EffectString.trim(fs.readFileSync(file, 'utf8')) : ''),
    }),
  );

/** Where Jev is reached and as whom: the API key the TypeSafe console issued, and the model alias to ask. */
export interface JevConfig {
  /** Read at each request, so a key put in place reaches a running service. */
  readonly apiKey: () => string;
  readonly model: string;
}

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

class JevImpl implements IJev {
  constructor(private readonly client: HttpClient.HttpClient, private readonly config: JevConfig) {}

  *ask<Q extends Readonly<Record<string, JevQuestion>>>(input: { readonly state: unknown; readonly questions: Q }): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable> {
    const apiKey = this.config.apiKey();
    if (EffectString.isEmpty(EffectString.trim(apiKey))) return yield* Effect.fail(new OutsideServiceUnavailable({ service: 'jev', reason: 'no authorized classifier binding' }));
    const body = { model: this.config.model, state: input.state, questions: wireQuestions(input.questions) };
    const request = pipe(
      HttpClientRequest.post(SYSTEM_ONE_URL),
      HttpClientRequest.bearerToken(apiKey),
      // Long context costs the same and lifts the 32k-per-question limit to 262k: a skill's sections fill a question.
      HttpClientRequest.setHeader('TypeSafe-Danger-Zone-Long-Context', 'true'),
      HttpClientRequest.bodyJsonUnsafe(body),
    );
    const failed = (reason: string) => new JevError({ reason });
    // Unreachable is an outside failure: no answer came.
    const response = yield* Effect.mapError(this.client.execute(request), (e) => new OutsideServiceUnavailable({ service: 'jev', reason: e.message }));
    if (response.status < 200 || response.status >= 300) {
      const text = yield* Effect.orElseSucceed(response.text, () => '');
      return yield* Effect.fail(jevRefused({ status: response.status, text }));
    }
    const decoded = yield* Effect.mapError(HttpClientResponse.schemaJson(Schema.Struct({ body: SystemOneResponse }))(response), (e) => failed(`unexpected response: ${e.message}`));
    const reply = decoded.body;
    const answers: Record<string, unknown> = {};
    for (const key of Object.keys(input.questions)) {
      const maybeAnswer = Object.hasOwn(reply.answers, key)
        ? Option.fromUndefinedOr(reply.answers[key])
        : Option.none<typeof Answer.Type>();
      if (Option.isNone(maybeAnswer)) return yield* Effect.fail(new JevError({ reason: `no answer for question ${key}` }));
      const a = maybeAnswer.value;
      answers[key] = a.type === 'noul' ? a.noul : { choice: a.choice, confidence: a.confidence, probabilities: a.probabilities };
    }
    return {
      answers: answers as JevAnswers<Q>['answers'],
      model: reply.model,
      inputTokens: reply.usage.input_tokens,
      outputTokens: reply.usage.output_tokens,
    };
  }
}

/**
 * TypeSafe first; where it cannot answer at all (`OutsideServiceUnavailable`: no credit, as from 2026-12-14, a 408, 429
 * or 5xx, unreachable, an unknown model), the same questions go to `fallback`. Any other failure of TypeSafe's stands.
 * Where the fallback cannot answer either, the failure names both reasons.
 */
class JevWithFallback implements IJev {
  constructor(private readonly typesafe: IJev, private readonly fallback: IJev) {}

  *ask<Q extends Readonly<Record<string, JevQuestion>>>(input: { readonly state: unknown; readonly questions: Q }): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable> {
    const { fallback } = this;
    return yield* Effect.catchTag(Effect.gen(() => this.typesafe.ask(input)), 'OutsideServiceUnavailable', (refused) => Effect.catchTag(
      Effect.gen(() => fallback.ask(input)),
      'OutsideServiceUnavailable',
      (alsoRefused) => Effect.fail(new OutsideServiceUnavailable({ service: 'jev', reason: `TypeSafe: ${refused.reason} / then ${alsoRefused.reason}` })),
    ));
  }
}

/** Jev on TypeSafe, with `fallback` answering where TypeSafe cannot (`JevWithFallback`); TypeSafe alone without one. */
export const JevLive = (config: JevConfig, fallback?: IJev) => pipe(
  Layer.effect(Jev, Effect.gen(function* () {
    const typesafe = new JevImpl(yield* HttpClient.HttpClient, config);
    const impl: IJev = Option.match(Option.fromUndefinedOr(fallback), {
      onNone: () => typesafe,
      onSome: (fb) => new JevWithFallback(typesafe, fb),
    });
    return impl;
  })),
  Layer.provide(FetchHttpClient.layer),
);
