/**
 * WHAT THE WATCH KEEPS OF CHECK-INS (`progress.ts`): each request for an approved plan's hourly check-in, by the attempt
 * it asks about, and how it was closed. The worker's state is the attempt's (`discord_attempts`); the check-in kept for a
 * request is one of the watch's posts. A plan's hour runs from its worker turn's start or from its last check-in, whichever is later.
 */
import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { Function, Query, Table } from 'effect-qb';
import type { Database } from '../../database';
import { PROGRESS_EVERY_SECONDS, PROGRESS_REPORT_WITHIN_SECONDS } from '../progress';
import { keyOf } from '../key';
import { AT_WORK } from '../worker';
import { attempt } from './attempt';
import type { IProgressUpdates, ProgressDue, WatchStoreError } from './interface';
import { attempts, deliveries, inheritedReports, progressRequests, recoveries, withdrawals } from './tables';

/**
 * How a request was closed: the owning parent's check-in is the hour's, the one that says it gave no update is, the worker turn ended first,
 * or its place was not watched any more, so no check-in is asked for that attempt until it is watched again (`resume`).
 */
export type ProgressOutcome = 'reported' | 'fallback' | 'work ended' | 'not watched';

/** One request for a plan's hourly check-in, as the table holds it. */
export interface ProgressRequest {
  readonly id: string;
  readonly key: string;
  readonly attempt: number;
  readonly askedAt: number;
  /** The delivery that asks the owning parent; none for a request closed as its place was no longer watched. */
  readonly delivery: Option.Option<string>;
  readonly closedAt: Option.Option<number>;
  readonly outcome: Option.Option<ProgressOutcome>;
  /** The check-in kept for it: the parent's, or the one that says it gave no update. */
  readonly post: Option.Option<string>;
}

const a = Table.alias(attempts, 'a');
const b = Table.alias(attempts, 'b');
const i = Table.alias(inheritedReports, 'i');
const w = Table.alias(withdrawals, 'w');
const q = Table.alias(progressRequests, 'q');
const u = Table.alias(progressRequests, 'u');
const r = Table.alias(recoveries, 'r');

/**
 * The plans whose next request is waiting for its hour: the latest attempt was claimed and is still at work, its approval was
 * never withdrawn, no request of the plan is open, and its place was not found unwatched for this attempt. With each, when its
 * worker turn started (`claimed_at`, the Claim or the report that reopened the attempt) and its last check-in.
 */
const AT_WORK_UNASKED = pipe(
  Query.select({
    key: a.key, attempt: a.attempt, startedAt: a.claimed_at,
    checkedInAt: Query.scalar(pipe(
      Query.select({ value: Function.max(u.closed_at) }), Query.from(u), Query.where(Query.and(Query.eq(u.key, a.key), Query.in(u.outcome, 'reported', 'fallback'))),
    )),
  }),
  Query.from(a),
  Query.where(Query.and(
    Query.eq(a.attempt, Query.scalar(pipe(Query.select({ value: Function.max(b.attempt) }), Query.from(b), Query.where(Query.eq(b.key, a.key))))),
    Query.isNotNull(a.claimed_at), Query.in(a.state, ...AT_WORK),
    Query.not(Query.exists(pipe(
      Query.select({ value: i.key }), Query.from(i),
      Query.where(Query.and(Query.eq(i.key, a.key), Query.eq(i.attempt, a.attempt), Query.eq(i.reported_at, a.reported_at))),
    ))),
    Query.not(Query.exists(pipe(Query.select({ value: w.key }), Query.from(w), Query.where(Query.eq(w.key, a.key))))),
    Query.not(Query.exists(pipe(
      Query.select({ value: q.id }), Query.from(q),
      Query.where(Query.and(Query.eq(q.key, a.key), Query.or(Query.isNull(q.closed_at), Query.and(Query.eq(q.attempt, a.attempt), Query.eq(q.outcome, 'not watched'))))),
    ))),
  )),
);

const REQUESTS = pipe(
  Query.select({ id: q.id, key: q.key, attempt: q.attempt, askedAt: q.asked_at, delivery: q.delivery, closedAt: q.closed_at, outcome: q.outcome, post: q.post }),
  Query.from(q),
);
const OPEN = pipe(REQUESTS, Query.where(Query.isNull(q.closed_at)));

