import { Effect } from 'effect';
import { SqlClient } from 'effect/sql';
import type { Migrations } from './database';

export const workflowLimitsMigrations: Migrations = {
  // The table may already be there, from before this file recorded its migrations.
  '1_workflow_budgets': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)`;
  }),
};
