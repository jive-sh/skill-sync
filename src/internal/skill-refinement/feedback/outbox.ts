import { Data, Effect, pipe } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import { databaseFailure, openDatabase, type Database } from '../../database';
import { outboxMigrations } from './outbox-migrations';

export interface FeedbackToSend {
  readonly item: string;
  readonly text: string;
  readonly earlierTries?: string;
}

export class OutboxError extends Data.TaggedError('OutboxError')<{ readonly reason: string }> {
  override get message(): string { return this.reason; }
}

const feedback = Table.make('feedback_outbox', {
  item: Column.text().pipe(Column.primaryKey),
  text: Column.text(),
  earlier_tries: Column.text().pipe(Column.nullable),
  remote_task: Column.text().pipe(Column.nullable),
});
const cutover = Table.make('legacy_refinement_cutover', { done: Column.int().pipe(Column.primaryKey) });
const proof = Table.make('managed_refinement_proof', { task: Column.text().pipe(Column.primaryKey) });

const attempt = <A, E, R>(what: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, OutboxError, R> =>
  Effect.mapError(work, (e) => (e instanceof OutboxError ? e : new OutboxError({ reason: `${what}: ${databaseFailure(e)}` })));

/** The outbox's own file, dedicated to the managed worker and separate from the legacy intake and engine. */
export const openOutboxDatabase = (filename: string) =>
  attempt('the feedback outbox could not be opened', openDatabase({ filename, migrations: outboxMigrations, migrationsTable: 'feedback_outbox_migrations' }));

export const makeFeedbackOutbox = ({ execute, transaction }: Database) => {
  const enqueue = ({ item, text, earlierTries }: FeedbackToSend) => attempt(`Feedback ${item} could not be queued`, transaction(Effect.gen(function* () {
    const [previous] = yield* execute(pipe(
      Query.select({ text: feedback.text, earlierTries: feedback.earlier_tries }), Query.from(feedback), Query.where(Query.eq(feedback.item, item)),
    ));
    if (previous === undefined) {
      yield* execute(Query.insert(feedback, { item, text, earlier_tries: earlierTries ?? null }));
    } else if (previous.text !== text || previous.earlierTries !== (earlierTries ?? null)) {
      return yield* new OutboxError({ reason: `Feedback ${item} is already queued with different content` });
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

  /** Sends the oldest item not yet acknowledged; false when there is none. A failure of `send` is passed on as it came. */
  const deliverNext = (send: (item: FeedbackToSend) => Promise<{ readonly task: string }>): Effect.Effect<boolean, unknown> => Effect.gen(function* () {
    const [row] = yield* attempt('the feedback outbox could not be read', execute(pipe(
      Query.select({ item: feedback.item, text: feedback.text, earlierTries: feedback.earlier_tries }),
      Query.from(feedback), Query.where(Query.isNull(feedback.remote_task)), Query.orderBy(feedback.item), Query.limit(1),
    )));
    if (row === undefined) return false;
    const { task } = yield* Effect.tryPromise({
      try: () => send({ item: row.item, text: row.text, ...(row.earlierTries === null ? {} : { earlierTries: row.earlierTries }) }),
      catch: (cause) => cause,
    });
    if (typeof task !== 'string' || task.length === 0) return yield* new OutboxError({ reason: 'Feedback acknowledgement did not name a task' });
    yield* attempt(`the receipt of ${row.item} could not be recorded`, execute(pipe(
      Query.update(feedback, { remote_task: task }), Query.where(Query.and(Query.eq(feedback.item, row.item), Query.isNull(feedback.remote_task))),
    )));
    return true;
  });

  return { enqueue, deliverNext, cutOver, commitLegacy, recordInstallation, installedRealFeedback };
};