/** When a plan's next request is due: an hour after its worker turn started or its last check-in, whichever is later. */
const nextAskAt = (plan: { readonly startedAt: Option.Option<number>; readonly checkedInAt: Option.Option<number> }) =>
  Math.max(Option.getOrElse(plan.startedAt, () => 0), Option.getOrElse(plan.checkedInAt, () => 0)) + PROGRESS_EVERY_SECONDS;
/** When an open request whose report did not come is due the check-in that says the parent gave no update. */
const fallBackAt = (request: { readonly askedAt: number }) => request.askedAt + PROGRESS_REPORT_WITHIN_SECONDS;

export class SqliteProgress implements IProgressUpdates {
  constructor(private readonly database: Database) {}

  /** Links each failure recorded before `comment_approval_recoveries` existed to its recovery; inside the caller's transaction. */
  *linkRecoveries() {
    const failures = yield* this.database.execute(pipe(
      Query.select({ key: a.key, attempt: a.attempt, run: a.run }), Query.from(a),
      Query.where(Query.and(Query.eq(a.state, 'failed'), Query.not(Query.exists(pipe(
        Query.select({ value: r.key }), Query.from(r), Query.where(Query.and(Query.eq(r.key, a.key), Query.eq(r.attempt, a.attempt))),
      ))))),
    ));
    for (const { key, attempt, run } of failures) yield* this.trackRecovery({ key, attempt, delivery: keyOf({ of: key, id: run }) });
  }

  /** Bind the operation that asks for attempt N + 1 to the failure of attempt N; inside the caller's transaction. */
  *trackRecovery({ key, attempt, delivery }: { readonly key: string; readonly attempt: number; readonly delivery: string }) {
    const kept = yield* this.database.execute(pipe(Query.select({ id: deliveries.id }), Query.from(deliveries), Query.where(Query.eq(deliveries.id, delivery))));
    if (Option.isNone(EffectArray.head(kept))) return;
    yield* this.database.execute(pipe(Query.insert(recoveries, { key, attempt, delivery }), Query.onConflict(['key', 'attempt'], {})));
  }

  /** The one operation that can have started the next attempt in this same child. */
  *recoveryFor({ key, attempt }: { readonly key: string; readonly attempt: number }) {
    const rows = yield* this.database.execute(pipe(
      Query.select({ delivery: r.delivery }), Query.from(r), Query.where(Query.and(Query.eq(r.key, key), Query.eq(r.attempt, attempt))),
    ));
    return Option.map(EffectArray.head(rows), (row) => row.delivery);
  }

  *pending(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const plans = yield* attempt('read the plans due a check-in', this.database.execute(AT_WORK_UNASKED));
    const requests = yield* attempt('read the plans due a check-in', this.database.execute(OPEN));
    return [
      ...plans.map((plan) => ({
        key: plan.key,
        at: nextAskAt({ startedAt: Option.fromNullOr(plan.startedAt), checkedInAt: Option.fromNullOr(plan.checkedInAt) }),
      })),
      ...requests.map((request) => ({ key: request.key, at: fallBackAt(request) })),
    ]
      .filter(({ at }) => at <= now)
      .toSorted((one, other) => one.at - other.at || (one.key < other.key ? -1 : 1))
      .map(({ key }) => key);
  }

  *due({ key, now }: { readonly key: string; readonly now: number }): Effect.fn.Return<Option.Option<ProgressDue>, WatchStoreError> {
    return yield* attempt('read what is due for a plan', Effect.gen(() => this.dueFor({ key, now })));
  }

  *stop({ key, attempt: worked, now }: { readonly key: string; readonly attempt: number; readonly now: number }): Effect.fn.Return<void, WatchStoreError> {
    const outcome: ProgressOutcome = 'not watched';
    yield* attempt('stop asking for progress', this.database.execute(pipe(
      Query.insert(progressRequests, {
        id: keyOf({ of: key, id: `progress\n${outcome}\n${worked}` }), key, attempt: worked, asked_at: now, closed_at: now, outcome,
      }),
      Query.onConflict('id', {}),
    )));
  }

