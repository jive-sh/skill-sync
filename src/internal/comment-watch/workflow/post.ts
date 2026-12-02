/** POST REPLY: one run a post an agent handed over, in code: its reply in a conversation, or its edit of an acknowledgement (`post-once.ts`). */
import { RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Schema } from 'effect';
import type { ICommentSource } from '../source/interface';
import type { ICommentStore } from '../store/interface';
import { Made, postOnce } from './post-once';

export const POST_WORKFLOW = 'Post reply';

const PostOutcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean, blocked: Schema.NullOr(Schema.String) });

export const definePost = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  /** A post could not be made now: it rests until the next turn, so a service that is down is not asked again at once. */
  readonly rests: (post: string) => void;
  /** Unix seconds. */
  readonly now: () => number;
}) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const at = import.meta.path;

  const PICK = defineStep({ name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the queue of posts to make.', success: Schema.Option(Schema.String), subject: (o) => Option.getOrNull(o) });
  const POST = defineStep({ name: 'Post', runs: 'deterministic', at, description: "Makes the post in its comment's conversation, unless it is there already, and records it.", success: Made, reason: (p) => `${p.outcome}${p.why === '' ? '' : `: ${p.why}`}` });

  const pick = (run: string) => Effect.map(queueNow({ workflow: POST_WORKFLOW, run }), (queue) => Option.fromNullishOr(queue[0]?.ref.item));

  const workflow = defineWorkflow<typeof PostOutcome.Type>({
    at, item: 'post', finishedWord: 'posted', description: "Makes each post an agent hands over, once, in its comment's conversation.",
    steps: () => [PICK, POST],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'posts to make', items: yield* deps.store.toPost(deps.now()) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => (o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: o.finished, ...(o.blocked === null ? {} : { blocked: o.blocked }) }]),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'a post is handed over' },
      { from: PICK.name, to: POST.name, when: 'a post picked' },
      { from: PICK.name, to: RUN_ENDS, when: 'none left to make' },
      { from: POST.name, to: RUN_ENDS, when: 'always' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })(POST_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: PostOutcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing to post', finished: false, blocked: null };
    const made = yield* Effect.tapCause(POST.run(postOnce(deps)(picked.value)), () => Effect.sync(() => deps.rests(picked.value)));
    const finished = made.outcome === 'posted' || made.outcome === 'already there';
    return { item: picked.value, outcome: `${made.outcome}${made.why === '' ? '' : `: ${made.why}`}`, finished, blocked: made.outcome === 'refused' ? made.why : null };
  }));

  return { workflow, layer };
};
