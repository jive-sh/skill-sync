/**
 * POST REPLY: one run for each submitted draft. Check style counts title words, and sends back words that named no model,
 * before Jev judges the reply.
 * Deliver comments sends every failed draft and its reasons back to the thread that wrote it. The same draft keeps its
 * verdict, and each correction gets its own check. Only a passing reply is posted in the conversation (`post-once.ts`).
 * After a confirmed reply the watch clears its receipt and any platform notices. Find reconciles failed cleanup.
 * The same checks apply to check-ins and Blocked posts written by the owning parent. The watch posts its own fixed
 * acknowledgements, fallback check-ins and replies to comments in settled discussions without Jev. No reply, update or
 * missing reply notice is posted in a discussion settled before it was first tried: the agent's command is told why.
 */
import { jev } from 'skill-sync-managed-runtime/activity';
import { DELIVER_WORKFLOW, POST_WORKFLOW, TITLE_WORKFLOW } from './names';
import { action, activity, enqueue, enqueued } from '../../workflow-activity';
import { OutsideServiceUnavailable, RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, pipe, Result, Schema } from 'effect';
import type { IJev } from '../../jev/interface';
import { afterOpening } from '../protocol';
import { authorizeHarnessResult, IN_SETTLED_DISCUSSION } from '../replies';
import { isOrderKind, type ICommentSource, type SourceFailure } from '../source/interface';
import type { ICommentStore, Style } from '../store/interface';
import { judgeStyle, MODEL_MISSING_FAILURE, titleLengthFailure } from '../style';
import { Made, postOnce } from './post-once';

export { POST_WORKFLOW };

/** The posts for an agent's work: none of them is made in a settled discussion. */
const AGENTS_WORK: ReadonlySet<string> = new Set(['reply', 'progress', 'delay']);

const NoticesRemoved = Schema.Struct({ removed: Schema.Finite, failed: Schema.Array(Schema.String) });
const PostOutcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean, blocked: Schema.NullOr(Schema.String) });
const Checked = Schema.Struct({
  verdict: Schema.Literals(['passes', 'sent back', 'not posted']),
  reasons: Schema.Array(Schema.String),
  /** What decided it: the model that answered, or an earlier run's record. */
  by: Schema.String,
});

