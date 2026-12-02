/**
 * WHO IS TOLD, AND HOW: T3, by webhook. A T3 webhook task wakes the one thread it is bound to, so a delivery goes to the
 * project's own webhook where there is one, and otherwise to the router's, whose thread passes it on: to the pull request's
 * thread, launching it for the first, or to the project's command thread.
 *
 * A delivery is posted again under the same id until T3 has answered for it, and the webhook's replay key, that id, drops
 * what it already has. The addresses are in a file of their own: whoever has one can wake the thread.
 */
import { Effect, pipe, Schema } from 'effect';
import { type HttpClient, HttpClientRequest } from 'effect/http';
import fs from 'node:fs';
import { ServiceUnavailable, type Target } from './source/interface';

const CALL_LIMIT = '30 seconds';

const Address = Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/));
const T3Settings = Schema.Struct({
  /** The webhook of the thread that passes a delivery on. */
  router: Address,
  /** The webhook of a project's command thread, by project id, for one that needs no passing on. */
  projects: Schema.optionalKey(Schema.Record(Schema.String, Address)),
});
export type T3Settings = typeof T3Settings.Type;

/** Where T3 is reached, or why it can't be told of anything. */
export const readT3Settings = (file: string): Effect.Effect<T3Settings, string> => Effect.gen(function* () {
  const text = yield* Effect.try({ try: () => fs.readFileSync(file, 'utf8'), catch: () => `${file} names no T3 webhook: without one, nothing found could be answered` });
  return yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(T3Settings), { onExcessProperty: 'error' })(text), () => `${file} is not {"router": "<webhook address>", "projects": {"<project id>": "<webhook address>"}}`);
});

export interface Delivery {
  readonly id: string;
  readonly target: Target;
  readonly message: string;
}

export interface ITold {
  tell(delivery: Delivery): Effect.fn.Return<void, ServiceUnavailable>;
}

export class T3 implements ITold {
  constructor(private readonly input: {
    readonly settings: T3Settings;
    readonly client: HttpClient.HttpClient;
    /** The agent tools that can work on this machine now, the first choice first (`writer/selection.ts`). */
    readonly availableAgents: () => Promise<ReadonlyArray<string>>;
  }) {}

  *tell(delivery: Delivery): Effect.fn.Return<void, ServiceUnavailable> {
    const { settings, client, availableAgents } = this.input;
    const { target } = delivery;
    const url = (target.kind === 'project' ? settings.projects?.[target.id] : undefined) ?? settings.router;
    const agents = yield* Effect.promise(() => availableAgents().catch(() => []));
    const failed = (reason: string) => new ServiceUnavailable({ service: 'T3', reason, plain: "T3 can't be told of it" });
    const response = yield* pipe(
      client.execute(pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({
        kind: 'thread-prompt', deliveryId: delivery.id, message: delivery.message,
        prUrl: target.kind === 'pull request' ? target.url : '', projectId: target.kind === 'project' ? target.id : '',
        // For a thread not there yet; one that is goes on with its own.
        agent: agents[0] ?? '',
      }))),
      // The address is never in the reason: whoever has it can wake the thread.
      Effect.mapError(() => failed('its webhook could not be reached')),
      Effect.timeoutOrElse({ duration: CALL_LIMIT, orElse: () => Effect.fail(failed(`its webhook gave no answer within ${CALL_LIMIT}`)) }),
    );
    if (response.status < 200 || response.status >= 300) return yield* Effect.fail(failed(`its webhook answered HTTP ${response.status}`));
  }
}
