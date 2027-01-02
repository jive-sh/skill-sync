import { Array as EffectArray, Data, Effect, Option, pipe, Predicate, Semaphore, String as EffectString } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import { databaseFailure, openDatabase, type Database } from '../../database';
import { outboxMigrations } from './outbox-migrations';

export interface FeedbackToSend {
  readonly item: string;
  readonly text: string;
  readonly earlierTries?: string;
}

/**
 * What retracting an item found in this outbox: it was waiting and is now withdrawn, so it is never sent; it was
 * retracted before; the organization holds it as `task`, so only the organization can withdraw it; or no item has that id.
 */
export type OutboxRetraction =
  | { readonly kind: 'withdrawn'; readonly at: number }
  | { readonly kind: 'alreadyRetracted'; readonly at: number; readonly by: string }
  | { readonly kind: 'delivered'; readonly task: string }
  | { readonly kind: 'absent' };

export class OutboxError extends Data.TaggedError('OutboxError')<{ readonly reason: string }> {
  override get message(): string { return this.reason; }
}

const feedback = Table.make('feedback_outbox', {
  item: Column.text().pipe(Column.primaryKey),
  text: Column.text(),
  earlier_tries: Column.text().pipe(Column.nullable),
  remote_task: Column.text().pipe(Column.nullable),
  /** When the item was retracted (unix milliseconds), by `skill-sync retract` before delivery or by the organization after. */
  retracted_at: Column.int().pipe(Column.nullable),
  /** The machine that retracted it. */
  retracted_by: Column.text().pipe(Column.nullable),
});
const cutover = Table.make('legacy_refinement_cutover', { done: Column.int().pipe(Column.primaryKey) });
const proof = Table.make('managed_refinement_proof', { task: Column.text().pipe(Column.primaryKey) });

