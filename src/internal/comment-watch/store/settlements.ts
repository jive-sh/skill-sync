import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { Function, Query, Table } from 'effect-qb';
import { databaseFailure, type Database } from '../../database';
import { resolveSignalKey } from '../settlement';
import type { SettleSignal } from '../source/interface';
import { WatchStoreError, type ISettlements, type KeptNotice, type KeptSignal } from './interface';
import { c, eventConversations, settlementNotices, signals } from './tables';

const s = Table.alias(signals, 's');
const e = Table.alias(eventConversations, 'e');
const n = Table.alias(settlementNotices, 'n');
const own = Table.alias(signals, 'own');

/**
 * Whether signal `s` makes its discussion settled: it settled it, or it was taken and is not acted on yet. A person's signal
 * always wins, so from the moment it is taken nothing more in the discussion goes to an agent; only a source's refusal, which
 * finishes it unsettled, leaves the discussion open.
 */
const SETTLING = Query.or(Query.eq(s.settled, true), Query.isNull(s.finished_at));

const OF_THE_SAME_DISCUSSION = Query.and(Query.eq(s.source, e.source), Query.eq(s.discussion, e.conversation));

/** Whether the discussion of the comment `c` is settled, as `SETTLING` says. */
export const IN_SETTLED_DISCUSSION = Query.exists(pipe(
  Query.select({ value: e.key }), Query.from(e), Query.innerJoin(s, OF_THE_SAME_DISCUSSION), Query.where(Query.and(Query.eq(e.key, c.key), SETTLING)),
));

/** A wait for its source's next write is over, or none was set. */
const due = (now: number) => Query.or(Query.isNull(s.resume_at), Query.lte(s.resume_at, now));

const attempt = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.mapError(work, (error) => new WatchStoreError({ reason: `discussion settlement: ${databaseFailure(error)}`, imageRefusal: Option.none() }));

/**
 * Each settle signal a source gave, once, with what became of it, and the conversation each event found is in. A discussion
 * is settled by one signal at most: the database holds that, whatever runs or retries. That signal is queued again, with what its
 * source needs now, for as long as its place shows the discussion open. Once a request opens the discussion again, its
 * signals so far settle nothing, and the next one settles it anew.
 */
export class SqliteSettlements implements ISettlements {
  constructor(private readonly database: Database) {}

  /** These writes join the transaction that takes a listing, with its events and its cursor. */
  *capture({ source, signal, at }: { readonly source: string; readonly signal: SettleSignal; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    const { key, discussion, conversation, ref, target, url, said } = signal;
    yield* attempt(this.database.execute(pipe(
      Query.insert(signals, { key, source, discussion, conversation, ref, target, url, said, found_at: at }), Query.onConflict('key', {}),
    )));
  }

  *place({ key, source, conversation }: { readonly key: string; readonly source: string; readonly conversation: string }): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt(this.database.execute(pipe(Query.insert(eventConversations, { key, source, conversation }), Query.onConflict('key', {}))));
  }

  *isSettled({ source, discussion }: Parameters<ISettlements['isSettled']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    const found = yield* attempt(this.database.execute(pipe(
      Query.select({ key: s.key }), Query.from(s), Query.where(Query.and(Query.eq(s.source, source), Query.eq(s.discussion, discussion), SETTLING)), Query.limit(1),
    )));
    return found.length > 0;
  }

  *isInSettledDiscussion(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const found = yield* attempt(this.database.execute(pipe(
      Query.select({ key: e.key }), Query.from(e), Query.innerJoin(s, OF_THE_SAME_DISCUSSION), Query.where(Query.and(Query.eq(e.key, key), SETTLING)), Query.limit(1),
    )));
    return found.length > 0;
  }

  *isResolvedSince(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const maybeFound = EffectArray.head(yield* attempt(this.database.execute(pipe(
      Query.select({ source: e.source, discussion: e.conversation, at: c.found_at }), Query.from(e), Query.innerJoin(c, Query.eq(c.key, e.key)),
      Query.where(Query.eq(e.key, key)),
    ))));
    if (Option.isNone(maybeFound)) return false;
    const found = maybeFound.value;
    const resolved = yield* attempt(this.database.execute(pipe(
      Query.select({ key: s.key }), Query.from(s),
      Query.where(Query.and(Query.eq(s.key, resolveSignalKey(found)), SETTLING, Query.gte(s.found_at, found.at))), Query.limit(1),
    )));
    return resolved.length > 0;
  }

