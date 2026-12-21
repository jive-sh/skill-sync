import { Effect } from 'effect';
import { isAcknowledgement, isPlan, isReceipt } from '../protocol';
import type { ICommentSource, ObservedThread, ThreadPost } from '../source/interface';
import type { ICommentStore, ThreadRequest } from '../store/interface';

/** A handoff is not an answer. Compare the request with a complete, current thread,
 * even if its original delivery has already left the queue. Never replay an action. */
export function unanswered(request: ThreadRequest, posts: readonly ThreadPost[]) {
  const { event } = request;
  const approved = event.kind === 'plan approved';
  const index = posts.findIndex(post => approved
    ? post.approvalKey === event.key && post.mine && isPlan(post.text)
    : !post.mine && post.post === event.post);
  if (index < 0) return;
  // Never infer a missing result from an incomplete read or override a more recent response.
  if (posts.slice(index + 1).some(post => post.mine && !isReceipt(post.text) && !isAcknowledgement(post.text))) return;
  return posts[index];
}

/** No new work for a known live worker, queued draft, delivered answer or prior repair.
 * A synchronous drafting turn that ended without a post needs a fresh report now.
 * An asynchronous worker still owns its turn and uses the normal report deadline. */
export const reconcile = (store: ICommentStore, source: ICommentSource, threads: readonly ObservedThread[], now: () => number) =>
  Effect.gen(function* () {
    let requested = 0;
    for (const thread of threads) {
      const requests = yield* store.threadRequests(source.id, thread.conversation);
      for (const request of requests) {
        if (request.assignment === 't3') continue;
        const post = unanswered(request, thread.posts);
        if (!post) continue;
        // Only a currently authorized, still-approved plan can require a report after a
        // legacy handoff was withdrawn. The old handoff itself remains withdrawn.
        if (request.withdrawnAfterDelivery && (request.event.kind !== 'plan approved' || !source.authorize)) continue;
        if (source.authorize) {
          const allowed = yield* Effect.result(Effect.gen(() => source.authorize!(request.event)));
          if (allowed._tag === 'Failure') {
            if (allowed.failure._tag === 'Refused') continue;
            return yield* Effect.fail(allowed.failure);
          }
        }
        if (yield* store.requestReport(request, post.text, now())) requested++;
      }
    }
    return requested;
  });
