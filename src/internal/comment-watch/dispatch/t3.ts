import { type Effect, Option } from 'effect';
import type { ServiceUnavailable } from '../source/interface';
import type { WatchStoreError } from '../store/interface';
import type { ITold } from '../t3';
import { Dispatched, type DispatchTurn, type IDispatcher } from './interface';

/**
 * Hands a delivery to its project's T3 Comment Router (`t3.ts`), whose thread replies through `skill-sync reply`. Outside
 * the experiment a delivery is sent again under the same replay ID until T3 takes it. An experiment turn is claimed once:
 * after an ambiguous webhook failure it waits for a draft on the original comment instead of sending again.
 */
export class T3Dispatcher implements IDispatcher {
  constructor(private readonly told: ITold) {}

  *dispatch({ delivery, run, exclusive, beforeSend }: DispatchTurn): Effect.fn.Return<Dispatched, ServiceUnavailable | WatchStoreError> {
    if (exclusive && Option.isSome(run) && run.value.dispatched !== null) return Dispatched.Waiting();
    yield* this.told.tell({ ...delivery, beforeSend });
    return Dispatched.Accepted();
  }

  release() {}
}