  *isSettling(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const found = yield* attempt(this.database.execute(pipe(
      Query.select({ key: e.key }), Query.from(e), Query.innerJoin(s, OF_THE_SAME_DISCUSSION),
      Query.where(Query.and(Query.eq(e.key, key), Query.isNull(s.finished_at))), Query.limit(1),
    )));
    return found.length > 0;
  }

  *settleStillOpen({ source, discussion, ref }: Parameters<ISettlements['settleStillOpen']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    const queued = yield* attempt(this.database.execute(pipe(
      Query.update(signals, {
        ref, finished_at: Option.getOrNull(Option.none<number>()), outcome: Option.getOrNull(Option.none<string>()), resume_at: Option.getOrNull(Option.none<number>()),
      }),
      Query.where(Query.and(
        Query.eq(signals.source, source), Query.eq(signals.discussion, discussion), Query.eq(signals.settled, true), Query.isNotNull(signals.finished_at),
      )),
      Query.returning({ key: signals.key }),
    )));
    return queued.length === 1;
  }

  *reopen({ source, discussion, request, at }: Parameters<ISettlements['reopen']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt(this.database.execute(pipe(
      Query.update(signals, {
        settled: false, finished_at: at, outcome: 'a later request opened the discussion again', resume_at: Option.getOrNull(Option.none<number>()), reopened_by: request,
      }),
      Query.where(Query.and(
        Query.eq(signals.source, source), Query.eq(signals.discussion, discussion), Query.or(Query.eq(signals.settled, true), Query.isNull(signals.finished_at)),
      )),
    )));
  }

