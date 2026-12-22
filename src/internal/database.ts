/**
 * A SQLite file opened through Effect SQL and brought to its current schema. Queries are effect-qb plans over table
 * definitions that carry each column's Effect schema. Hand-written SQL belongs only in a
 * `*-migrations.ts` file.
 */
import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-bun';
import { Context, Effect, Layer, Scheduler, Stream, type Scope } from 'effect';
import { SqlClient, type SqlError } from 'effect/sql';
import { Executor } from 'effect-qb/sqlite';

export interface Database {
  /** Runs one plan and decodes its rows by the schemas its columns carry. */
  readonly execute: Executor.QueryExecutor<never>['execute'];
  /**
   * Runs `work` in one write transaction, or in the one already open: everything it writes lands, or nothing does. It runs
   * through without a pause, so `work` waits for nothing outside the database.
   */
  readonly transaction: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | SqlError.SqlError, R>;
  /** Runs `work` once the open transaction commits, and never if it rolls back. With none open it runs now. */
  readonly afterCommit: (work: Effect.Effect<void>) => Effect.Effect<void>;
}

/** Each migration by `<number>_<name>`. A released one is never edited: a later change is a new migration. */
export type Migrations = Parameters<typeof SqliteMigrator.fromRecord>[0];

// A wait for a locked file blocks the event loop. A transaction that paused would hold the lock over whatever this process
// runs next on another connection, and neither could go on.
const withoutPausing = Effect.provideService(Scheduler.PreventSchedulerYield, true);

const databaseOf = (sql: SqlClient.SqlClient): Database => {
  const read: (query: { readonly sql: string; readonly params: ReadonlyArray<unknown> }) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, SqlError.SqlError> =
    (query) => sql.unsafe<Record<string, unknown>>(query.sql, [...query.params]);
  const executor = Executor.make({ driver: Executor.driver({ execute: read, stream: (query) => Stream.fromIterableEffect(read(query)) }) });
  return { execute: executor.execute, transaction: (work) => withoutPausing(sql.withTransaction(work)), afterCommit: sql.afterCommit };
};

/**
 * Opens a file until the scope closes and runs the migrations it has not had. Two owners of tables in one file each name
 * their own `migrationsTable`.
 */
export const openDatabase = ({ filename, migrations, migrationsTable }: {
  readonly filename: string; readonly migrations: Migrations; readonly migrationsTable: string;
}): Effect.Effect<Database, SqlError.SqlError | SqliteMigrator.MigrationError, Scope.Scope> => Effect.gen(function* () {
  const client = Context.get(yield* Layer.build(SqliteClient.layer({ filename })), SqlClient.SqlClient);
  yield* withoutPausing(Effect.provideService(SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(migrations), table: migrationsTable }), SqlClient.SqlClient, client));
  return databaseOf(client);
});

/** Opens a file this daemon only reads, which another owner writes and migrates. */
export const openToRead = (filename: string): Effect.Effect<Database, SqlError.SqlError, Scope.Scope> =>
  Effect.map(Layer.build(SqliteClient.layer({ filename, readonly: true })), (context) => databaseOf(Context.get(context, SqlClient.SqlClient)));

/** A database failure's own words, which name the statement's cause ("database is locked"), not only that one failed. */
export const databaseFailure = (error: unknown): string => {
  if (typeof error !== 'object' || error === null) return String(error);
  if ('reason' in error && typeof error.reason === 'object' && error.reason !== null && 'cause' in error.reason) return databaseFailure(error.reason.cause);
  if ('cause' in error && typeof error.cause === 'object' && error.cause !== null) return databaseFailure(error.cause);
  return 'message' in error ? String(error.message) : String(error);
};
