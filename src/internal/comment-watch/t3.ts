/** WHO IS TOLD OF A COMMENT IN T3: the "Comment Router" thread of the workflow's T3 project (`../comment-router.ts`), which forwards it to the thread that answers. Its project and destination are decided in code (`routing.ts`). */
import { Effect, Option } from 'effect';
import type { ICommentRouterTransport, RoutedMessage } from '../comment-router';
import { projectOfOption, routeOf } from './routing';
import { ServiceUnavailable, type Target } from './source/interface';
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
  constructor(private readonly input: { readonly transport: ICommentRouterTransport; readonly project: string | undefined }) {}

  *tell(delivery: Dispatch): Effect.fn.Return<void, ServiceUnavailable | WatchStoreError> {
    const { target } = delivery;
    const maybeProject = projectOfOption({ target, project: this.input.project });
    if (Option.isNone(maybeProject)) {
      const reason = 'the settings define no harness of kind "t3" for a conversation T3 already has';
      return yield* Effect.fail(new ServiceUnavailable({ service: 'T3', reason, plain: reason }));
    }
    yield* this.input.transport.send({ delivery, route: routeOf({ target, project: maybeProject.value }) });
  }
}
