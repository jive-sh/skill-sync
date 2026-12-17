/**
 * HAND OVER AGAIN: one run a comment that got no reply after it was handed over, on any source (`tries.ts`): its newest request
 * for a draft has had none for the stall time and a minute more. While it has tries left, Hand over again prepares the next, a
 * delivery of its own with an id of its own, which Deliver comments tells as it tells any. After the last, Note no reply keeps
 * a short note for its conversation, which Post reply posts once. Which medium the comment is on, this workflow never asks.
 */
import { A_STEP_FAILS, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Schema } from 'effect';
import { deliveryMessage } from '../message';
import { asAgents } from '../protocol';
import type { ICommentStore } from '../store/interface';
import { NO_REPLY_NOTE, TRIES } from '../tries';
import { DELIVER_WORKFLOW } from './deliver';

export const HAND_OVER_WORKFLOW = 'Hand over again';

const Picked = Schema.Option(Schema.Struct({ key: Schema.String, tries: Schema.Finite }));
const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean });
const NO_LONGER_OPEN = 'nothing: a reply came, or it is no longer open';

export const defineHandOverAgain = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly store: ICommentStore;
  readonly tag: string;
  /** Unix seconds. */
  readonly now: () => number;
  readonly rests: (item: string) => void;
}) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const { store, tag, now } = deps;
  const at = import.meta.path;

  const PICK = defineStep({
    name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the queue of comments whose last try got no reply, with how many tries it has had.',
    success: Picked, subject: (picked) => Option.getOrNull(Option.map(picked, (p) => p.key)),
  });
  const AGAIN = defineStep({
    name: 'Hand over again', runs: 'deterministic', at, description: `Prepares the next of the comment's ${TRIES} tries: a delivery of its own, which Deliver comments tells like any.`,
    success: Schema.String, reason: (result) => result,
  });
  const NOTE = defineStep({
    name: 'Note no reply', runs: 'deterministic', at, description: `After the last of ${TRIES} tries, keeps a short note for the comment's conversation saying that no agent replied, which Post reply posts once.`,
    success: Schema.String, reason: (result) => result,
  });

  const pick = (run: string) => Effect.gen(function* () {
    const key = (yield* queueNow({ workflow: HAND_OVER_WORKFLOW, run }))[0]?.ref.item;
    if (key === undefined) return Option.none();
    return Option.map(yield* store.openComment(key), (open) => ({ key, tries: open.tries }));
  });

  const handOver = (input: { readonly key: string; readonly next: number }) => Effect.gen(function* () {
    const open = yield* store.openComment(input.key);
    if (Option.isNone(open)) return NO_LONGER_OPEN;
    const message = deliveryMessage({ events: [{ ...open.value.event, retry: { try: input.next, of: TRIES } }], sentBack: [], tag });
    const prepared = yield* store.handOverAgain({ key: input.key, try: input.next, message, at: now() });
    return Option.isSome(prepared) ? `try ${input.next} of ${TRIES} prepared as delivery ${prepared.value}` : 'nothing: it is no longer due';
  });

  const note = (key: string) => Effect.gen(function* () {
    const open = yield* store.openComment(key);
    if (Option.isNone(open)) return NO_LONGER_OPEN;
    const noted = yield* store.noteNoReply({ key, text: asAgents({ text: NO_REPLY_NOTE, opening: open.value.event.opening, tag }), at: now() });
    return Option.isSome(noted) ? `no reply after ${TRIES} tries: the note is kept as post ${noted.value}` : 'nothing: it is no longer due';
  });

  const workflow = defineWorkflow<typeof Outcome.Type>({
    at, item: 'comment', finishedWord: 'followed up',
    description: `Hands each comment that got no reply over again, up to ${TRIES} tries in all, then says in its conversation that no agent replied.`,
    steps: () => [PICK, AGAIN, NOTE],
    fedBy: [DELIVER_WORKFLOW],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'comments with no reply', items: yield* store.toHandOverAgain(now()) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => (o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: o.finished }]),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'a try got no reply' },
      { from: PICK.name, to: AGAIN.name, when: `it has had fewer than ${TRIES} tries` },
      { from: PICK.name, to: NOTE.name, when: `it has had all ${TRIES}` },
      { from: PICK.name, to: RUN_ENDS, when: 'none left' },
      { from: AGAIN.name, to: RUN_ENDS, when: 'always' },
      { from: NOTE.name, to: RUN_ENDS, when: 'always' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })(HAND_OVER_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Outcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing to hand over again', finished: false };
    const { key, tries } = picked.value;
    const rest = () => Effect.sync(() => deps.rests(key));
    const outcome = tries < TRIES
      ? yield* Effect.tapCause(AGAIN.run(handOver({ key, next: tries + 1 })), rest)
      : yield* Effect.tapCause(NOTE.run(note(key)), rest);
    return { item: key, outcome, finished: true };
  }));

  return { workflow, layer };
};
