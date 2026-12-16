import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { keyOf } from '../key';
import { titleKey, titleSuggestion } from '../title';
import { Target, type SourceEvent, type SuggestedTitle } from '../source/interface';
import { WatchStoreError, type IThreadTitles } from './interface';
import { ACTIVE_POST } from './posts';

// A reply needs its own posted receipt. Recovery claims share one start receipt but have distinct attempts.
// Only the first title suggested for a message or attempt is reviewed, whichever agent's reply it came with,
// unless that reply was refused or sent back. A title a person chose is never replaced: the conversation had none,
// or the title shown with the event is the one the watch last gave it.
const ready = `FROM comment_title_suggestions s
  JOIN comment_posts p ON p.id = s.post_id
  JOIN comments c ON c.key = p.key
  LEFT JOIN comment_conversation_titles o ON o.key = c.key
  LEFT JOIN comment_titles_given g ON g.source = c.source AND g.conversation = o.conversation
  WHERE c.found = 'queued' AND s.finished_at IS NULL
    AND p.posted_post IS NOT NULL AND p.refused IS NULL
    AND (o.key IS NULL OR g.title_key = o.title_key) AND (
      (s.attempt = 0 AND p.purpose = 'reply') OR
      (p.purpose = 'acknowledgement' AND c.kind = 'plan approved' AND EXISTS (
        SELECT 1 FROM discord_attempts a WHERE a.key = c.key AND a.attempt = s.attempt
        AND a.claimed_at IS NOT NULL AND a.state IN ('running', 'completed')
        AND NOT EXISTS (SELECT 1 FROM discord_attempts later WHERE later.key = a.key AND later.attempt > a.attempt)
      )))
    AND NOT EXISTS (SELECT 1 FROM comment_title_suggestions earlier JOIN comment_posts post ON post.id = earlier.post_id
      WHERE post.key = c.key AND earlier.attempt = s.attempt AND earlier.rowid < s.rowid AND ${ACTIVE_POST})`;

interface Row {
  source: string; target: string; ref: string; conversation: string | null; titleKey: string | null;
  post: string; attempt: number; suggestion: string;
}

const targetOf = Schema.decodeUnknownSync(Schema.fromJsonString(Target));

/**
 * Versions 0.29.2 to 0.31.3 kept titles in tables named for Discord, the one source whose conversations they changed. Their
 * rows move into the tables every source shares, whole and in order, in one transaction, and the old tables go.
 */
const migrateDiscordTables = (db: Database) => {
  const has = (table: string) => db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
  db.transaction(() => {
    if (has('discord_overlong_titles')) {
      db.run('INSERT OR IGNORE INTO comment_title_overflows (post_id, words) SELECT post_id, words FROM discord_overlong_titles');
      db.run('DROP TABLE discord_overlong_titles');
    }
    if (has('discord_thread_origins')) {
      db.run('INSERT OR IGNORE INTO comment_conversation_titles (key, conversation, title_key) SELECT key, thread, name_hash FROM discord_thread_origins');
      if (has('discord_bot_titles')) {
        db.run(`INSERT OR IGNORE INTO comment_titles_given (source, conversation, title_key)
          SELECT c.source, b.thread, b.name_hash FROM discord_bot_titles b
          JOIN discord_thread_origins o ON o.thread = b.thread JOIN comments c ON c.key = o.key GROUP BY b.thread`);
        db.run('DROP TABLE discord_bot_titles');
      }
      // Before 0.31.1 the name a thread was started with was the only one the bot had given it.
      db.run(`INSERT OR IGNORE INTO comment_titles_given (source, conversation, title_key)
        SELECT c.source, o.thread, o.name_hash FROM discord_thread_origins o JOIN comments c ON c.key = o.key
        WHERE c.kind = 'comment' AND c.post = o.thread`);
      db.run('DROP TABLE discord_thread_origins');
    }
    if (has('discord_title_suggestions')) {
      db.run(`INSERT OR IGNORE INTO comment_title_suggestions (id, post_id, attempt, suggestion, finished_at, outcome)
        SELECT id, post_id, attempt, suggestion, finished_at, outcome FROM discord_title_suggestions ORDER BY rowid`);
      db.run('DROP TABLE discord_title_suggestions');
    }
  }).immediate();
};

export class SqliteThreadTitles implements IThreadTitles {
  private readonly sql;

