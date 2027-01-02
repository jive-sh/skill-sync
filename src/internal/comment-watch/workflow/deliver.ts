/**
 * DELIVER COMMENTS: one run a target (a pull request's T3 thread, a project's command thread), in code. What was found for it
 * since goes as one message, with each draft Post reply's Check style sent back to it since. Code first posts the acknowledgement, which stays when the agent later
 * replies with its "Done in". An approval goes once its acknowledgement is there: one that could not be posted yet waits for it, and nothing
 * else does; one the place refused is recorded so, and is never delivered.
 *
 * T3 batches replay a delivery ID. Dedicated conversation queues have a durable claim
 * for each turn. A retry checks for the original result before the next turn can proceed.
 */
import { DELIVER_WORKFLOW, FIND_WORKFLOW, POST_WORKFLOW, PROGRESS_WORKFLOW, REMIND_WORKFLOW } from './names';
import { action, activity, enqueue, enqueued } from '../../workflow-activity';
import { describeFailure, OutsideServiceUnavailable, RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, pipe, Result, Schema } from 'effect';
import { deliveryMessage, type DeliveryEvent } from '../message';
import { isWorkerSource } from '../worker';
import { ACKNOWLEDGEMENT, acknowledgementText } from '../protocol';
import { isOrderKind, type SourceEvent } from '../source/interface';
import { release, send, type DispatchServices } from '../dispatch/send';
import { targetKey } from '../key';
import { answeredWhenSettled } from './find';
import { postOnce } from './post-once';

export { DELIVER_WORKFLOW };

const Prepared = Schema.Struct({ delivery: Schema.NullOr(Schema.String), events: Schema.Finite, sentBack: Schema.Finite, waiting: Schema.Array(Schema.String) });
const DeliverOutcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean });

