import { Effect, Option } from 'effect';
import type { ICommentSource } from './source/interface';
import type { ICommentStore } from './store/interface';
import { slackChannelOf } from './dispatch/conversation';

/** The public delivery reference is not a credential. Only an active initial dispatch can supply its original approval. */
export async function authorizedOrigin(store: ICommentStore, sources: readonly ICommentSource[], approval: string) {
  const held = () => Effect.gen(function* () {
    const maybeRun = yield* store.dispatch.original(approval);
    if (Option.isNone(maybeRun)) return;
    const run = maybeRun.value;
    if (run.dispatched === null || run.answered !== null || run.reminder || !run.assignment.startsWith('slack:')) return;
    const delivery = yield* store.untold(run.queue);
    if (Option.isNone(delivery) || delivery.value.id !== approval) return;
    const items = yield* store.deliveryEvents(approval);
    const [event] = items;
    if (items.length !== 1 || !event || event.withdrawn || event.key !== run.key || event.kind !== 'plan approved' ||
        (yield* store.dispatch.assignmentFor(event.key)) !== run.assignment) return;
    const original = yield* store.undelivered(run.queue, approval);
    if (original.length !== 1 || original[0]?.event.key !== run.key || original[0].event.ref !== event.ref ||
        !original[0].event.text.trim() || (yield* store.sentBack(run.queue, approval)).length) return;
    const channel = slackChannelOf(event.ref);
    return channel ? { event, channel, assignment: run.assignment } : undefined;
  });
  return Effect.runPromise(Effect.gen(function* () {
    const before = yield* held();
    if (!before) return;
    const source = sources.find(s => s.id === before.event.source);
    if (!source?.authorize) return;
    yield* source.authorize(before.event);
    const after = yield* held();
    if (after?.event.key !== before.event.key || after.assignment !== before.assignment) return;
    return { url: after.event.url, channel: after.channel, assignment: after.assignment };
  }).pipe(Effect.orElseSucceed(() => undefined)));
}