export const definePost = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  readonly jev: IJev;
  /** A post could not be made now: it rests until the next turn, so a service that is down is not asked again at once. */
  readonly rests: (post: string) => void;
  /** Unix seconds. */
  readonly now: () => number;
}) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const { store, now } = deps;
  const at = import.meta.path;

  const PICK = defineStep({ name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the queue of posts to make.', success: Schema.Option(Schema.String), subject: (o) => Option.getOrNull(o) });
  const CHECK = defineStep({
    name: 'Check style', runs: 'classification', at,
    description: "Refuses a post for an agent's work in a settled discussion. Checks the length of any suggested title, and that the words named the model that wrote them, before Jev judges the reply. Sends every failing draft back with reasons.",
    success: Checked, reason: (c) => [c.verdict, ...c.reasons].join('; '),
  });
  const POST = defineStep({ name: 'Post', runs: 'deterministic', at, description: "Makes the post in its comment's conversation, unless it is there already, and records it.", success: Made, reason: (p) => `${p.outcome}${p.why === '' ? '' : `: ${p.why}`}` });
  const NOTICES = defineStep({
    name: 'Remove notices', runs: 'deterministic', at,
    description: "Clears 👀 after a confirmed reply and removes any automatic thread notices.",
    success: NoticesRemoved, reason: (r) => [`${r.removed} removed`, ...r.failed].join('; '),
  });

  const pick = (run: string) => Effect.map(
    queueNow({ workflow: POST_WORKFLOW, run }),
    (queue) => Option.flatMap(EffectArray.head(queue), (entry) => Option.fromNullishOr(entry.ref.item)),
  );

  /** Judges a reply once: a verdict recorded before stands, and one posted or refused already is not judged. */
  const check = (id: string) => Effect.gen(function* () {
    const post = yield* store.post({ id, now: now() });
    const maybeThereBefore = Option.fromNullOr(post.thereBefore);
    const maybeRefused = Option.fromNullOr(post.refused);
    const maybeFixed = Option.fromNullOr(post.fixed);
    const maybeStyle = Option.fromNullOr(post.style);
    const maybeOverlongTitleWords = Option.fromUndefinedOr(post.overlongTitleWords);
    // Nothing for an agent's work is posted in a settled discussion; one tried already is left to Post to find.
    if (AGENTS_WORK.has(post.purpose) && Option.isNone(maybeThereBefore) && Option.isNone(post.posted) && Option.isNone(maybeRefused) &&
        (yield* store.settlements.isInSettledDiscussion(post.event.key)) && !(yield* store.images.hasDeliveredPart(id))) {
      yield* store.recordRefused({ id, why: IN_SETTLED_DISCUSSION });
      return { verdict: 'not posted' as const, reasons: [IN_SETTLED_DISCUSSION], by: 'its discussion is settled' };
    }
    if (Option.isSome(maybeFixed)) return { verdict: 'passes' as const, reasons: [], by: maybeFixed.value };
    // Check before judging a new draft. After a send attempt, Post must look for a lost receipt before refusing a retry.
    const { event } = post;
    if (Option.isNone(maybeThereBefore) && post.purpose === 'reply' && !isOrderKind(event.kind) && Option.isNone(post.posted) && Option.isNone(maybeRefused) &&
        Option.exists(Option.fromUndefinedOr(yield* store.dispatch.assignmentFor(event.key)), (assignment) => assignment.startsWith('slack:'))) {
      const maybeSource = EffectArray.findFirst(deps.sources, (s) => s.id === event.source);
      const allowed = yield* Effect.result(authorizeHarnessResult(Option.getOrUndefined(maybeSource), event));
      if (Result.isFailure(allowed)) {
        const error = allowed.failure;
        if (error._tag !== 'Refused' || (yield* store.images.hasDeliveredPart(id))) {
          return yield* Effect.fail(new OutsideServiceUnavailable({ service: error.service, reason: error.reason }));
        }
        yield* store.recordRefused({ id, why: error.plain });
        return { verdict: 'not posted' as const, reasons: [error.plain], by: 'approval no longer authorized' };
      }
    }
    if (Option.isSome(maybeStyle)) return { ...maybeStyle.value, by: 'its earlier check' };
    if (Option.isSome(post.posted) || Option.isSome(maybeRefused)) return { verdict: 'passes' as const, reasons: [], by: 'not judged: it was posted or refused already' };
    const { failures, by } = Option.isSome(maybeOverlongTitleWords)
      ? { failures: [titleLengthFailure(maybeOverlongTitleWords.value)], by: 'title word count' }
      : post.missingModel ? { failures: [MODEL_MISSING_FAILURE], by: 'no model named' }
      : yield* pipe(
        judgeStyle({ jev: deps.jev, words: afterOpening(post.text) }),
        Effect.map((j) => ({ failures: j.failures, by: `${j.model}, ${j.inputTokens} tokens in and ${j.outputTokens} out` })),
        Effect.catchTag('JevError', (e) => Effect.fail(`Jev could not judge it: ${e.reason}`)),
      );
    const style: Style = failures.length === 0 ? { verdict: 'passes', reasons: [] }
      : { verdict: 'sent back', reasons: failures };
    yield* store.recordStyle({ id, style, at: now() });
    return { ...style, by };
  });

  /** Removes the service's own notices about a post just made; one it could not remove is said why, and holds nothing up. */
  const removeNotices = (id: string) => Effect.gen(function* () {
    const post = yield* store.post({ id, now: now() });
    const maybeSource = EffectArray.findFirst(deps.sources, (s) => s.id === post.event.source);
    if (Option.isNone(maybeSource)) return { removed: 0, failed: [] };
    const source = maybeSource.value;
    const couldNot = (e: SourceFailure) => Effect.succeed({ removed: 0, failed: [e.plain] });
    // An acknowledgement, progress update or delay notice leaves the request open.
    // Cleanup failures never retry a confirmed post. Find also checks after restarts.
    const failed: string[] = [];
    const maybeClearReceived = Option.fromUndefinedOr(source.clearReceived);
    if ((post.purpose === 'reply' || post.purpose === 'settled') && post.event.kind === 'comment' && Option.isSome(maybeClearReceived)) {
      const cleared = yield* Effect.result(Effect.gen(() => maybeClearReceived.value.call(source, post.event)));
      if (Result.isFailure(cleared)) failed.push('👀: ' + cleared.failure.plain);
    }
    const notices = yield* Effect.catchTags(Effect.gen(() => source.removeNotices(post.event)), { Refused: couldNot, SignInExpired: couldNot, ServiceUnavailable: couldNot });
    return { removed: notices.removed, failed: [...failed, ...notices.failed] };
  });

  const workflow = defineWorkflow<typeof PostOutcome.Type>({
    at, item: 'post', finishedWord: 'posted', description: "Checks each reply an agent hands over against the style guide, sends one that fails back to drafting, and makes each that passes, once, in its comment's conversation.",
    steps: () => [
      activity({ step: PICK, inputs: [enqueued], question: 'Is a post waiting?' }),
      activity({ step: CHECK, classifiers: [jev], question: 'Can this draft be posted?', effects: [enqueue(DELIVER_WORKFLOW)] }),
      activity({ step: POST, question: 'Was the reply posted?', effects: [action('discussion', 'create reply'), action('attachment', 'upload image'), enqueue(TITLE_WORKFLOW)] }),
      activity({ step: NOTICES, effects: [action('discussion', 'delete notices'), action('discussion', 'remove reaction')] }),
    ],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'posts to make', items: yield* deps.store.toPost(deps.now()) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => Option.match(Option.fromNullOr(o.item), {
      onNone: () => [],
      onSome: (subject) => [{
        subject,
        outcome: o.outcome,
        finished: o.finished,
        ...Option.match(Option.fromNullOr(o.blocked), { onNone: () => ({}), onSome: (blocked) => ({ blocked }) }),
      }],
    }),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'a post is handed over' },
      { from: PICK.name, to: CHECK.name, when: 'a post picked' },
      { from: PICK.name, to: RUN_ENDS, when: 'none left to make' },
      { from: CHECK.name, to: POST.name, when: 'it passes the style guide' },
      { from: CHECK.name, to: RUN_ENDS, when: 'its approval is no longer authorized, its discussion is settled, or Deliver comments returns a failed draft to its assigned agent' },
      { from: POST.name, to: NOTICES.name, when: 'it is posted, or was already' },
      { from: POST.name, to: RUN_ENDS, when: 'it was refused' },
      { from: NOTICES.name, to: RUN_ENDS, when: 'always' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })(POST_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: PostOutcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    const noText = Option.getOrNull(Option.none<string>());
    if (Option.isNone(picked)) return { item: noText, outcome: 'nothing to post', finished: false, blocked: noText };
    const orRest = <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.tapCause(step, () => Effect.sync(() => deps.rests(picked.value)));
    const checked = yield* orRest(CHECK.run(check(picked.value)));
    if (checked.verdict === 'sent back') return { item: picked.value, outcome: `sent back: ${checked.reasons.join('; ')}`, finished: false, blocked: noText };
    // A revoked approval and a final refusal from a release that limited redrafts both stop here.
    if (checked.verdict === 'not posted') return { item: picked.value, outcome: `not posted: ${checked.reasons.join('; ')}`, finished: false, blocked: checked.reasons.join('; ') };
    const made = yield* orRest(POST.run(postOnce(deps)(picked.value)));
    if (made.outcome === 'held') deps.rests(picked.value);
    const finished = made.outcome === 'posted' || made.outcome === 'already there';
    if (finished) yield* NOTICES.run(removeNotices(picked.value));
    return { item: picked.value, outcome: `${made.outcome}${made.why === '' ? '' : `: ${made.why}`}`, finished, blocked: made.outcome === 'refused' ? made.why : noText };
  }));

  return { workflow, layer };
};
