import { Effect } from 'effect';
import { SqlClient } from 'effect/sql';
import type { Migrations } from '../../database';

export const outboxMigrations: Migrations = {
  // Each table may already be there, from before this file recorded its migrations.
  '1_feedback_outbox': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS feedback_outbox (
      item TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      earlier_tries TEXT,
      remote_task TEXT
    )`;
    yield* sql`CREATE TABLE IF NOT EXISTS legacy_refinement_cutover (done INTEGER PRIMARY KEY CHECK (done = 1))`;
    yield* sql`CREATE TABLE IF NOT EXISTS managed_refinement_proof (task TEXT PRIMARY KEY)`;
  }),
};
