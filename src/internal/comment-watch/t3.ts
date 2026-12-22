/** WHO IS TOLD OF A COMMENT: its T3 project's "Comment Router" thread (`../comment-router.ts`). Where a delivery goes is decided in code (`routing.ts`). */
import { Effect } from 'effect';
import { t3Unavailable, type ICommentRouterTransport, type RoutedMessage } from '../comment-router';
import { routeOf } from './routing';
import type { ServiceUnavailable, Target } from './source/interface';
import type { WatchStoreError } from './store/interface';

export interface Delivery {
  readonly id: string;
  readonly target: Target;
  readonly message: string;
}

export interface Dispatch extends Delivery, RoutedMessage<WatchStoreError> {}

export interface ITold {
  tell(delivery: Dispatch): Effect.fn.Return<void, ServiceUnavailable | WatchStoreError>;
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
    if ('unroutable' in route) return yield* Effect.fail(t3Unavailable(route.unroutable));
    yield* this.input.transport.send({ delivery, route });
  }
}
