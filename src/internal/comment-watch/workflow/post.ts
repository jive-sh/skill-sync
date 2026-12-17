/**
 * POST REPLY: one run a post an agent handed over. Check style checks the length of any suggested title before Jev judges the reply.
 * One that fails goes back to drafting: Deliver comments tells the thread that wrote it why, and it replies again with a new
 * draft. After `SENDS_BACK` drafts of a reply are sent back, the next that fails is not posted, with why. A reply that
 * passes is posted, in code, in its comment's conversation (`post-once.ts`). Then what the service posted on its own about it
 * is removed: on Discord, its notice in the channel that the bot started a thread for the conversation. A post the watch writes
 * itself, an acknowledgement or the note that no agent replied (`tries.ts`), is posted unjudged.
 */
import { RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, pipe, Schema } from 'effect';
import type { IJev } from '../../jev/interface';
import { afterOpening } from '../protocol';
import type { ICommentSource, SourceFailure } from '../source/interface';
import type { ICommentStore, Purpose, Style } from '../store/interface';
import { judgeStyle, SENDS_BACK, titleLengthFailure } from '../style';
import { Made, postOnce } from './post-once';

export const POST_WORKFLOW = 'Post reply';

/** What decided a post the watch writes itself, which Check style passes unjudged. */
const FIXED_WORDS = { acknowledgement: 'fixed start message', note: 'fixed note that no agent replied' } as const satisfies Record<Exclude<Purpose, 'reply'>, string>;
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
    description: `Checks the length of any suggested title before Jev judges the reply. Returns up to ${SENDS_BACK} failing drafts with reasons, then refuses further failures.`,
    success: Checked, reason: (c) => [c.verdict, ...c.reasons].join('; '),
  });
  const POST = defineStep({ name: 'Post', runs: 'deterministic', at, description: "Makes the post in its comment's conversation, unless it is there already, and records it.", success: Made, reason: (p) => `${p.outcome}${p.why === '' ? '' : `: ${p.why}`}` });
  const NOTICES = defineStep({
    name: 'Remove notices', runs: 'deterministic', at,
    description: "Removes what the place's service posted on its own about the post: on Discord, its notice in the channel that the bot started a thread.",
    success: NoticesRemoved, reason: (r) => [`${r.removed} removed`, ...r.failed].join('; '),
  });

  const pick = (run: string) => Effect.map(queueNow({ workflow: POST_WORKFLOW, run }), (queue) => Option.fromNullishOr(queue[0]?.ref.item));

  /** Judges a reply once: a verdict recorded before stands, and one posted or refused already is not judged. */
  const check = (id: string) => Effect.gen(function* () {
    const post = yield* store.post({ id, now: now() });
    // Only an agent's reply is judged: the watch writes the rest.
    if (post.purpose !== 'reply') return { verdict: 'passes' as const, reasons: [], by: FIXED_WORDS[post.purpose] };
    if (post.style !== null) return { ...post.style, by: 'its earlier check' };
    if (Option.isSome(post.posted) || post.refused !== null) return { verdict: 'passes' as const, reasons: [], by: 'not judged: it was posted or refused already' };
    const { failures, by } = post.overlongTitleWords !== undefined
      ? { failures: [titleLengthFailure(post.overlongTitleWords)], by: 'title word count' }
      : yield* pipe(
        judgeStyle({ jev: deps.jev, words: afterOpening(post.text) }),
        Effect.map((j) => ({ failures: j.failures, by: `${j.model}, ${j.inputTokens} tokens in and ${j.outputTokens} out` })),
        Effect.catchTag('JevError', (e) => Effect.fail(`Jev could not judge it: ${e.reason}`)),
      );
    const style: Style = failures.length === 0 ? { verdict: 'passes', reasons: [] }
      : (yield* store.sentBackCount(post.event.key)) >= SENDS_BACK ? { verdict: 'not posted', reasons: [`${SENDS_BACK} drafts were sent back already, and this one still fails the style guide`, ...failures] }
      : { verdict: 'sent back', reasons: failures };
    yield* store.recordStyle({ id, style, at: now() });
    return { ...style, by };
  });

  /** Removes the service's own notices about a post just made; one it could not remove is said why, and holds nothing up. */
  const removeNotices = (id: string) => Effect.gen(function* () {
    const post = yield* store.post({ id, now: now() });
    const source = deps.sources.find((s) => s.id === post.event.source);
    if (source === undefined) return { removed: 0, failed: [] };
    const couldNot = (e: SourceFailure) => Effect.succeed({ removed: 0, failed: [e.plain] });
    return yield* Effect.catchTags(Effect.gen(() => source.removeNotices(post.event)), { Refused: couldNot, SignInExpired: couldNot, ServiceUnavailable: couldNot });
  });

  const workflow = defineWorkflow<typeof PostOutcome.Type>({
    at, item: 'post', finishedWord: 'posted', description: "Checks each reply an agent hands over against the style guide, sends one that fails back to drafting, and makes each that passes, once, in its comment's conversation.",
    steps: () => [PICK, CHECK, POST, NOTICES],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.gen(function* () {
      return { lines: [{ label: 'posts to make', items: yield* deps.store.toPost(deps.now()) }], waits: [] };
    }), () => ({ lines: [], waits: [] })),
    outcomes: (o) => (o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: o.finished, ...(o.blocked === null ? {} : { blocked: o.blocked }) }]),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'a post is handed over' },
      { from: PICK.name, to: CHECK.name, when: 'a post picked' },
      { from: PICK.name, to: RUN_ENDS, when: 'none left to make' },
      { from: CHECK.name, to: POST.name, when: 'it passes the style guide' },
      { from: CHECK.name, to: RUN_ENDS, when: `it fails: sent back to drafting, which Deliver comments tells its thread; after ${SENDS_BACK} sends back, not posted` },
      { from: POST.name, to: NOTICES.name, when: 'it is posted, or was already' },
      { from: POST.name, to: RUN_ENDS, when: 'it was refused' },
      { from: NOTICES.name, to: RUN_ENDS, when: 'always' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })(POST_WORKFLOW, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: PostOutcome, error: Schema.String });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing to post', finished: false, blocked: null };
    const orRest = <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.tapCause(step, () => Effect.sync(() => deps.rests(picked.value)));
    const checked = yield* orRest(CHECK.run(check(picked.value)));
    if (checked.verdict === 'sent back') return { item: picked.value, outcome: `sent back: ${checked.reasons.join('; ')}`, finished: false, blocked: null };
    if (checked.verdict === 'not posted') return { item: picked.value, outcome: `not posted: ${checked.reasons.join('; ')}`, finished: false, blocked: checked.reasons.join('; ') };
    const made = yield* orRest(POST.run(postOnce(deps)(picked.value)));
    const finished = made.outcome === 'posted' || made.outcome === 'already there';
    if (finished) yield* NOTICES.run(removeNotices(picked.value));
    return { item: picked.value, outcome: `${made.outcome}${made.why === '' ? '' : `: ${made.why}`}`, finished, blocked: made.outcome === 'refused' ? made.why : null };
  }));

  return { workflow, layer };
};
