/**
 * ASK FOR PROGRESS: while an approved plan's worker turn runs, one check-in each hour in the plan's conversation, counted
 * from the turn's start or its last check-in, until the turn ends (`../progress.ts`). One run a plan that is due, in code:
 *
 *   Ask        the hour is up: a request goes to the plan's owning parent, the one thread that can read the worker's state,
 *              told through Deliver comments as a recovery is. The parent answers with `skill-sync reply`, a worker report
 *              with "progress" (`worker.ts`), and Post reply checks and posts it as the hour's check-in.
 *   Fall back  no report came within the report window: the hour's check-in says the parent gave no update instead.
 *
 * Its queue is its trigger: a run starts whenever a plan is due, at the watch's next turn. Nothing here asks which medium a
 * plan is on: each source posts the check-in with its own `reply`, as it posts any reply, and a place no longer watched, or a
 * source that no longer allows the plan, gets no more requests.
 */
import { DELIVER_WORKFLOW, POST_WORKFLOW, PROGRESS_WORKFLOW } from './names';
import { activity, enqueue, timer } from '../../workflow-activity';
import { A_STEP_FAILS, OutsideServiceUnavailable, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import { PROGRESS_EVERY_SECONDS, PROGRESS_REPORT_WITHIN_SECONDS } from '../progress';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore } from '../store/interface';

export { PROGRESS_WORKFLOW };

const Due = Schema.Struct({ key: Schema.String, due: Schema.Literals(['ask', 'fall back']) });
const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String });

export const defineProgress = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  readonly tag: string;
  /** Unix seconds. */
  readonly now: () => number;
  /** A delivery waits for this target: Deliver comments can tell it now. */
  readonly wake: (target: string) => void;
  /** A plan could not be done now: it rests until the next turn, so a service that is down is not asked again at once. */
  readonly rests: (item: string) => void;
}) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const { store, now } = deps;
  const at = import.meta.path;
  const window = `${PROGRESS_REPORT_WITHIN_SECONDS / 60} minutes`;

  const PICK = defineStep({
    name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the queue of plans due their hourly check-in, and what is due: a request, or the check-in for a parent that gave no update.',
    success: Schema.Option(Due), subject: (o) => Option.getOrNull(Option.map(o, (d) => d.key)),
  });
  const ASK = defineStep({
    name: 'Ask', runs: 'deterministic', at,
    description: "Asks the plan's owning parent for the hour's progress report, through Deliver comments, once its place is still watched and the plan still allowed.",
    success: Schema.String, reason: (outcome) => outcome,
  });
  const FALL_BACK = defineStep({
    name: 'Fall back', runs: 'deterministic', at,
    description: `Keeps the check-in that says the parent gave no update, where no report came within ${window} of the request.`,
    success: Schema.String, reason: (outcome) => outcome,
  });

  const pick = (run: string) => Effect.gen(function* () {
    const maybeHead = Option.flatMap(EffectArray.head(yield* queueNow({ workflow: PROGRESS_WORKFLOW, run })), (entry) => Option.fromNullishOr(entry.ref.item));
    if (Option.isNone(maybeHead)) return Option.none();
    const head = maybeHead.value;
    const due = yield* store.progress.due({ key: head, now: now() });
    return Option.map(due, (d) => ({ key: head, due: d.due }));
  });

  /** Why a plan's place no longer takes its check-ins, read from the source again now; none where it does. */
  const stale = (key: string) => Effect.gen(function* () {
    const found = yield* store.event(key);
    if (Option.isNone(found)) return Option.some(`${key} is no comment this machine was told of`);
    const event = found.value;
    const maybeSource = EffectArray.findFirst(deps.sources, (s) => s.id === event.source);
    if (Option.isNone(maybeSource)) return Option.some(`this machine no longer watches ${event.url}`);
    const source = maybeSource.value;
    const maybeAuthorize = Option.fromUndefinedOr(source.authorize);
    if (Option.isNone(maybeAuthorize)) return Option.none();
    const allowed = yield* Effect.result(Effect.gen(() => maybeAuthorize.value.call(source, event)));
    if (Result.isSuccess(allowed)) return Option.none();
    // One the service refuses is never asked again; one it cannot answer now is, from this step.
    if (allowed.failure._tag === 'Refused') return Option.some(allowed.failure.plain);
    return yield* Effect.fail(new OutsideServiceUnavailable({ service: allowed.failure.service, reason: allowed.failure.reason }));
  });

  // Each step reads the records again inside its own transaction, even on replay: a stored Pick decides nothing.
  const ask = (key: string) => Effect.gen(function* () {
    const due = yield* store.progress.due({ key, now: now() });
    if (Option.isNone(due) || due.value.due !== 'ask') return 'not due any more';
    const why = yield* stale(key);
    if (Option.isSome(why)) {
      yield* store.progress.stop({ key, attempt: due.value.attempt, now: now() });
      return `not asked, and not again for this attempt: ${why.value}`;
    }
    const asked = yield* store.askForProgress({ key, now: now() });
    if (Option.isNone(asked)) return 'not due any more';
    deps.wake(asked.value.target);
    return `asked the owning parent, in ${asked.value.delivery}`;
  });

  const fallBack = (key: string) => Effect.map(Effect.gen(() => store.fallBackProgress({ key, tag: deps.tag, now: now() })), (kept) => Option.match(kept, {
    onNone: () => 'not needed: a report, or the end of the work, came first',
    onSome: (post) => `no report came within ${window}: kept the check-in that says the parent gave no update, ${post}`,
  }));

  const workflow = defineWorkflow<typeof Outcome.Type>({
    at, item: 'approved plan', finishedWord: 'updated',
    description: `Asks the owning parent of each approved plan whose worker runs for a check-in ${PROGRESS_EVERY_SECONDS / 60} minutes after its worker turn starts or its last one, and says so where the parent gives no update, until the turn ends.`,
    steps: () => [
      activity({ step: PICK, inputs: [timer(`Every ${PROGRESS_EVERY_SECONDS / 60} minutes while work runs, then after ${window} without an update`)], question: 'Which check-in is due?' }),
      activity({ step: ASK, effects: [enqueue(DELIVER_WORKFLOW)] }),
      activity({ step: FALL_BACK, effects: [enqueue(POST_WORKFLOW)] }),
    ],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'plans due a check-in', items: yield* store.progress.pending(now()) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => Option.match(Option.fromNullOr(o.item), {
      onNone: () => [],
      onSome: (subject) => [{ subject, outcome: o.outcome, finished: true }],
    }),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'a plan is due its hourly check-in' },
      { from: PICK.name, to: RUN_ENDS, when: 'nothing due' },
      { from: PICK.name, to: ASK.name, when: 'an hour since its worker turn started or its last check-in' },
      { from: PICK.name, to: FALL_BACK.name, when: `its request had no report within ${window}` },
      { from: ASK.name, to: RUN_ENDS, when: 'asked, or its place no longer watched' },
      { from: FALL_BACK.name, to: RUN_ENDS, when: 'kept, or a report came first' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'retried on the next turn' },
    ],
  })(PROGRESS_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Outcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    if (Option.isNone(picked)) return { item: Option.getOrNull(Option.none<string>()), outcome: 'nothing due' };
    const { key, due } = picked.value;
    const rest = () => Effect.sync(() => deps.rests(key));
    const outcome = due === 'ask' ? yield* Effect.tapCause(ASK.run(ask(key)), rest) : yield* Effect.tapCause(FALL_BACK.run(fallBack(key)), rest);
    return { item: key, outcome };
  }));

  return { workflow, layer };
};