export const defineDeliver = (deps: DispatchServices & {
  readonly platform: WorkflowPlatform<never>;
  readonly wake: (target: string) => void;
  /** A target could not be told now: it rests until the next turn, so a service that is down is not asked again at once. */
  readonly rests: (target: string) => void;
}) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const { store, tag, now } = deps;
  const at = import.meta.path;

  const PICK = defineStep({ name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the queue of targets with something to deliver.', success: Schema.Option(Schema.String), subject: (o) => Option.getOrNull(o) });
  const PREPARE = defineStep({ name: 'Prepare', runs: 'deterministic', at, description: 'Acknowledges each approval before delivery, and puts what the target has not been told, drafts sent back included, in one delivery.', success: Prepared, reason: (p) => [`${p.events} in the delivery`, ...(p.sentBack === 0 ? [] : [`${p.sentBack} sent back`]), ...p.waiting].join('; ') });
  const TELL = defineStep({ name: 'Tell', runs: 'deterministic', at, description: 'Answers each comment whose discussion was settled since it was found with the fixed reply instead of telling it, then dispatches once to the assigned agent or checks the original run.', success: Schema.String, reason: (id) => id === 'waiting' ? 'waiting for the original run' : `delivered ${id}` });

  const pick = (run: string) => Effect.map(
    queueNow({ workflow: DELIVER_WORKFLOW, run }),
    (queue) => Option.flatMap(EffectArray.head(queue), (entry) => Option.fromNullishOr(entry.ref.item)),
  );

  const acknowledged = (event: SourceEvent) => Effect.gen(function* () {
    const id = yield* store.addPost({ key: event.key, purpose: 'acknowledgement', text: acknowledgementText({ event, text: ACKNOWLEDGEMENT, tag }), at: now() });
    return yield* postOnce(deps)(id);
  });

  const prepare = (target: string) => Effect.gen(function* () {
    // One prepared before and not told is told first: what is in it is in no other.
    const before = yield* store.untold(target);
    if (Option.isSome(before)) return { delivery: before.value.id, events: 0, sentBack: 0, waiting: [] };
    const ready: DeliveryEvent[] = [];
    const waiting: string[] = [];
    for (const { event, source } of yield* store.undelivered(target)) {
      // Settled since it was found: the watch answers it itself, before an approval's start message could be posted.
      if (answeredWhenSettled(event.kind) && (yield* store.settlements.isInSettledDiscussion(event.key)) &&
          (yield* store.answerSettled({ event, delivery: Option.getOrNull(Option.none<string>()), tag, at: now() }))) { waiting.push('answered by the watch: its discussion is settled'); continue; }
      if (event.kind !== 'plan approved') { ready.push(event); continue; }
      const result = yield* Effect.result(acknowledged(event));
      if (Result.isSuccess(result) && (result.success.outcome === 'posted' || result.success.outcome === 'already there')) { ready.push(isWorkerSource(source) ? { ...event, workerSource: source } : event); continue; }
      // Refused, it is recorded with its post, and `undelivered` gives it no more.
      if (Result.isSuccess(result) && result.success.outcome === 'refused') waiting.push(`an approval is not delivered: its acknowledgement was refused: ${result.success.why}`);
      else waiting.push(`an approval waits for its acknowledgement: ${Result.isSuccess(result) ? result.success.why : describeFailure(result.failure)}`);
    }
    let sentBack = yield* store.sentBack(target);
    const maybeFirst = Option.orElse(
      Option.map(EffectArray.head(ready), (e) => e.target),
      () => Option.map(EffectArray.head(sentBack), (s) => s.event.target),
    );
    if (Option.isNone(maybeFirst)) return { delivery: Option.getOrNull(Option.none<string>()), events: 0, sentBack: 0, waiting };
    const first = maybeFirst.value;
    if (target !== targetKey(first)) {
      // A dedicated turn always belongs to exactly one comment or one explicitly requested redraft.
      if (sentBack.length > 0) { sentBack = sentBack.slice(0, 1); ready.length = 0; }
      else ready.splice(1);
    }
    // Tell builds a named verdict's prompt from the held plan or returned draft after authorization.
    const maybeEvent = Option.orElse(
      Option.map(EffectArray.head(ready), ({ kind, key }) => ({ kind, key })),
      () => Option.map(EffectArray.head(sentBack), ({ event: { kind, key } }) => ({ kind, key })),
    );
    const namedVerdict = Option.isSome(maybeEvent) && !isOrderKind(maybeEvent.value.kind) &&
      Option.exists(Option.fromUndefinedOr(yield* store.dispatch.assignmentFor(maybeEvent.value.key)), (assignment) => assignment.startsWith('slack:'));
    const message = namedVerdict ? '' : deliveryMessage({ events: ready, sentBack, tag });
    const delivery = yield* store.prepare({ queue: target, target: first, events: ready.map((e) => e.key), sentBack: sentBack.map((s) => s.post), message, at: now() });
    return { delivery: delivery.id, events: ready.length, sentBack: sentBack.length, waiting };
  });

  const tell = (target: string, preparedId: string) => Effect.gen(function* () {
    const delivery = yield* store.untold(target);
    if (Option.isNone(delivery)) return 'nothing: it was told';
    const { id } = delivery.value;
    if (id !== preparedId) return 'nothing: a later turn is queued';
    let { message } = delivery.value;
    // Check here, not only in Prepare: a saved delivery or a failed worker's recovery can outlive its watch.
    const items = yield* store.deliveryEvents(id);
    const stale = new Set<string>();
    for (const event of items) {
      // Its discussion was settled since it was found: no agent is told, and the watch answers it itself.
      if (answeredWhenSettled(event.kind) && (yield* store.settlements.isInSettledDiscussion(event.key))) {
        stale.add(event.key);
        yield* store.answerSettled({ event, delivery: id, tag, at: now() });
        continue;
      }
      const maybeSource = EffectArray.findFirst(deps.sources, (s) => s.id === event.source);
      // A restart can precede the first listing that shows the approval's place is still watched.
      if (event.kind === 'plan approved' &&
          Option.exists(maybeSource, (boundSource) =>
            Option.exists(Option.fromUndefinedOr(boundSource.awaitsListing), (fn) => fn.call(boundSource, event))) &&
          Option.exists(Option.fromUndefinedOr(yield* store.dispatch.assignmentFor(event.key)), (assignment) => assignment.startsWith('slack:'))) {
        return yield* Effect.fail(new OutsideServiceUnavailable({ service: event.source, reason: 'no read since the watch started shows that it still covers this approval' }));
      }
      if (event.source !== 'slack' && !event.source.startsWith('project:')) continue;
      const maybeAuthorize = Option.flatMap(maybeSource, (boundSource) =>
        Option.map(Option.fromUndefinedOr(boundSource.authorize), (authorize) => ({ boundSource, authorize })));
      if (event.withdrawn || Option.isNone(maybeAuthorize)) { stale.add(event.key); continue; }
      const { boundSource, authorize } = maybeAuthorize.value;
      const allowed = yield* Effect.result(Effect.gen(() => authorize.call(boundSource, event)));
      if (Result.isFailure(allowed)) {
        const error = allowed.failure;
        if (error._tag !== 'Refused') return yield* Effect.fail(new OutsideServiceUnavailable({ service: error.service, reason: error.reason }));
        stale.add(event.key);
      }
    }
    if (stale.size) {
      const whole = stale.size === items.length;
      yield* store.withdraw({ id, keys: [...stale], whole, at: now() });
      if (whole) return 'nothing: watch changed';
      // A lost webhook response may mean T3 has already accepted this batch. Keep its replay ID.
      const events = (yield* store.undelivered(target, id)).filter(({ event }) => !stale.has(event.key)).map(({ event, source }) =>
        event.kind === 'plan approved' && isWorkerSource(source) ? { ...event, workerSource: source } : event);
      const sentBack = (yield* store.sentBack(target, id)).filter((draft) => !stale.has(draft.event.key));
      message = deliveryMessage({ events, sentBack, tag });
    }
    if (yield* store.cancelObsoleteReminder({ id, now: now(), sources: deps.sources })) return 'nothing: this reminder is no longer due';
    const outcome = yield* pipe(
      send(deps)({ ...delivery.value, message }, items, () => deps.wake(target)),
      Effect.catchTag('ServiceUnavailable', (e) => Effect.fail(new OutsideServiceUnavailable({ service: e.service, reason: e.reason }))),
    );
    if (outcome === 'waiting') { deps.rests(target); return 'waiting'; }
    yield* store.recordTold({ id, at: now() });
    release(deps.routes, id);
    console.log(`[comment watch] delivered ${delivery.value.id}`);
    return delivery.value.id;
  });

  const workflow = defineWorkflow<typeof DeliverOutcome.Type>({
    at, item: 'target', finishedWord: 'told', description: 'Hands each conversation to its assigned agent and preserves the separate approval path.',
    steps: () => [
      activity({ step: PICK, inputs: [enqueued], question: 'Is a delivery waiting?' }),
      activity({ step: PREPARE, question: 'Can the agent be told?', effects: [action('discussion', 'post acknowledgement'), enqueue(POST_WORKFLOW)] }),
      activity({ step: TELL, effects: [action('agent', 'dispatch delivery'), enqueue(POST_WORKFLOW)] }),
    ],
    fedBy: [FIND_WORKFLOW, PROGRESS_WORKFLOW, REMIND_WORKFLOW],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () { return { lines: [{ label: 'targets to tell', items: yield* store.toDeliver() }], waits: [] }; }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => Option.match(Option.fromNullOr(o.item), {
      onNone: () => [],
      onSome: (subject) => [{ subject, outcome: o.outcome, finished: o.finished }],
    }),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'something was found' },
      { from: PICK.name, to: PREPARE.name, when: 'a target picked' },
      { from: PICK.name, to: RUN_ENDS, when: 'none left' },
      { from: PREPARE.name, to: TELL.name, when: 'there is a delivery' },
      { from: PREPARE.name, to: RUN_ENDS, when: 'everything waits for its acknowledgement' },
      { from: TELL.name, to: RUN_ENDS, when: 'always' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })(DELIVER_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: DeliverOutcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    if (Option.isNone(picked)) return { item: Option.getOrNull(Option.none<string>()), outcome: 'nothing to deliver', finished: false };
    const orRest = <A, R>(step: Effect.Effect<A, string, R>) => Effect.tapCause(step, () => Effect.sync(() => deps.rests(picked.value)));
    const prepared = yield* orRest(PREPARE.run(prepare(picked.value)));
    const maybeDelivery = Option.fromNullOr(prepared.delivery);
    if (Option.isNone(maybeDelivery)) {
      deps.rests(picked.value);
      // Not a failed try: what it waits for is tried again by the next run.
      return { item: picked.value, outcome: prepared.waiting.join('; '), finished: true };
    }
    const id = yield* orRest(TELL.run(tell(picked.value, maybeDelivery.value)));
    if (id === 'waiting') return { item: picked.value, outcome: 'waiting for the original run', finished: false };
    return { item: picked.value, outcome: `delivered ${id}`, finished: true };
  }));

  return { workflow, layer };
};
