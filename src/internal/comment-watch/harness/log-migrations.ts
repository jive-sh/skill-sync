import { Effect } from 'effect';
import { SqlClient } from 'effect/sql';
import type { Migrations } from '../../database';

export const harnessLogMigrations: Migrations = {
  // The tables may already be there, from before this file recorded its migrations.
  '1_sessions_and_messages': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // One agent session: one inference subscription's attempt at one delivery's draft.
    yield* sql`CREATE TABLE IF NOT EXISTS sessions (
      session TEXT PRIMARY KEY, delivery TEXT NOT NULL, subscription TEXT NOT NULL, started_at REAL NOT NULL
    )`;
    // `message` is the JSON-RPC message exactly as it crossed the connection; `words` is every string in it, one a line,
    // which the full-text index reads, since a message's escaped newlines would otherwise run words together.
    yield* sql`CREATE TABLE IF NOT EXISTS messages (
      position INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions (session),
      direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')), at REAL NOT NULL, message TEXT NOT NULL, words TEXT NOT NULL
    )`;
    yield* sql`CREATE VIRTUAL TABLE IF NOT EXISTS messages_search USING fts5 (words, content = 'messages', content_rowid = 'position')`;
    yield* sql`CREATE TRIGGER IF NOT EXISTS messages_indexed AFTER INSERT ON messages BEGIN
      INSERT INTO messages_search (rowid, words) VALUES (new.position, new.words);
    END`;
  }),
};
