import { Effect, Option, Schema, pipe } from 'effect';
import { type HttpClient, HttpClientRequest } from 'effect/http';
import { randomUUID } from 'node:crypto';

export const EXPERIMENT = 'skill-sync-dispatch-v1';
export type Assignment = 'off' | 'native' | 't3';
export interface DispatchFlag {
  evaluate(): Effect.Effect<Assignment>;
}

const Evaluation = Schema.Struct({
  key: Schema.Literal(EXPERIMENT),
  value: Schema.Literals(['off', 'native', 't3']),
  reason: Schema.String,
});

/** flagd evaluates a fractional rollout on a fresh random key. No message, account or session identifiers leave the watch. */
export class OfrepDispatchFlag implements DispatchFlag {
  constructor(private readonly client: HttpClient.HttpClient, private readonly origin: string) {}

  evaluate(): Effect.Effect<Assignment> {
    const origin = URL.parse(this.origin);
    if (!origin || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
        (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))) {
      return Effect.succeed('off');
    }
    const request = HttpClientRequest.bodyJsonUnsafe(
      HttpClientRequest.post(`${origin.origin}/ofrep/v1/evaluate/flags/${EXPERIMENT}`),
      { context: { targetingKey: randomUUID() } },
    );
    return pipe(
      this.client.execute(request),
      Effect.flatMap((response) => Effect.gen(function* () {
        if (response.status !== 200) return 'off' as const;
        const result = Schema.decodeUnknownOption(Evaluation)(yield* response.json);
        if (Option.isNone(result) || ['DISABLED', 'ERROR'].includes(result.value.reason)) return 'off' as const;
        return result.value.value;
      })),
      Effect.timeout('2 seconds'),
      Effect.orElseSucceed(() => 'off' as const),
    );
  }
}
