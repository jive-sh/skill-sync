/**
 * The watch's store on a file of its own, as the daemon opens it. A test looks through the file, or gives it the shape an
 * older release left, with a plain connection.
 */
import { expect, onTestFinished, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-bun';
import { Effect, Exit, pipe, Scope } from 'effect';
import { SqlClient } from 'effect/sql';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IDispatchExperiment } from '../dispatch/experiment';
import type { IHeld } from '../held';
import { openCommentStore } from '../store/impl';
import { openWatchDatabase } from '../watch-database';
import { watchDatabaseMigrations } from '../watch-database-migrations';
import { t3Only } from './fake-t3.test';

/** A new database file, removed as the test ends. */
export const emptyDatabase = (): Database => {
  const folder = mkdtempSync(path.join(tmpdir(), 'watch-store-'));
  const db = new Database(path.join(folder, 'comment-watch.db'));
  onTestFinished(() => {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return db;
};

/** The file of `db`, opened as the daemon opens it until the test ends. */
export const openedAsWatch = (db: Database) => {
  const scope = Scope.makeUnsafe();
  onTestFinished(() => Effect.runSync(Scope.close(scope, Exit.void)));
  return Effect.runSync(Scope.provide(openWatchDatabase(db.filename), scope));
};

export const openStore = (db: Database, held: IHeld, experiment: IDispatchExperiment = t3Only) =>
  Effect.runSync(openCommentStore({ database: openedAsWatch(db), held, experiment, now: Date.now() / 1000 }));

/** Forgets which migrations a file has had, as a file written before the store had any: the next open brings it up to date. */
export const beforeMigrations = (db: Database) => { db.run('DROP TABLE IF EXISTS comment_watch_migrations'); };

/** Brings a file an older release left up to date on a machine whose SQLite enforces foreign keys, or on one whose SQLite does not. */
export const upgrade = (db: Database, { foreignKeys }: { readonly foreignKeys: boolean }) => {
  beforeMigrations(db);
  Effect.runSync(pipe(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(watchDatabaseMigrations), table: 'comment_watch_migrations' });
  }), Effect.provide(SqliteClient.layer({ filename: db.filename }))));
};

test('a second store on the same file reads what the first wrote', () => {
  const db = emptyDatabase();
  const held: IHeld = { has: () => false, write: () => {}, read: () => '', remove: () => {} };
  const first = openStore(db, held);
  Effect.runSync(Effect.gen(() => first.claimReceipt({ source: 's', thread: 'one', at: 1, windowMs: 60_000 })));
  const claimedAgain = Effect.runSync(Effect.gen(() => openStore(db, held).claimReceipt({ source: 's', thread: 'one', at: 2, windowMs: 60_000 })));
  expect(claimedAgain).toBe(false);
});
