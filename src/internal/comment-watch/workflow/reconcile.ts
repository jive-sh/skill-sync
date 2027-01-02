/**
 * WHAT A THREAD STILL NEEDS, the same on every source. A source says what a thread holds now (`ThreadSnapshot`) and nothing
 * about what is missing. This reads the bot's own posts by the protocol (`protocol.ts`, `progress.ts`), sets them beside what
 * the watch has recorded, and has each missing task queued at the step that does it:
 *
 *   settle          the discussion is settled, and the thread is not closed: Settle plan.
 *   fixed reply     a comment in a settled discussion has no reply: Post reply.
 *   start message   an approved plan was handed over, and nothing says so: Post reply.
 *   check-in        the thread says work is underway, and its check-ins were stopped: Ask for progress.
 *   delivery        an approved plan's handoff was withdrawn before it was sent: Deliver comments.
 *   report          nothing answers a request that was handed over, or the thread says work is underway: Request missing
 *                   replies.
 *
 * It runs on every poll. The store adds a task only where the request has none, in the transaction that adds it, so each
 * request gets one task of a kind however often its thread is read.
 */
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import { isCheckIn } from '../progress';
import { ACKNOWLEDGEMENT, acknowledgementText, isAcknowledgement, isAgents, isPlan, isReceipt } from '../protocol';
import type { ICommentSource, SourceFailure, ThreadPost, ThreadSnapshot } from '../source/interface';
import { ADD_POST_DEFAULTS, type ICommentStore, type ReplyKindTaken, type ThreadRequest, type WatchStoreError } from '../store/interface';

/** One task a request in a thread still needs. `text` is the request's words as the thread shows them. */
export interface MissingTask {
  readonly task: 'fixed reply' | 'start message' | 'check-in' | 'delivery' | 'report';
  readonly request: ThreadRequest;
  readonly text: string;
}

/** The post a request is, as the thread shows it: for an approval, the plan it still stands for. */
const postOf = ({ event }: ThreadRequest, posts: ReadonlyArray<ThreadPost>): Option.Option<number> =>
  EffectArray.findFirstIndex(posts, (post) => event.kind === 'plan approved'
    ? Option.contains(post.approvalKey, event.key) && isPlan(post.text)
    : post.post === event.post);

/** What requests of a thread still need, by what it shows after each. Nothing is judged from a request it doesn't show. Pure. */
export const missingTasks = ({ thread, settled, requests }: {
  readonly thread: ThreadSnapshot;
  /** The watch has the discussion settled, or a signal to settle it is not acted on yet. */
  readonly settled: boolean;
  readonly requests: ReadonlyArray<ThreadRequest>;
}): ReadonlyArray<MissingTask> =>
  requests.flatMap((request): ReadonlyArray<MissingTask> => {
    const maybeAt = postOf(request, thread.posts);
    if (Option.isNone(maybeAt)) return [];
    const at = maybeAt.value;
    const maybePost = EffectArray.get(thread.posts, at);
    if (Option.isNone(maybePost)) return [];
    const approved = request.event.kind === 'plan approved';
    // The account can be a person's and their agent's, so only an agent's words after the request are the bot's.
    const said = thread.posts.slice(at + 1).filter((post) => post.mine && isAgents(post.text) && !isReceipt(post.text));
    const started = said.some((post) => isAcknowledgement(post.text));
    const answered = said.some((post) => !isAcknowledgement(post.text) && !isCheckIn(post.text));
    if (answered || request.replied) return [];
    const missing = (task: MissingTask['task']): MissingTask => ({ task, request, text: maybePost.value.text });
    if (settled) return thread.closed || approved || request.handedOver !== 'told' ? [] : [missing('fixed reply')];
    if (request.handedOver === 'never sent') return approved ? [missing('delivery')] : [];
    if (request.handedOver === 'withdrawn') return approved ? [missing('report')] : [];
    if (!approved) return [missing('report')];
    return [
      ...(started || request.startMessageKept ? [] : [missing('start message')]),
      ...(request.checkInsStopped && said.length > 0 ? [missing('check-in')] : []),
      missing('report'),
    ];
  });

/** Queues what each thread of a listing still needs, and says how many of each task it queued. */
export const reconcile = (input: {
  readonly store: ICommentStore;
  readonly source: ICommentSource;
  readonly threads: ReadonlyArray<ThreadSnapshot>;
  /** The agent's tag, which the watch's own posts never hold bare. */
  readonly tag: string;
  readonly now: () => number;
}): Effect.Effect<ReadonlyArray<string>, WatchStoreError | ReplyKindTaken | SourceFailure> => Effect.gen(function* () {
  const { store, source, tag, now } = input;
  const queued: string[] = [];
  /** Whether its place is still watched and, for an approval, the plan is still the one approved. */
  const authorized = (request: ThreadRequest) => Effect.gen(function* () {
    const maybeAuthorize = source.authorize;
    if (Option.isNone(maybeAuthorize)) return request.handedOver === 'told';
    const allowed = yield* Effect.result(Effect.gen(() => maybeAuthorize.value.call(source, request.event)));
    if (Result.isSuccess(allowed)) return true;
    if (allowed.failure._tag === 'Refused') return false;
    return yield* Effect.fail(allowed.failure);
  });

  const queueTask = ({ task, request, text }: MissingTask) => Effect.gen(function* () {
    const { event, delivery } = request;
    const at = now();
    if (task === 'fixed reply') return yield* store.answerSettled({ event, delivery: Option.some(delivery), tag, at });
    // Asked before the source is: most requests with no answer yet are being worked on.
    if (task === 'report' && !(yield* store.lacksReportRequest(request))) return false;
    if (!(yield* authorized(request))) return false;
    if (task === 'report') return yield* store.requestReport(request, text, at);
    if (task === 'delivery') return yield* store.deliverAgain(request, text);
    if (task === 'check-in') return yield* store.progress.resume(event.key);
    yield* store.addPost({ ...ADD_POST_DEFAULTS, key: event.key, purpose: 'acknowledgement', text: acknowledgementText({ event, text: ACKNOWLEDGEMENT, tag }), at });
    return true;
  });

  for (const thread of input.threads) {
    if (!thread.closed && (yield* store.settlements.settleStillOpen({ source: source.id, discussion: thread.discussion, ref: thread.ref }))) queued.push('settle');
    const settled = yield* store.settlements.isSettled({ source: source.id, discussion: thread.discussion });
    for (const { task, request, text } of missingTasks({ thread, settled, requests: yield* store.threadRequests(source.id, thread.conversation) })) {
      if (yield* queueTask({ task, request, text })) queued.push(task);
    }
  }
  return ['settle', 'fixed reply', 'start message', 'check-in', 'delivery', 'report']
    .map((task) => ({ task, count: queued.filter((q) => q === task).length }))
    .flatMap(({ task, count }) => (count === 0 ? [] : [`${count} missing ${task} queued`]));
});
