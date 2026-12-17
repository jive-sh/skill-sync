/**
 * THE HARNESS LOG: every message the agent harness and an agent exchanged, verbatim, in a SQLite file of its own
 * (`~/.jive/comment-watch/harness-log.db`), with a full-text index over the words in each message. Nothing is summarized
 * or dropped as it is written: what matters is decided by whoever searches the log later, which is how
 * https://hatchery.build/blog/the-bitter-lesson-for-agent-memory#deferring-compression-until-query-time says to keep an
 * agent's memory. Nothing else is written to the file, so its size is the log's whole footprint, and deleting it loses
 * only the log: the next session makes it again.
 */
import { Database } from 'bun:sqlite';
import { Data, Effect } from 'effect';
import fs from 'node:fs';

const SCHEMA = [
  // One agent session: one inference subscription's attempt at one delivery's draft.
  `CREATE TABLE IF NOT EXISTS sessions (
    session TEXT PRIMARY KEY, delivery TEXT NOT NULL, subscription TEXT NOT NULL, started_at REAL NOT NULL
  )`,
  // `message` is the JSON-RPC message exactly as it crossed the connection; `words` is every string in it, one a line,
  // which the full-text index reads, since a message's escaped newlines would otherwise run words together.
  `CREATE TABLE IF NOT EXISTS messages (
    position INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions (session),
    direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')), at REAL NOT NULL, message TEXT NOT NULL, words TEXT NOT NULL
  )`,
  "CREATE VIRTUAL TABLE IF NOT EXISTS messages_search USING fts5 (words, content = 'messages', content_rowid = 'position')",
  `CREATE TRIGGER IF NOT EXISTS messages_indexed AFTER INSERT ON messages BEGIN
    INSERT INTO messages_search (rowid, words) VALUES (new.position, new.words);
  END`,
];

export class HarnessLogError extends Data.TaggedError('HarnessLogError')<{ readonly reason: string }> {}

/** Who sent a message: the harness (`sent`) or the agent (`received`). */
export type Direction = 'sent' | 'received';

/** A message the search found, with where it sits in the log. */
export interface FoundMessage {
  readonly position: number;
  readonly session: string;
  readonly delivery: string;
  readonly subscription: string;
  readonly direction: Direction;
  /** Unix seconds. */
  readonly at: number;
  /** The message as it crossed the connection. */
  readonly message: string;
  /** The words around the match, the matched words in [brackets]. */
  readonly snippet: string;
}

/** Writes one agent session's messages into the log as they cross. */
export interface SessionRecorder {
  /** Writes one message. Throws `HarnessLogError` where the log cannot be written, which fails the connection: no turn runs unlogged. */
  record(input: { readonly direction: Direction; readonly message: unknown }): void;
  close(): void;
}

export interface IHarnessLog {
  /** Opens the log for one agent session, making the file where there is none, and records the session. */
  begin(session: { readonly session: string; readonly delivery: string; readonly subscription: string }): Effect.fn.Return<SessionRecorder, HarnessLogError>;
  /** The messages whose words match an FTS5 query (https://sqlite.org/fts5.html#full_text_query_syntax), best match first. */
  search(input: { readonly query: string; readonly limit: number }): Effect.fn.Return<ReadonlyArray<FoundMessage>, HarnessLogError>;
}

/** Every string in a JSON value, depth first, one a line: an id, a method and a message's text alike. Pure. */
export const wordsOf = (value: unknown): string => {
  const found: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') found.push(v);
    else if (Array.isArray(v)) for (const item of v) walk(item);
    else if (typeof v === 'object' && v !== null) for (const item of Object.values(v)) walk(item);
  };
  walk(value);
  return found.join('\n');
};

const failed = (what: string) => (e: unknown) => new HarnessLogError({ reason: `could not ${what}: ${e instanceof Error ? e.message : String(e)}` });

export class SqliteHarnessLog implements IHarnessLog {
  constructor(private readonly file: string, private readonly now: () => number) {}

  *begin(session: { readonly session: string; readonly delivery: string; readonly subscription: string }): Effect.fn.Return<SessionRecorder, HarnessLogError> {
    const { file, now } = this;
    // Opened for each session, never held: a file deleted between sessions is made again, not written to unlinked.
    const db = yield* Effect.try({ try: () => new Database(file, { create: true }), catch: failed(`open ${file}`) });
    return yield* Effect.try({
      try: (): SessionRecorder => {
        // Two turns of different conversations can write at once, each on its own connection.
        db.run('PRAGMA busy_timeout = 5000');
        db.run('PRAGMA synchronous = NORMAL');
        for (const statement of SCHEMA) db.run(statement);
        db.query('INSERT INTO sessions (session, delivery, subscription, started_at) VALUES (?, ?, ?, ?)').run(session.session, session.delivery, session.subscription, now());
        const insert = db.query<null, [string, Direction, number, string, string]>('INSERT INTO messages (session, direction, at, message, words) VALUES (?, ?, ?, ?, ?)');
        return {
          record: ({ direction, message }) => {
            try {
              insert.run(session.session, direction, now(), JSON.stringify(message), wordsOf(message));
            } catch (e) {
              throw failed(`write to ${file}`)(e);
            }
          },
          close: () => db.close(),
        };
      },
      catch: (e) => {
        db.close();
        return failed(`start a session in ${file}`)(e);
      },
    });
  }

  *search({ query, limit }: { readonly query: string; readonly limit: number }): Effect.fn.Return<ReadonlyArray<FoundMessage>, HarnessLogError> {
    const { file } = this;
    if (!fs.existsSync(file)) return [];
    return yield* Effect.try({
      try: () => {
        const db = new Database(file, { readonly: true });
        try {
          db.run('PRAGMA busy_timeout = 5000');
          return db.query<FoundMessage, [string, number]>(`SELECT m.position, m.session, s.delivery, s.subscription, m.direction, m.at, m.message,
              snippet(messages_search, 0, '[', ']', '…', 12) AS snippet
            FROM messages_search JOIN messages m ON m.position = messages_search.rowid JOIN sessions s USING (session)
            WHERE messages_search MATCH ? ORDER BY rank LIMIT ?`).all(query, limit);
        } finally {
          db.close();
        }
      },
      catch: failed(`search ${file}`),
    });
  }
}
