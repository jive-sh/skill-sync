import { Effect } from 'effect';
import { SqlClient } from 'effect/sql';
import type { Migrations } from '../database';

export const channelsMigrations: Migrations = {
  '1_channels': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE channels (channel TEXT PRIMARY KEY, answered_to TEXT NOT NULL)`;
  }),
};