const attempt = <A, E, R>(what: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, OutboxError, R> =>
  Effect.mapError(work, (e) => (e instanceof OutboxError ? e : new OutboxError({ reason: `${what}: ${databaseFailure(e)}` })));

/** The outbox's own file, dedicated to the managed worker and separate from the legacy intake and engine. */
export const openOutboxDatabase = (filename: string) =>
  attempt('the feedback outbox could not be opened', openDatabase({ filename, migrations: outboxMigrations, migrationsTable: 'feedback_outbox_migrations' }));

export const makeFeedbackOutbox = ({ execute, transaction }: Database) => {
  // A delivery holds this while its item is being sent, so a retraction never withdraws an item the organization is receiving.
  const sending = Semaphore.makeUnsafe(1);

  const enqueue = ({ item, text, earlierTries }: FeedbackToSend) => attempt(`Feedback ${item} could not be queued`, transaction(Effect.gen(function* () {
    const rows = yield* execute(pipe(
      Query.select({ text: feedback.text, earlierTries: feedback.earlier_tries }), Query.from(feedback), Query.where(Query.eq(feedback.item, item)),
    ));
    const maybePrevious = EffectArray.head(rows);
    const maybeEarlierTries = Option.fromUndefinedOr(earlierTries);
    if (Option.isNone(maybePrevious)) {
      yield* execute(Query.insert(feedback, { item, text, earlier_tries: Option.getOrNull(maybeEarlierTries) }));
    } else {
      const previousEarlier = Option.fromNullOr(maybePrevious.value.earlierTries);
      const sameEarlierTries = Option.match(previousEarlier, {
        onNone: () => Option.isNone(maybeEarlierTries),
        onSome: (prev) => Option.contains(maybeEarlierTries, prev),
      });
      if (maybePrevious.value.text !== text || !sameEarlierTries) {
        return yield* new OutboxError({ reason: `Feedback ${item} is already queued with different content` });
      }
    }
  })));

  const cutOver = () => attempt('the move to managed refinement could not be read', Effect.map(
    execute(pipe(Query.select({ done: cutover.done }), Query.from(cutover), Query.where(Query.eq(cutover.done, 1)))),
    (rows) => rows.length > 0,
  ));

  const commitLegacy = (items: ReadonlyArray<FeedbackToSend>) => attempt('the legacy queue could not be moved', transaction(Effect.gen(function* () {
    if (yield* cutOver()) return;
    yield* Effect.forEach(items, enqueue, { discard: true });
    yield* execute(Query.insert(cutover, { done: 1 }));
  })));

  /** Records that a task was installed, as proof of real managed work, only where this machine's own feedback made it. */
  const recordInstallation = (task: string) => attempt(`the install of ${task} could not be recorded`, transaction(Effect.gen(function* () {
    const sent = yield* execute(pipe(
      Query.select({ item: feedback.item }), Query.from(feedback), Query.where(Query.eq(feedback.remote_task, task)), Query.limit(1),
    ));
    if (sent.length > 0) yield* execute(pipe(Query.insert(proof, { task }), Query.onConflict('task', {})));
  })));

  const installedRealFeedback = () => attempt('the proof of managed work could not be read', Effect.map(
    execute(pipe(Query.select({ task: proof.task }), Query.from(proof), Query.limit(1))),
    (rows) => rows.length > 0,
  ));

  /** Sends the oldest item neither acknowledged nor retracted; false when there is none. A failure of `send` is passed on as it came. */
  const deliverNext = (send: (item: FeedbackToSend) => Promise<{ readonly task: string }>): Effect.Effect<boolean, unknown> => sending.withPermit(Effect.gen(function* () {
    const rows = yield* attempt('the feedback outbox could not be read', execute(pipe(
      Query.select({ item: feedback.item, text: feedback.text, earlierTries: feedback.earlier_tries }),
      Query.from(feedback), Query.where(Query.and(Query.isNull(feedback.remote_task), Query.isNull(feedback.retracted_at))), Query.orderBy(feedback.item), Query.limit(1),
    )));
    const maybeRow = EffectArray.head(rows);
    if (Option.isNone(maybeRow)) return false;
    const row = maybeRow.value;
    const maybeEarlierTries = Option.fromNullOr(row.earlierTries);
    const { task } = yield* Effect.tryPromise({
      try: () => send({ item: row.item, text: row.text, ...(Option.isSome(maybeEarlierTries) ? { earlierTries: maybeEarlierTries.value } : {}) }),
      catch: (cause) => cause,
    });
    if (!Predicate.isString(task) || EffectString.isEmpty(task)) return yield* new OutboxError({ reason: 'Feedback acknowledgement did not name a task' });
    yield* attempt(`the receipt of ${row.item} could not be recorded`, execute(pipe(
      Query.update(feedback, { remote_task: task }), Query.where(Query.and(Query.eq(feedback.item, row.item), Query.isNull(feedback.remote_task))),
    )));
    return true;
  }));

  /**
   * Retracts an item this outbox holds: one still waiting is marked retracted, at `at` by `by`, and never sent. It waits for
   * a delivery already sending, so an item being sent is found delivered rather than withdrawn behind the organization's back.
   */
  const retract = (input: { readonly item: string; readonly at: number; readonly by: string }): Effect.Effect<OutboxRetraction, OutboxError> =>
    sending.withPermit(attempt(`the retraction of ${input.item} could not be recorded`, transaction(Effect.gen(function* () {
      const rows = yield* execute(pipe(
        Query.select({ task: feedback.remote_task, at: feedback.retracted_at, by: feedback.retracted_by }),
        Query.from(feedback), Query.where(Query.eq(feedback.item, input.item)),
      ));
      const maybeRow = EffectArray.head(rows);
      if (Option.isNone(maybeRow)) return { kind: 'absent' } as const;
      const row = maybeRow.value;
      const maybeAt = Option.fromNullOr(row.at);
      if (Option.isSome(maybeAt)) {
        return { kind: 'alreadyRetracted', at: maybeAt.value, by: Option.getOrElse(Option.fromNullOr(row.by), () => 'an unrecorded machine') } as const;
      }
      const maybeTask = Option.fromNullOr(row.task);
      if (Option.isSome(maybeTask)) return { kind: 'delivered', task: maybeTask.value } as const;
      yield* execute(pipe(Query.update(feedback, { retracted_at: input.at, retracted_by: input.by }), Query.where(Query.eq(feedback.item, input.item))));
      return { kind: 'withdrawn', at: input.at } as const;
    }))));

  /** Records on a delivered item that the organization withdrew its task; a later call leaves the first record as it is. */
  const recordRemoteRetraction = (input: { readonly item: string; readonly at: number; readonly by: string }) =>
    attempt(`the retraction of ${input.item} could not be recorded`, execute(pipe(
      Query.update(feedback, { retracted_at: input.at, retracted_by: input.by }),
      Query.where(Query.and(Query.eq(feedback.item, input.item), Query.isNull(feedback.retracted_at))),
    )));

  return { enqueue, deliverNext, retract, recordRemoteRetraction, cutOver, commitLegacy, recordInstallation, installedRealFeedback };
};
