/** Each run checks one missing response. Deliver comments owns retries of the resulting request. */
import { DELIVER_WORKFLOW, REMIND_WORKFLOW } from './names';
import { activity, enqueue, onEvent, timer } from '../../workflow-activity';
import { A_STEP_FAILS, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { REMINDER_INTERVAL_SECONDS } from '../store/reminders';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore } from '../store/interface';

export { REMIND_WORKFLOW };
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
    const prompt = yield* store.remind({ key, now: now(), tag: Option.some(tag), sources });
    if (Option.isNone(prompt)) {
      deps.rests(key);
      return 'no longer due or waiting for an earlier delivery';
    }
    deps.wake(prompt.value.target);
    return `requested in ${prompt.value.delivery}`;
  });

  const workflow = defineWorkflow<typeof Outcome.Type>({
    at, item: 'comment', finishedWord: 'requested',
    description: 'Requests an immediate correction for a rejected draft or a missing report found in a thread. Follows up every ten minutes during silence.',
    steps: () => [
      activity({ step: PICK, inputs: [timer(`After ${REMINDER_INTERVAL_SECONDS / 60} minutes of silence`), onEvent('discussion', 'draft rejected', 'missing report')], question: 'Is a reply overdue?' }),
      activity({ step: ASK, effects: [enqueue(DELIVER_WORKFLOW)] }),
    ],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'missing replies', items: yield* store.remindersDue(now(), sources) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => Option.match(Option.fromNullOr(o.item), {
      onNone: () => [],
      onSome: (subject) => [{ subject, outcome: o.outcome, finished: true }],
    }),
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
    const picked = yield* PICK.run(Effect.map(
      queueNow({ workflow: REMIND_WORKFLOW, run }),
      (queue) => Option.flatMap(EffectArray.head(queue), (entry) => Option.fromNullishOr(entry.ref.item)),
    ));
    if (Option.isNone(picked)) return { item: Option.getOrNull(Option.none<string>()), outcome: 'nothing due' };
    const key = picked.value;
    const outcome = yield* Effect.tapCause(ASK.run(ask(key)), () => Effect.sync(() => deps.rests(key)));
    return { item: key, outcome };
  }));
  return { workflow, layer };
};