  *pending(now: Option.Option<number> = Option.none()): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const at = Option.getOrElse(now, () => Number.MAX_SAFE_INTEGER);
    const rows = yield* attempt(this.database.execute(pipe(
      Query.select({ key: s.key }), Query.from(s), Query.where(Query.and(Query.isNull(s.finished_at), due(at))), Query.orderBy(s.found_at), Query.orderBy(s.rowid),
    )));
    return rows.map((r) => r.key);
  }

  *nextResume(now: number): Effect.fn.Return<Option.Option<number>, WatchStoreError> {
    const rows = yield* attempt(this.database.execute(pipe(
      Query.select({ at: s.resume_at }), Query.from(s), Query.where(Query.and(Query.isNull(s.finished_at), Query.gt(s.resume_at, now))),
      Query.orderBy(s.resume_at), Query.limit(1),
    )));
    return Option.flatMap(EffectArray.head(rows), (next) => Option.fromNullOr(next.at));
  }

  *get(key: string, now: Option.Option<number> = Option.none()): Effect.fn.Return<Option.Option<KeptSignal>, WatchStoreError> {
    const at = Option.getOrElse(now, () => Number.MAX_SAFE_INTEGER);
    const rows = yield* attempt(this.database.execute(pipe(
      Query.select({
        key: s.key, source: s.source, discussion: s.discussion, conversation: s.conversation, ref: s.ref, target: s.target, url: s.url, said: s.said, outcome: s.outcome,
      }),
      Query.from(s), Query.where(Query.and(Query.eq(s.key, key), Query.isNull(s.finished_at), due(at))),
    )));
    // An unfinished signal has an outcome only once `advance` confirmed a change of its source's.
    return Option.map(EffectArray.head(rows), ({ outcome, ...signal }) => ({ ...signal, begun: Option.isSome(Option.fromNullOr(outcome)) }));
  }

  *noticeOf({ key, notice }: Parameters<ISettlements['noticeOf']>[0]): Effect.fn.Return<KeptNotice, WatchStoreError> {
    // That a discussion is being resolved is said once in it, until a request opens it again: a post made for another of its signals counts.
    const rows = yield* attempt(this.database.execute(pipe(
      Query.select({ thereBefore: n.there_before, triedAt: n.tried_at, post: n.post, url: n.url, refused: n.refused }),
      Query.from(n), Query.innerJoin(s, Query.eq(s.key, n.signal)), Query.innerJoin(own, Query.eq(own.key, key)),
      Query.where(Query.and(Query.eq(n.notice, notice), Query.or(
        Query.eq(n.signal, own.key),
        Query.and(Query.eq(n.notice, 'resolving'), Query.isNotNull(n.post), Query.isNull(s.reopened_by), Query.eq(s.source, own.source), Query.eq(s.discussion, own.discussion)),
      ))),
      Query.orderBy(Query.isNull(n.post)), Query.orderBy(Query.neq(n.signal, own.key)), Query.limit(1),
    )));
    return Option.match(EffectArray.head(rows), {
      onNone: () => ({ maybeTried: Option.none(), maybePosted: Option.none(), maybeRefused: Option.none() }),
      onSome: ({ thereBefore, triedAt, post, url, refused }) => ({
        maybeTried: Option.all({ thereBefore: Option.fromNullOr(thereBefore), at: Option.fromNullOr(triedAt) }),
        maybePosted: Option.all({ post: Option.fromNullOr(post), url: Option.fromNullOr(url) }),
        maybeRefused: Option.fromNullOr(refused),
      }),
    });
  }

  *recordNoticeTried({ key, notice, thereBefore, at }: Parameters<ISettlements['recordNoticeTried']>[0]): Effect.fn.Return<void, WatchStoreError> {
    const tried = { there_before: thereBefore, tried_at: at };
    yield* attempt(this.database.execute(pipe(
      Query.insert(settlementNotices, { signal: key, notice, ...tried }), Query.onConflict(['signal', 'notice'], { update: tried }),
    )));
  }

  *recordNoticeNotPosted({ key, notice }: Parameters<ISettlements['recordNoticeNotPosted']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt(this.database.execute(pipe(
      Query.update(settlementNotices, {
        there_before: Option.getOrNull(Option.none<ReadonlyArray<string>>()), tried_at: Option.getOrNull(Option.none<number>()),
      }),
      Query.where(Query.and(Query.eq(settlementNotices.signal, key), Query.eq(settlementNotices.notice, notice), Query.isNull(settlementNotices.post))),
    )));
  }

  *recordNoticePosted({ key, notice, post, url }: Parameters<ISettlements['recordNoticePosted']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt(this.database.execute(pipe(
      Query.update(settlementNotices, { post, url }), Query.where(Query.and(Query.eq(settlementNotices.signal, key), Query.eq(settlementNotices.notice, notice))),
    )));
  }

  *recordNoticeRefused({ key, notice, why }: Parameters<ISettlements['recordNoticeRefused']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt(this.database.execute(pipe(
      Query.insert(settlementNotices, { signal: key, notice, refused: why }), Query.onConflict(['signal', 'notice'], { update: { refused: why } }),
    )));
  }

  *leftOpenWith(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    const rows = yield* attempt(this.database.execute(pipe(
      Query.select({ outcome: s.outcome }), Query.from(s),
      Query.innerJoin(n, Query.and(Query.eq(n.signal, s.key), Query.eq(n.notice, 'missing permission'))),
      Query.innerJoin(own, Query.eq(own.key, signal.key)),
      Query.where(Query.and(
        Query.eq(s.source, signal.source), Query.eq(s.discussion, signal.discussion), Query.eq(s.settled, false), Query.gte(s.finished_at, own.found_at),
      )),
      Query.orderBy(s.finished_at, 'desc'), Query.limit(1),
    )));
    return Option.flatMap(EffectArray.head(rows), (found) => Option.fromNullOr(found.outcome));
  }

  *settledBy(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    // Another signal settled it, or has begun to: a signal settles nothing beside it.
    const rows = yield* attempt(this.database.execute(pipe(
      Query.select({ outcome: Function.coalesce(s.outcome, 'it is being settled again') }), Query.from(s),
      Query.where(Query.and(
        Query.eq(s.source, signal.source), Query.eq(s.discussion, signal.discussion), Query.neq(s.key, signal.key),
        Query.or(Query.eq(s.settled, true), Query.and(Query.isNull(s.finished_at), Query.isNotNull(s.outcome))),
      )),
      Query.limit(1),
    )));
    return Option.flatMap(EffectArray.head(rows), (found) => Option.fromNullOr(found.outcome));
  }

  *advance({ signal, ref, outcome, resumeAt }: Parameters<ISettlements['advance']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    const advanced = yield* attempt(this.database.execute(pipe(
      Query.update(signals, { ref, outcome, resume_at: Option.getOrNull(resumeAt) }),
      Query.where(Query.and(Query.eq(signals.key, signal.key), Query.eq(signals.ref, signal.ref), Query.isNull(signals.finished_at))),
      Query.returning({ key: signals.key }),
    )));
    return advanced.length === 1;
  }

  *finish({ key, outcome, settled, at }: Parameters<ISettlements['finish']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt(this.database.execute(pipe(
      Query.update(signals, { finished_at: at, outcome, settled: Query.or(Query.eq(signals.settled, true), Query.literal(settled)) }),
      Query.where(Query.and(Query.eq(signals.key, key), Query.isNull(signals.finished_at))),
    )));
  }
}
