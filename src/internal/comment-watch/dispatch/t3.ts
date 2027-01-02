import { type Effect, Option } from 'effect';
import type { ServiceUnavailable } from '../source/interface';
import type { WatchStoreError } from '../store/interface';
import type { ITold } from '../t3';
import { Dispatched, type DispatchTurn, type IDispatcher } from './interface';

/**
 * Hands a delivery to its project's T3 Comment Router (`t3.ts`), which forwards it to the thread that owns it: the topical
 * thread of each conversation, or the pull request's thread. That thread replies through `skill-sync reply`.
 * A target queue retries under the webhook's replay ID. A dedicated conversation queue waits for the original draft
 * after an ambiguous webhook failure.
 */
export class T3Dispatcher implements IDispatcher {
  constructor(private readonly told: ITold) {}

  *dispatch({ delivery, run, exclusive, beforeSend }: DispatchTurn): Effect.fn.Return<Dispatched, ServiceUnavailable | WatchStoreError> {
    if (exclusive && Option.exists(run, (claimed) => Option.isSome(Option.fromNullOr(claimed.dispatched)))) return Dispatched.Waiting();
    yield* this.told.tell({ ...delivery, beforeSend });
    return Dispatched.Accepted();
  }

  release() {}
}
