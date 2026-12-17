/**
 * WHO IS TOLD, AND HOW: each T3 project's "Comment Router" thread. Where a delivery goes is decided in code
 * (`routing.ts`); how it gets there is a transport behind `ICommentRouterTransport`. The one there is today posts to
 * each Comment Router's webhook: a T3 webhook task bound to that thread.
 *
 * A delivery is posted again under the same id until T3 has answered for it, and the webhook's replay key, that id, drops
 * what it already has. The addresses are in a file of their own: whoever has one can wake the thread.
 */
import { Effect, pipe, Schema } from 'effect';
import { type HttpClient, HttpClientRequest } from 'effect/http';
import fs from 'node:fs';
import { routeOf, type Route } from './routing';
import { ServiceUnavailable, type Target } from './source/interface';
import type { WatchStoreError } from './store/interface';

const CALL_LIMIT = '30 seconds';

const Address = Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/));
const T3Settings = Schema.Struct({
  /** Each T3 project's Comment Router, by project id: the webhook of a task bound to that thread. */
  commentRouters: Schema.Record(Schema.String, Address),
});
export type T3Settings = typeof T3Settings.Type;

const SHAPE = '{"commentRouters": {"<T3 project id>": "<webhook of its Comment Router thread>"}}';

/** Where T3 is reached, or why it can't be told of anything. */
export const readT3Settings = (file: string): Effect.Effect<T3Settings, string> => Effect.gen(function* () {
  const text = yield* Effect.try({ try: () => fs.readFileSync(file, 'utf8'), catch: () => `${file} names no Comment Router: without one, nothing found could be answered` });
  return yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(T3Settings), { onExcessProperty: 'error' })(text), () => `${file} is not ${SHAPE}`);
});

export interface Delivery {
  readonly id: string;
  readonly target: Target;
  readonly message: string;
}

export interface Dispatch extends Delivery {
  /** Runs after routing and agent selection, immediately before the webhook request. */
  readonly beforeSend: Effect.Effect<void, WatchStoreError>;
}

export interface ITold {
  tell(delivery: Dispatch): Effect.fn.Return<void, ServiceUnavailable | WatchStoreError>;
}

/** Hands a delivery, with the route decided for it, to its project's Comment Router. */
export interface ICommentRouterTransport {
  send(input: { readonly delivery: Dispatch; readonly route: Route }): Effect.fn.Return<void, ServiceUnavailable | WatchStoreError>;
}

const unavailable = (reason: string) => new ServiceUnavailable({ service: 'T3', reason, plain: "T3 can't be told of it" });

/**
 * The webhook a Comment Router is woken by. Its body says where the delivery is for, so the thread does what it says and
 * decides nothing: `deliverTo` is `comment router` (answer it there) or `pull request` (pass it to the thread of `prUrl`,
 * launching one with `agent` for the first). `kind` stays `thread-prompt`, which the task's filter matches.
 */
export class CommentRouterWebhooks implements ICommentRouterTransport {
  constructor(private readonly input: {
    readonly settings: T3Settings;
    readonly client: HttpClient.HttpClient;
    /**
     * The providers of the configured inference subscriptions that may be tried now, in the configured order
     * (`writer/selection.ts`): read here, as each delivery is sent, so every delivery and every delivery sent again picks
     * the same way.
     */
    readonly availableAgents: () => Promise<ReadonlyArray<string>>;
  }) {}

  *send({ delivery, route }: { readonly delivery: Dispatch; readonly route: Route }): Effect.fn.Return<void, ServiceUnavailable | WatchStoreError> {
    const { settings, client, availableAgents } = this.input;
    const url = settings.commentRouters[route.project];
    if (typeof url !== 'string') return yield* Effect.fail(unavailable(`T3 project ${route.project} has no Comment Router in the settings`));
    const agents = yield* Effect.promise(() => availableAgents().catch(() => []));
    yield* delivery.beforeSend;
    const response = yield* pipe(
      client.execute(pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({
        kind: 'thread-prompt', deliveryId: delivery.id, message: delivery.message, projectId: route.project,
        deliverTo: route.thread.kind, prUrl: route.thread.kind === 'pull request' ? route.thread.url : '',
        // For a pull request's thread not there yet; one that is goes on with its own.
        agent: agents[0] ?? '',
      }))),
      // The address is never in the reason: whoever has it can wake the thread.
      Effect.mapError(() => unavailable(`the Comment Router of ${route.project} could not be reached`)),
      Effect.timeoutOrElse({ duration: CALL_LIMIT, orElse: () => Effect.fail(unavailable(`the Comment Router of ${route.project} gave no answer within ${CALL_LIMIT}`)) }),
    );
    if (response.status < 200 || response.status >= 300) return yield* Effect.fail(unavailable(`the Comment Router of ${route.project} answered HTTP ${response.status}`));
  }
}

/** T3 as the watch tells it: each delivery routed (`routing.ts`), then handed to its transport. */
export class T3 implements ITold {
  constructor(private readonly input: {
    readonly transport: ICommentRouterTransport;
    /** The T3 project the settings name for a watched repository, `owner/name` in lower case. */
    readonly projectOfRepository: (repository: string) => string | undefined;
  }) {}

  *tell(delivery: Dispatch): Effect.fn.Return<void, ServiceUnavailable | WatchStoreError> {
    const route = routeOf({ target: delivery.target, projectOfRepository: this.input.projectOfRepository });
    if ('unroutable' in route) return yield* Effect.fail(unavailable(route.unroutable));
    yield* this.input.transport.send({ delivery, route });
  }
}
