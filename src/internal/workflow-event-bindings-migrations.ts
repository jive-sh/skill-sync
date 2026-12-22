import { Effect } from 'effect';
import { SqlClient } from 'effect/sql';
import type { Migrations } from './database';

export const workflowEventBindingsMigrations: Migrations = {
  // The table may already be there, from before this file recorded its migrations. Nothing has used `approval` since 0.39.0.
  '1_workflow_event_bindings': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS workflow_event_bindings (
      request TEXT PRIMARY KEY, approval TEXT UNIQUE, fingerprint TEXT NOT NULL,
      arrived INTEGER NOT NULL
    )`;
  }),
};