  constructor(private readonly db: Database) {
    // Check style can run after restart. It needs only the count, never the rejected title.
    db.run(`CREATE TABLE IF NOT EXISTS comment_title_overflows (
      post_id TEXT PRIMARY KEY REFERENCES comment_posts (id), words INTEGER NOT NULL
    )`);
    // The event and draft files go away after delivery. Keep only the conversation's id and a fingerprint of its title then.
    db.run(`CREATE TABLE IF NOT EXISTS comment_conversation_titles (
      key TEXT PRIMARY KEY REFERENCES comments (key), conversation TEXT NOT NULL, title_key TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS comment_title_suggestions (
      id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES comment_posts (id), attempt INTEGER NOT NULL,
      suggestion TEXT NOT NULL, finished_at REAL, outcome TEXT, UNIQUE (post_id, attempt)
    )`);
    // A later comment or approval can arrive after someone changed a title. Only the title the watch started the
    // conversation with, or the last one its source confirmed applying, is the watch's own to replace.
    db.run(`CREATE TABLE IF NOT EXISTS comment_titles_given (
      source TEXT NOT NULL, conversation TEXT NOT NULL, title_key TEXT NOT NULL, PRIMARY KEY (source, conversation)
    )`);
    migrateDiscordTables(db);
    this.sql = {
      overflow: db.query<null, [string, number]>('INSERT INTO comment_title_overflows (post_id, words) VALUES (?, ?)'),
      found: db.query<null, [string, string, string]>('INSERT INTO comment_conversation_titles (key, conversation, title_key) VALUES (?, ?, ?)'),
      given: db.query<null, [string, string, string]>('INSERT OR IGNORE INTO comment_titles_given (source, conversation, title_key) VALUES (?, ?, ?)'),
      applied: db.query<null, [string, string, string, string]>(
        'UPDATE comment_titles_given SET title_key = ? WHERE source = ? AND conversation = ? AND title_key = ?'),
      suggest: db.query<null, [string, string, number, string]>(
        'INSERT INTO comment_title_suggestions (id, post_id, attempt, suggestion) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'),
      pending: db.query<{ id: string }, []>(`SELECT s.id ${ready} ORDER BY s.rowid`),
      get: db.query<Row, [string]>(`SELECT c.source, c.target, c.ref, o.conversation, o.title_key AS titleKey,
        p.posted_post AS post, s.attempt, s.suggestion ${ready} AND s.id = ?`),
      finish: db.query<null, [number, string, string]>(
        "UPDATE comment_title_suggestions SET finished_at = ?, outcome = ?, suggestion = '' WHERE id = ? AND finished_at IS NULL"),
    };
  }

  /** These writes join the transaction that accepts the event, reply or claim. */
  recordOverflow({ id, words }: { id: string; words: number }) {
    this.sql.overflow.run(id, words);
  }

  capture({ key, source, title }: { key: string; source: string; title: NonNullable<SourceEvent['conversationTitle']> }) {
    const found = titleKey({ conversation: title.conversation, title: title.title });
    this.sql.found.run(key, title.conversation, found);
    if (title.givenByWatch) this.sql.given.run(source, title.conversation, found);
  }

  suggest({ id, name, attempt }: { id: string; name: string; attempt: number }) {
    const maybeName = titleSuggestion(name);
    if (Option.isSome(maybeName)) this.sql.suggest.run(keyOf({ of: id, id: String(attempt) }), id, attempt, maybeName.value);
  }

  *pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt(() => this.sql.pending.all().map((r) => r.id));
  }

  *get(id: string): Effect.fn.Return<Option.Option<SuggestedTitle>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.get.get(id)), ({ source, target, ref, conversation, titleKey: found, post, attempt, suggestion }) => ({
      source, ref, target: targetOf(target), post, claim: attempt > 0, suggestion,
      maybeFound: conversation === null || found === null ? Option.none() : Option.some({ conversation, titleKey: found }),
    })));
  }

  *finish({ id, outcome, applied, at }: { id: string; outcome: string; applied: boolean; at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.db.transaction(() => {
      const row = applied ? this.sql.get.get(id) : null;
      if (row !== null && row.conversation !== null && row.titleKey !== null) {
        this.sql.applied.run(titleKey({ conversation: row.conversation, title: row.suggestion }), row.source, row.conversation, row.titleKey);
      }
      this.sql.finish.run(at, outcome, id);
    }).immediate());
  }

  private attempt<A>(work: () => A) {
    return Effect.try({ try: work, catch: (e) => new WatchStoreError({ reason: `thread title: ${String(e)}` }) });
  }
}
