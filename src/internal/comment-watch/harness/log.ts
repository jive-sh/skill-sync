/**
 * THE HARNESS LOG: every message the agent harness and an agent exchanged, verbatim, in a SQLite file of its own
 * (`~/.jive/comment-watch/harness-log.db`), with a full-text index over the words in each message. Nothing is summarized
 * or dropped as it is written: what matters is decided by whoever searches the log later, which is how
 * https://hatchery.build/blog/the-bitter-lesson-for-agent-memory#deferring-compression-until-query-time says to keep an
 * agent's memory. The file holds only the log and the record of its migrations, so its size is the log's whole footprint, and
 * deleting it loses only the log: the next session makes it again.
 */
import { Data, Effect, Option, pipe, Schema, type Scope } from 'effect';
import { Column, Fragment, Query, Table, Type } from 'effect-qb';
import fs from 'node:fs';
import { databaseFailure, openDatabase, openToRead } from '../../database';
import { harnessLogMigrations } from './log-migrations';

const sessions = Table.make('sessions', {
  session: Column.text().pipe(Column.primaryKey),
  delivery: Column.text(),
  subscription: Column.text(),
  started_at: Column.real(),
});

const messages = Table.make('messages', {
  // SQLite numbers each message as it is inserted. Never written.
  position: Column.int().pipe(Column.generated(Query.literal(0))),
  session: Column.text(),
  direction: Column.custom(Schema.Literals(['sent', 'received']), Type.text()),
  at: Column.real(),
  message: Column.text(),
  words: Column.text(),
});

const messagesSearch = Table.make('messages_search', { rowid: Column.int(), words: Column.text(), rank: Column.real() });

const FOUND = pipe(
  Query.select({
    position: messages.position, session: messages.session, delivery: sessions.delivery, subscription: sessions.subscription,
    direction: messages.direction, at: messages.at, message: messages.message,
    // effect-qb has no form of FTS5's `snippet` and MATCH.
    snippet: Fragment.expression({ dbType: Type.text(), schema: Schema.String, nullability: 'never' })`snippet(${Fragment.identifier('messages_search')}, 0, '[', ']', '…', 12)`,
  }),
  Query.from(messages), Query.innerJoin(messagesSearch, Query.eq(messagesSearch.rowid, messages.position)), Query.innerJoin(sessions, Query.eq(sessions.session, messages.session)),
  Query.orderBy(messagesSearch.rank),
);
const matches = (query: string) =>
  Fragment.expression({ dbType: Type.boolean(), schema: Schema.Boolean, nullability: 'never' })`${messagesSearch.words} MATCH ${Query.literal(query)}`;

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
  /** Writes one message. A turn whose log cannot be written fails: none runs unlogged. */
  record(input: { readonly direction: Direction; readonly message: unknown }): Effect.fn.Return<void, HarnessLogError>;
}

export interface IHarnessLog {
  /** Opens the log for one agent session, until its scope closes, making the file where there is none, and records the session. */
  begin(session: { readonly session: string; readonly delivery: string; readonly subscription: string }): Effect.fn.Return<SessionRecorder, HarnessLogError, Scope.Scope>;
  /** The messages whose words match an FTS5 query (https://sqlite.org/fts5.html#full_text_query_syntax), best match first. */
  search(input: { readonly query: string; readonly limit: number }): Effect.fn.Return<ReadonlyArray<FoundMessage>, HarnessLogError>;
}

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && Option.isSome(Option.fromNullOr(value));

/** Every string in a JSON value, depth first, one a line: an id, a method and a message's text alike. Pure. */
export const wordsOf = (value: unknown): string => {
  const found: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') found.push(v);
    else if (Array.isArray(v)) for (const item of v) walk(item);
    else if (isObject(v)) for (const item of Object.values(v)) walk(item);
  };
  walk(value);
  return found.join('\n');
};

const attempt = <A, E, R>(what: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, HarnessLogError, R> =>
  Effect.mapError(work, (error) => new HarnessLogError({ reason: `could not ${what}: ${databaseFailure(error)}` }));

export class SqliteHarnessLog implements IHarnessLog {
  constructor(private readonly file: string, private readonly now: () => number) {}

  *begin({ session, delivery, subscription }: Parameters<IHarnessLog['begin']>[0]): Effect.fn.Return<SessionRecorder, HarnessLogError, Scope.Scope> {
    const { file, now } = this;
    // Opened for each session, never held: a file deleted between sessions is made again, not written to unlinked.
    const database = yield* attempt(`open ${file}`, openDatabase({ filename: file, migrations: harnessLogMigrations, migrationsTable: 'harness_log_migrations' }));
    yield* attempt(`start a session in ${file}`, database.execute(Query.insert(sessions, { session, delivery, subscription, started_at: now() })));
    return {
      *record({ direction, message }) {
        yield* attempt(`write to ${file}`, database.execute(Query.insert(messages, { session, direction, at: now(), message: JSON.stringify(message), words: wordsOf(message) })));
      },
    };
  }

  *search({ query, limit }: Parameters<IHarnessLog['search']>[0]): Effect.fn.Return<ReadonlyArray<FoundMessage>, HarnessLogError> {
    const { file } = this;
    if (!fs.existsSync(file)) return [];
    return yield* attempt(`search ${file}`, Effect.scoped(Effect.flatMap(
      openToRead(file), (database) => database.execute(pipe(FOUND, Query.where(matches(query)), Query.limit(limit))),
    )));
  }
}