  *resume(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const resumed = yield* attempt('ask for progress again', this.database.execute(pipe(
      Query.delete(progressRequests),
      Query.where(Query.and(
        Query.eq(progressRequests.key, key), Query.eq(progressRequests.outcome, 'not watched'),
        Query.eq(progressRequests.attempt, Query.scalar(pipe(Query.select({ value: Function.max(b.attempt) }), Query.from(b), Query.where(Query.eq(b.key, key))))),
      )),
      Query.returning({ id: progressRequests.id }),
    )));
    return resumed.length > 0;
  }

  /** What is due for a plan at `now`, inside a transaction of the caller's; none where nothing is. */
  *dueFor({ key, now }: { readonly key: string; readonly now: number }) {
    const maybePlan = EffectArray.head(yield* this.database.execute(pipe(AT_WORK_UNASKED, Query.where(Query.eq(a.key, key)))));
    if (Option.isSome(maybePlan)
      && nextAskAt({ startedAt: Option.fromNullOr(maybePlan.value.startedAt), checkedInAt: Option.fromNullOr(maybePlan.value.checkedInAt) }) <= now) {
      return Option.some<ProgressDue>({ due: 'ask', attempt: maybePlan.value.attempt });
    }
    const maybeRequest = yield* this.open(key);
    return Option.flatMap(maybeRequest, (request) => (fallBackAt(request) <= now ? Option.some<ProgressDue>({ due: 'fall back', attempt: request.attempt }) : Option.none()));
  }

  /** The plan's newest request, open or closed; none before its first. */
  *latest(key: string) {
    const rows = yield* this.database.execute(pipe(
      REQUESTS, Query.where(Query.eq(q.key, key)), Query.orderBy(q.asked_at, 'desc'), Query.orderBy(q.rowid, 'desc'), Query.limit(1),
    ));
    return Option.map(EffectArray.head(rows), (row): ProgressRequest => ({
      id: row.id, key: row.key, attempt: row.attempt, askedAt: row.askedAt,
      delivery: Option.fromNullOr(row.delivery), closedAt: Option.fromNullOr(row.closedAt), outcome: Option.fromNullOr(row.outcome), post: Option.fromNullOr(row.post),
    }));
  }

  /** The plan's open request; none where none is open. */
  *open(key: string) {
    const rows = yield* this.database.execute(pipe(OPEN, Query.where(Query.eq(q.key, key))));
    return Option.map(EffectArray.head(rows), (row): ProgressRequest => ({
      id: row.id, key: row.key, attempt: row.attempt, askedAt: row.askedAt,
      delivery: Option.fromNullOr(row.delivery), closedAt: Option.fromNullOr(row.closedAt), outcome: Option.fromNullOr(row.outcome), post: Option.fromNullOr(row.post),
    }));
  }

  /** The id of the plan's next request, which the delivery that asks has too: the same for the same plan until that request is kept. */
  *nextRequest(key: string) {
    const requests = yield* this.database.execute(pipe(REQUESTS, Query.where(Query.eq(q.key, key))));
    return keyOf({ of: key, id: `progress\n${requests.length + 1}` });
  }

  /** Keeps an open request of the plan's attempt, asked by the delivery `id` kept before it; inside the caller's transaction. */
  *ask({ id, key, attempt, at }: { readonly id: string; readonly key: string; readonly attempt: number; readonly at: number }) {
    yield* this.database.execute(Query.insert(progressRequests, { id, key, attempt, asked_at: at, delivery: id }));
  }

  /** Closes an open request, with the update kept for it where one was; inside the caller's transaction. */
  *close({ id, outcome, post, at }: { readonly id: string; readonly outcome: ProgressOutcome; readonly post: Option.Option<string>; readonly at: number }) {
    yield* this.database.execute(pipe(
      Query.update(progressRequests, { closed_at: at, outcome, post: Option.getOrNull(post) }), Query.where(Query.and(Query.eq(progressRequests.id, id), Query.isNull(progressRequests.closed_at))),
    ));
  }

  /** A redraft of a reported check-in stands for its request in place of the draft Check style sent back or refused. */
  *redrafted({ id, post }: { readonly id: string; readonly post: string }) {
    yield* this.database.execute(pipe(
      Query.update(progressRequests, { post }), Query.where(Query.and(Query.eq(progressRequests.id, id), Query.eq(progressRequests.outcome, 'reported'))),
    ));
  }
}
