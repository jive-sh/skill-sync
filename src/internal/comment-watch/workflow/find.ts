/**
 * FIND COMMENTS: one step in code, each turn of its schedule and as the daemon starts. It reads every source the settings
 * name, queues each new comment for an agent once, and at once shows 👀 on it, before anything waits on a thread or an agent.
 *
 * Exactly once rests on two records made together (`ICommentStore.take`): the event, under a key of its own, and the source's
 * cursor. A listing that fails moves neither, so the next turn reads the same stretch again; a listing that gives an event
 * twice adds nothing. What an agent wrote is never queued.
 */
import { DELIVER_WORKFLOW, FEEDBACK_WORKFLOW, FIND_WORKFLOW, SETTLE_WORKFLOW } from './names';
import { action, activity, enqueue, onEvent, timer } from '../../workflow-activity';
import { describeFailure, RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { watches, type CommentNotice, type Pickup } from '../notice';
import { Array as EffectArray, Cause, Effect, Exit, Option, Result, Schema, Semaphore } from 'effect';
import { isOrderKind, Refused, ServiceUnavailable, SignInExpired, type EventKind, type HistoryWindow, type ICommentSource, type Listed } from '../source/interface';
import type { Found, ICommentStore, WatchStoreError } from '../store/interface';
import { reconcile } from './reconcile';

export const FIND_EVERY_SECONDS = 30;
export { FIND_WORKFLOW };

const Read = Schema.Struct({ queued: Schema.Finite, notes: Schema.Array(Schema.String) });

/**
 * What the watch answers itself in a settled discussion, with its fixed reply, instead of an agent: a person's comment, and
 * a plan approval, which would start work. Reactions and rejections ask nothing of an agent there.
 */
export const answeredWhenSettled = (kind: EventKind): boolean => kind === 'plan approved' || (isOrderKind(kind) && kind !== 'reaction');

/**
 * Why something found is or is not queued. A post this machine made is an agent's even if a person has since edited its 🤖:
 * away. A comment or an approval in a discussion already settled is the watch's to answer, and no agent's: a discussion
 * settled whole is its conversation (`Listed.conversation`). Where its place has nowhere else to ask, it opens the
 * discussion again and is an agent's (`Listed.reopens`).
 */
export const classify = (input: { readonly source: ICommentSource; readonly store: ICommentStore; readonly at: number }) => function* ({ event, before, conversation, reopens }: Listed): Effect.fn.Return<Found, WatchStoreError> {
  const { source: { id: source }, store, at } = input;
  if (isOrderKind(event.kind) && (yield* store.postedHere({ source, post: event.post }))) return 'agent';
  if (before) return 'before';
  if (!answeredWhenSettled(event.kind) || !(yield* store.settlements.isSettled({ source, discussion: conversation }))) return 'queued';
  if (!Option.exists(Option.fromUndefinedOr(reopens), (value) => value)) return 'settled';
  yield* store.settlements.reopen({ source, discussion: conversation, request: event.key, at });
  return 'queued';
};

export const defineFind = (deps: {
  readonly platform: WorkflowPlatform<never>;
  readonly sources: ReadonlyArray<ICommentSource>;
  readonly store: ICommentStore;
  /** The agent's tag, which the watch's own reply never holds bare. */
  readonly tag: string;
  /** Unix seconds. */
  readonly now: () => number;
  /** Something was queued: it can be delivered now, whatever becomes of the rest of the run. */
  readonly onQueued: () => void;
}) => {
  const { defineStep, defineWorkflow } = deps.platform.steps;
  const at = import.meta.path;

  /** One source read and taken, and 👀 shown for what it holds. */
  const locks = new Map(deps.sources.map((source) => [source, Semaphore.makeUnsafe(1)]));
  const lockFor = (source: ICommentSource) => Option.getOrElse(Option.fromUndefinedOr(locks.get(source)), () => {
    const lock = Semaphore.makeUnsafe(1);
    locks.set(source, lock);
    return lock;
  });
  const readSource = (source: ICommentSource, maybeNotice: Option.Option<CommentNotice>) => lockFor(source).withPermit(Effect.gen(function* () {
    const empty = { queued: 0, notes: [] as string[] };
    if (Option.isSome(maybeNotice) && (yield* deps.store.processed(maybeNotice.value.id))) return empty;
    const cursor = yield* deps.store.cursorOf(source.id);
    // A push cannot establish a first-watch boundary or replace the initial listing.
    if (Option.isSome(maybeNotice) && Option.isNone(cursor)) return yield* Effect.fail(new ServiceUnavailable({
      service: source.id, reason: 'the first watch scan has not completed', plain: 'waiting for the first watch scan',
    }));
    const claimReply = (thread: string, atMs: number, windowMs: number) =>
      deps.store.claimReceipt({ source: source.id, thread, at: atMs / 1000, windowMs });
    const releaseReply = (thread: string) => deps.store.releaseReceipt(source.id, thread);
    let maybeMatched = Option.none<string>();
    const maybePickup: Option.Option<Pickup> = Option.map(maybeNotice, (notice): Pickup => ({
      notice, claimReply, releaseReply,
      *eligible(key, post) {
        if ((yield* deps.store.known(key)) || (yield* deps.store.postedHere({ source: source.id, post }))) return false;
        maybeMatched = Option.some(key);
        return true;
      },
      requested: (key, messageAt) => {
        const eyesAt = deps.now();
        return () => deps.store.earlyRead({ key, messageAt, eyesAt });
      },
    }));
    // The history pass shares the listing's cursor and verdicts. A failed transaction advances neither clock.
    const now = deps.now();
    const maybeHistory: Option.Option<HistoryWindow> = Option.exists(maybeNotice, (notice) => notice.platform !== 'discord')
      ? Option.none()
      : Option.some<HistoryWindow>({
        now, since: now - 7 * 24 * 3600, dueBefore: now - 3600,
        *known(key: string) { return (yield* deps.store.isQueued(key)) || (yield* deps.store.isOnSettledThread(key)); },
      });
    const listing = yield* source.newSince(
      cursor,
      () => deps.store.unansweredComments(source.id),
      Option.getOrUndefined(maybeHistory),
      Option.getOrUndefined(maybePickup),
    );
    // A candidate verified directly can precede a provider's list response. Do not acknowledge it
    // until the normal intake has either committed it or identified it as an existing event.
    const maybeMatchedKey = Option.filter(maybeMatched, (key) => key !== '');
    if (Option.isSome(maybeMatchedKey) && !(yield* deps.store.known(maybeMatchedKey.value)) && !listing.events.some((l) => l.event.key === maybeMatchedKey.value && !l.before)) {
      return yield* Effect.fail(new ServiceUnavailable({
        service: source.id, reason: 'the notified post is missing from the conversation', plain: 'waiting for a consistent conversation',
      }));
    }
    const platform = Option.getOrElse(EffectArray.head(source.id.split(':')), () => source.id);
    const at = deps.now();
    const taken = yield* deps.store.take({ source: source.id, listing,
      pickup: {
        platform,
        fallback: Option.match(maybeNotice, { onNone: () => true, onSome: (notice) => notice.fallback }),
        ...Option.match(maybeNotice, { onNone: () => ({}), onSome: (notice) => ({ id: notice.id }) }),
        ...Option.match(maybeMatchedKey, { onNone: () => ({}), onSome: (key) => ({ key }) }),
      },
      classify: classify({ source, store: deps.store, at }), tag: deps.tag, at });
    // 👀 is asked for first, and the delivery starts without its answer: a service that gives none holds nothing up.
    const { shown } = yield* Effect.all({
      shown: Effect.gen(() => source.showReceived({
        *desired(key) {
          if (!(yield* deps.store.isQueued(key))) return 'ignore';
          return (yield* deps.store.isAnswered(key)) ? 'clear' : 'show';
        },
        claimReply, releaseReply,
        requested: () => {
          const eyesAt = deps.now();
          return (key, messageAt) => deps.store.recordRead({ key, messageAt, eyesAt });
        },
      })),
      delivering: Effect.sync(() => { if (taken.length > 0) deps.onQueued(); }),
    }, { concurrency: 'unbounded' });
    const cleanup: string[] = [];
    if (Option.isNone(maybeNotice)) {
      const missing = yield* reconcile({ store: deps.store, source, threads: listing.threads, tag: deps.tag, now: deps.now });
      cleanup.push(`${listing.threads.length} threads checked`, ...missing);
      const maybeRemoveDeletedImage = Option.fromUndefinedOr(source.removeDeletedImage);
      if (Option.isSome(maybeRemoveDeletedImage)) {
        for (const image of yield* deps.store.images.tracked(source.id)) {
          const result = yield* Effect.result(Effect.gen(() => maybeRemoveDeletedImage.value.call(source, image)));
          if (Result.isFailure(result)) cleanup.push(result.failure.plain);
          else if (result.success) yield* deps.store.images.forget(image);
        }
      }
    }
    return { queued: taken.length, notes: [...listing.notes, ...cleanup, ...(shown.changed === 0 ? [] : [`${shown.changed} 👀 changed`]), ...shown.failed].map((n) => `${source.id}: ${n}`) };
  }));

  const receive = (notice: CommentNotice) => Effect.gen(function* () {
    const maybeSource = EffectArray.findFirst(deps.sources, (s) => watches(s, notice));
    if (Option.isSome(maybeSource)) yield* readSource(maybeSource.value, Option.some(notice));
  });

  /** Every source, each whatever becomes of the others; the step fails, once they are all done, naming the ones that did. */
  const find = Effect.gen(function* () {
    const read = yield* Effect.forEach(deps.sources, (source) => Effect.map(Effect.exit(readSource(source, Option.none())), (exit) => ({ source, exit })), { concurrency: 4 });
    const failed: string[] = [];
    for (const { source, exit } of read) {
      if (Exit.isSuccess(exit)) continue;
      if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt;
      const failure = Cause.squash(exit.cause);
      const why = describeFailure(failure);
      const plain = failure instanceof SignInExpired || failure instanceof ServiceUnavailable || failure instanceof Refused ? failure.plain : 'the daemon hit a fault of its own; its log says which';
      failed.push(`${source.id}: ${why}`);
      const wasWorking = yield* deps.store.listingFailed({ source, why, plain, at: deps.now() });
      if (wasWorking) console.error(`[comment watch] ${source.id} could not be read, and is tried again each turn: ${why}`);
    }
    const done = read.flatMap(({ exit }) => (Exit.isSuccess(exit) ? [exit.value] : []));
    const queued = done.reduce((n, d) => n + d.queued, 0);
    if (queued > 0) console.log(`[comment watch] queued ${queued} new comment${queued === 1 ? '' : 's'}`);
    if (failed.length > 0) return yield* Effect.fail(`${queued} queued; not read: ${failed.join('; ')}`);
    return { queued, notes: done.flatMap((d) => d.notes) };
  });

  const FIND = defineStep({ name: 'Find', runs: 'deterministic', shared: true, at, description: 'Reads each source, queues new requests and whatever its threads still need, and keeps 👀 on unanswered comments.', success: Read, reason: (r) => [`${r.queued} queued`, ...r.notes].join('; ') });
  const workflow = defineWorkflow({
    at, item: Option.getOrNull(Option.none<never>()), description: 'Reads every place this machine watches and queues each new comment for an agent.', steps: () => [
      activity({ step: FIND, inputs: [timer(`On startup and every ${FIND_EVERY_SECONDS} seconds`), onEvent('workflow', 'scan')],
        effects: [action('discussion', 'update reaction'), action('attachment', 'delete expired image'), enqueue(DELIVER_WORKFLOW), enqueue(SETTLE_WORKFLOW), enqueue(FEEDBACK_WORKFLOW)] }),
    ],
    graph: () => [
      { from: RUN_STARTS, to: FIND.name, when: 'each turn' },
      { from: FIND.name, to: RUN_ENDS, when: 'every source was read' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a source could not be read: the next turn reads it from where it was' },
    ],
  })(FIND_WORKFLOW, { payload: { turn: Schema.Finite }, idempotencyKey: ({ turn }) => String(turn), success: Read, error: Schema.String });

  return { workflow, receive, layer: workflow.toLayer(() => FIND.run(find)) };
};
