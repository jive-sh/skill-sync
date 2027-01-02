import { Array as EffectArray, Effect, Option } from 'effect';
import { SqlClient } from 'effect/sql';
import type { Migrations } from '../database';

export const reviewJobsMigrations: Migrations = {
  // The tables may already be there, from before this file recorded its migrations.
  '1_review_jobs': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS scans (scope TEXT PRIMARY KEY, login TEXT NOT NULL, cursors TEXT NOT NULL)`;
    yield* sql`CREATE TABLE IF NOT EXISTS intake (
      scope TEXT NOT NULL, channel TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL,
      PRIMARY KEY (scope, channel, repository, number)
    )`;
    yield* sql`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, thread TEXT, revision TEXT, brief TEXT, done INTEGER NOT NULL, review_owner TEXT, publish_owner TEXT
    )`;
    yield* sql`CREATE TABLE IF NOT EXISTS review_selections (
      approval TEXT NOT NULL, position INTEGER NOT NULL, job TEXT NOT NULL, owner TEXT NOT NULL, outcome TEXT, task TEXT,
      PRIMARY KEY (approval, position)
    )`;
    const lacks = Effect.fnUntraced(function* ({ table, column }: { readonly table: string; readonly column: string }) {
      return (yield* sql`SELECT 1 FROM pragma_table_info(${table}) WHERE name = ${column}`).length === 0;
    });
    // Pre-approval jobs keep their automatic input union and existing receipts.
    if (yield* lacks({ table: 'jobs', column: 'review_owner' })) yield* sql`ALTER TABLE jobs ADD COLUMN review_owner TEXT`;
    if (yield* lacks({ table: 'jobs', column: 'publish_owner' })) yield* sql`ALTER TABLE jobs ADD COLUMN publish_owner TEXT`;
    if (yield* lacks({ table: 'review_selections', column: 'task' })) yield* sql`ALTER TABLE review_selections ADD COLUMN task TEXT`;
    // A task saved before PR Watch kept its own records names a run in another workflow's. The next read of the selection
    // records a new one, and its threads stay as they are. Versions 0.33.0 to 0.35.0 marked a file whose tasks are already its own.
    const markedRows = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
    if (Option.exists(EffectArray.head(markedRows), (marked) => marked.user_version === 0)) {
      yield* sql`UPDATE review_selections SET task = NULL`;
    }
  }),
};
