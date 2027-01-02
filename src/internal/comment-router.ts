/**
 * EACH T3 PROJECT'S "COMMENT ROUTER" THREAD, AND HOW A MESSAGE REACHES IT. The transport there is today posts to each Comment
 * Router's webhook: a T3 webhook task bound to that thread, whose prompt is `docs/comment-router.txt`. The Comment Router answers
 * nothing itself: it hands each conversation to the topical thread that owns it, or the message to its pull request's thread.
 *
 * A delivery is posted again under the same id until T3 has answered for it, and the webhook's replay key, that id, drops
 * what it already has. The addresses are in a file of their own: whoever has one can wake the thread.
 */
import { Array as EffectArray, Effect, Option, pipe, Predicate, Schema } from 'effect';
import { type HttpClient, HttpClientRequest } from 'effect/http';
import fs from 'node:fs';
import path from 'node:path';
import { ServiceUnavailable } from './service-failures';

const CALL_LIMIT = '30 seconds';

/** Webhook addresses, each its own credential, apart from the settings. */
export const t3File = (home: string) => path.join(home, '.jive', 'comment-watch-t3.json');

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

/** The thread a delivery is for, in its project. */
export type RouteThread = { readonly kind: 'comment router' } | { readonly kind: 'pull request'; readonly url: string };

/** A delivery's project, and the thread there it is for. */
export interface Route {
  readonly project: string;
  readonly thread: RouteThread;
}

export interface RoutedMessage<E> {
  readonly id: string;
  readonly message: string;
  /** Runs after routing and agent selection, immediately before the webhook request. */
  readonly beforeSend: Effect.Effect<void, E>;
}

/** Hands a delivery, with the route decided for it, to its project's Comment Router. */
export interface ICommentRouterTransport {
  send<E>(input: { readonly delivery: RoutedMessage<E>; readonly route: Route }): Effect.fn.Return<void, ServiceUnavailable | E>;
}

export const t3Unavailable = (reason: string) => new ServiceUnavailable({ service: 'T3', reason, plain: "T3 can't be told of it" });

/**
 * The webhook a Comment Router is woken by, with the body `docs/comment-router.txt` fills its fields from. The body says
 * which way the delivery goes: `deliverTo` is `comment router` (forward each conversation to the existing topical thread
 * that owns it, which answers) or `pull request` (pass it to the thread of `prUrl`, launching one with `agent` for the
 * first). `kind` stays `thread-prompt`, which the task's filter matches.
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

  *send<E>({ delivery, route }: { readonly delivery: RoutedMessage<E>; readonly route: Route }): Effect.fn.Return<void, ServiceUnavailable | E> {
    const { settings, client, availableAgents } = this.input;
    const maybeUrl = Option.filter(
      Object.prototype.hasOwnProperty.call(settings.commentRouters, route.project)
        ? Option.fromUndefinedOr(settings.commentRouters[route.project])
        : Option.none(),
      Predicate.isString,
    );
    if (Option.isNone(maybeUrl)) return yield* Effect.fail(t3Unavailable(`T3 project ${route.project} has no Comment Router in the settings`));
    const url = maybeUrl.value;
    const agents = yield* Effect.promise(() => availableAgents().catch(() => []));
    yield* delivery.beforeSend;
    const response = yield* pipe(
      client.execute(pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({
        kind: 'thread-prompt', deliveryId: delivery.id, message: delivery.message, projectId: route.project,
        deliverTo: route.thread.kind, prUrl: route.thread.kind === 'pull request' ? route.thread.url : '',
        // For a pull request's thread not there yet; one that is goes on with its own.
        agent: Option.getOrElse(EffectArray.head(agents), () => ''),
      }))),
      // The address is never in the reason: whoever has it can wake the thread.
      Effect.mapError(() => t3Unavailable(`the Comment Router of ${route.project} could not be reached`)),
      Effect.timeoutOrElse({ duration: CALL_LIMIT, orElse: () => Effect.fail(t3Unavailable(`the Comment Router of ${route.project} gave no answer within ${CALL_LIMIT}`)) }),
    );
    if (response.status < 200 || response.status >= 300) return yield* Effect.fail(t3Unavailable(`the Comment Router of ${route.project} answered HTTP ${response.status}`));
  }
}
