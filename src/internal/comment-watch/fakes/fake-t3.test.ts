/** T3's webhooks: each delivery once by its replay key, whatever is posted again. */
import { ServiceUnavailable } from '../source/interface';
import type { Delivery, Dispatch, ITold } from '../t3';
import type { WatchStoreError } from '../store/interface';
import { Effect, Option } from 'effect';
import { DispatchExperiment, T3_VARIANT } from '../dispatch/experiment';

export const t3Only = new DispatchExperiment({ flags: { *variant() { return T3_VARIANT; } }, variants: new Set([T3_VARIANT]) });

export class FakeT3 implements ITold {
  /** What each thread was woken with, oldest first. */
  readonly woken: Delivery[] = [];
  /** Every post of a delivery, those dropped by its replay key among them. */
  readonly posts: Delivery[] = [];
  /** The next posts' faults: `lost` wakes the thread and loses the answer. */
  readonly faults: Array<'down' | 'lost'> = [];

  *tell({ beforeSend, ...delivery }: Dispatch): Effect.fn.Return<void, ServiceUnavailable | WatchStoreError> {
    const fault = this.faults.shift();
    const failed = new ServiceUnavailable({ service: 'T3', reason: 'no answer', plain: 'no answer' });
    if (fault === 'down') return yield* Effect.fail(failed);
    yield* beforeSend;
    this.posts.push(delivery);
    if (!this.woken.some((d) => d.id === delivery.id)) this.woken.push(delivery);
    if (fault === 'lost') return yield* Effect.fail(failed);
  }

  /** The comments' names in everything a thread was woken with, one for each time it was. */
  keys(): ReadonlyArray<string> { return this.woken.flatMap((d) => [...d.message.matchAll(/skill-sync reply ([0-9a-f]{24})/g)].map((m) => Option.getOrThrow(Option.fromUndefinedOr(m[1])))); }
}
