/** Each run checks one missing response. Deliver comments owns retries of the resulting request. */
import { A_STEP_FAILS, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Schema } from 'effect';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore } from '../store/interface';

export const REMIND_WORKFLOW = 'Request missing replies';
const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String });

export const defineRemind = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  readonly tag: string;
  readonly now: () => number;
  readonly wake: (target: string) => void;
  readonly rests: (item: string) => void;
}) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const { store, sources, now, tag } = deps;
  const at = import.meta.path;
  const PICK = defineStep({
    name: 'Pick', runs: 'deterministic', at, description: 'Selects one comment still waiting for an answer or worker report.',
    success: Schema.Option(Schema.String), subject: (key) => Option.getOrNull(key),
  });
  const ASK = defineStep({
    name: 'Ask again', runs: 'deterministic', at, description: 'Rechecks the watch and latest response, then queues one request for the original owner.',
    success: Schema.String, reason: (outcome) => outcome,
  });

  const ask = (key: string) => Effect.gen(function* () {
    const found = yield* store.event(key);
    if (Option.isNone(found)) return 'comment no longer available';
    const event = found.value;
    const source = sources.find((s) => s.id === event.source);
    if (!source || source.acceptsReminder?.(event) === false) {
      deps.rests(key);
      return 'outside the current watch';
    }
    const prompt = yield* store.remind({ key, now: now(), tag });
    if (Option.isNone(prompt)) {
      deps.rests(key);
      return 'no longer due or waiting for an earlier delivery';
    }
    deps.wake(prompt.value.target);
    return `requested in ${prompt.value.delivery}`;
  });

  const workflow = defineWorkflow<typeof Outcome.Type>({
    at, item: 'comment', finishedWord: 'requested',
    description: 'Requests a missing reply or worker report every ten minutes until the owner responds.',
    steps: () => [PICK, ASK],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'missing replies', items: yield* store.remindersDue(now(), sources.map((s) => s.id)) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: true }],
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'a reply is overdue' },
      { from: PICK.name, to: RUN_ENDS, when: 'nothing due' },
      { from: PICK.name, to: ASK.name, when: 'a comment was picked' },
      { from: ASK.name, to: RUN_ENDS, when: 'queued or no longer due' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'retry on the next turn' },
    ],
  })(REMIND_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Outcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(Effect.map(queueNow({ workflow: REMIND_WORKFLOW, run }), (queue) => Option.fromNullishOr(queue[0]?.ref.item)));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing due' };
    const key = picked.value;
    const outcome = yield* Effect.tapCause(ASK.run(ask(key)), () => Effect.sync(() => deps.rests(key)));
    return { item: key, outcome };
  }));
  return { workflow, layer };
};
