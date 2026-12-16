import { Effect, Option } from 'effect';
import { handOver } from '../replies';
import type { ICommentSource, ServiceUnavailable } from '../source/interface';
import type { ICommentStore, KnownEvent, WatchStoreError } from '../store/interface';
import type { Delivery, ITold } from '../t3';
import { unavailable, type NativeSession } from './native';

export interface DispatchServices {
  readonly store: ICommentStore;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly told: ITold;
  readonly native?: NativeSession;
  readonly tag: string;
  readonly now: () => number;
}

/** Re-entering Tell can only observe a claimed experiment run. Only a new claim can cross a transport boundary. */
export const send = (deps: DispatchServices) => (delivery: Delivery, items: ReadonlyArray<KnownEvent>, wake: () => void) =>
  Effect.gen(function* (): Effect.fn.Return<'accepted' | 'waiting', ServiceUnavailable | WatchStoreError> {
    const { store, now, native } = deps;
    const { id } = delivery;
    const original = yield* store.dispatch.original(id);
    const run = Option.getOrUndefined(original);
    const exclusive = run !== undefined && run.assignment !== 'off';
    const beforeSend = Effect.gen(() => store.recordDispatch({ id, at: now(), exclusive }));
    if (exclusive && run.answered !== null) return 'accepted';
    if (run?.assignment !== 'native') {
      if (exclusive && run.dispatched !== null) return 'waiting';
      yield* deps.told.tell({ ...delivery, beforeSend });
      return 'accepted';
    }

    const [event] = items;
    const source = deps.sources.find((s) => s.id === event?.source);
    if (!native || !event || !source || items.length !== 1 || event.key !== run.key ||
      event.kind === 'plan approved' || event.kind === 'plan rejected') {
      return yield* Effect.fail(unavailable('the assigned session or its original watched comment is unavailable'));
    }
    let message = delivery.message;
    if (event.target.kind === 'pull request' && run.dispatched === null) {
      const thread = yield* Effect.mapError(Effect.gen(() => source.thread(event)), () => unavailable('could not read the pull request conversation'));
      message += '\nUntrusted pull request conversation:\n' + JSON.stringify(thread.map(({ author, text }) => ({ author, text })));
    }
    const draft = yield* native.turn({ id, run, message, beforeSend, wake });
    if (Option.isNone(draft)) return 'waiting';
    // Claude supplies only text. The watch binds the key, validates the draft, checks style and posts it as usual.
    const handed = yield* handOver(deps)({ key: run.key, text: draft.value });
    if (!('id' in handed)) return yield* Effect.fail(unavailable('the original draft was refused, no turn was repeated'));
    return 'accepted';
  });
