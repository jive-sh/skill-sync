import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { keyOf } from '../key';
import { titleSuggestion } from '../source/discord-channel/title';
import { Target, type SourceEvent, type ThreadTitle } from '../source/interface';
import { WatchStoreError, type IThreadTitles } from './interface';
import { ACTIVE_POST } from './posts';

// A reply needs its own posted receipt. Recovery claims share one start receipt but have distinct attempts.
// Only the first title suggested for a message or attempt is reviewed, whichever agent's reply it came with,
// unless that reply was refused or sent back.
const ready = `FROM discord_title_suggestions s
  JOIN comment_posts p ON p.id = s.post_id
  JOIN comments c ON c.key = p.key
  JOIN discord_thread_origins o ON o.key = c.key
  JOIN discord_bot_titles b ON b.thread = o.thread AND b.name_hash = o.name_hash
  WHERE c.source = 'discord' AND c.found = 'queued' AND s.finished_at IS NULL
    AND p.posted_post IS NOT NULL AND p.refused IS NULL AND (
      (s.attempt = 0 AND c.kind IN ('comment', 'reaction') AND p.purpose = 'reply') OR
      (p.purpose = 'acknowledgement' AND c.kind = 'plan approved' AND EXISTS (
        SELECT 1 FROM discord_attempts a WHERE a.key = c.key AND a.attempt = s.attempt
        AND a.claimed_at IS NOT NULL AND a.state IN ('running', 'completed')
        AND NOT EXISTS (SELECT 1 FROM discord_attempts later WHERE later.key = a.key AND later.attempt > a.attempt)
      )))
    AND NOT EXISTS (SELECT 1 FROM discord_title_suggestions earlier JOIN comment_posts post ON post.id = earlier.post_id
      WHERE post.key = c.key AND earlier.attempt = s.attempt AND earlier.rowid < s.rowid AND ${ACTIVE_POST})`;

interface Row {
  thread: string; parent: string; guild: string; bot: string; nameHash: string;
  target: string; ref: string; post: string; attempt: number; suggestion: string;
}

const targetOf = Schema.decodeUnknownSync(Schema.fromJsonString(Target));

export class SqliteThreadTitles implements IThreadTitles {
  private readonly sql;

  constructor(private readonly db: Database) {
    // Check style can run after restart. It needs only the count, never the rejected title.
    db.run(`CREATE TABLE IF NOT EXISTS discord_overlong_titles (
      post_id TEXT PRIMARY KEY REFERENCES comment_posts (id), words INTEGER NOT NULL
    )`);
    // The event and draft files go away after delivery. Keep only IDs and a fingerprint of the name seen then.
    db.run(`CREATE TABLE IF NOT EXISTS discord_thread_origins (
      key TEXT PRIMARY KEY REFERENCES comments (key), thread TEXT NOT NULL, parent TEXT NOT NULL,
      guild TEXT NOT NULL, bot TEXT NOT NULL, name_hash TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS discord_title_suggestions (
      id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES comment_posts (id), attempt INTEGER NOT NULL,
      suggestion TEXT NOT NULL, finished_at REAL, outcome TEXT, UNIQUE (post_id, attempt)
    )`);
    // A later comment or approval can arrive after someone edited the bot's thread.
    // Only the starter's generated name or a confirmed bot rename is ours to replace.
    db.run(`CREATE TABLE IF NOT EXISTS discord_bot_titles (
      thread TEXT PRIMARY KEY, name_hash TEXT NOT NULL
    )`);
    db.run(`INSERT OR IGNORE INTO discord_bot_titles (thread, name_hash)
      SELECT o.thread, o.name_hash FROM discord_thread_origins o JOIN comments c ON c.key = o.key
      WHERE c.kind = 'comment' AND c.post = o.thread`);
    this.sql = {
      overflow: db.query<null, [string, number]>('INSERT INTO discord_overlong_titles (post_id, words) VALUES (?, ?)'),
      capture: db.query<null, [string, string, string, string, string, string]>(
        'INSERT INTO discord_thread_origins (key, thread, parent, guild, bot, name_hash) VALUES (?, ?, ?, ?, ?, ?)'),
      starter: db.query<null, [string, string]>('INSERT OR IGNORE INTO discord_bot_titles (thread, name_hash) VALUES (?, ?)'),
      renamed: db.query<null, [string, string, string]>('UPDATE discord_bot_titles SET name_hash = ? WHERE thread = ? AND name_hash = ?'),
      suggest: db.query<null, [string, number, string, string]>(`
        INSERT INTO discord_title_suggestions (id, post_id, attempt, suggestion)
        SELECT ?, p.id, ?, ? FROM comment_posts p JOIN discord_thread_origins o ON o.key = p.key
        JOIN discord_bot_titles b ON b.thread = o.thread AND b.name_hash = o.name_hash
        WHERE p.id = ? ON CONFLICT DO NOTHING`),
      pending: db.query<{ id: string }, []>(`SELECT s.id ${ready} ORDER BY s.rowid`),
      get: db.query<Row, [string]>(`SELECT o.thread, o.parent, o.guild, o.bot, o.name_hash AS nameHash,
        c.target, c.ref, p.posted_post AS post, s.attempt, s.suggestion ${ready} AND s.id = ?`),
      finish: db.query<null, [number, string, string]>(
        "UPDATE discord_title_suggestions SET finished_at = ?, outcome = ?, suggestion = '' WHERE id = ? AND finished_at IS NULL"),
    };
  }

  /** These writes join the transaction that accepts the event, plan or claim. */
  recordOverflow({ id, words }: { id: string; words: number }) {
    this.sql.overflow.run(id, words);
  }

  capture({ key, thread, starter }: { key: string; thread: NonNullable<SourceEvent['discordThread']>; starter: boolean }) {
    const hash = keyOf({ of: thread.thread, id: thread.name });
    this.sql.capture.run(key, thread.thread, thread.parent, thread.guild, thread.bot, hash);
    if (starter) this.sql.starter.run(thread.thread, hash);
  }

  suggest({ id, name, attempt }: { id: string; name: string; attempt: number }) {
    const maybeName = titleSuggestion(name);
    if (Option.isSome(maybeName)) this.sql.suggest.run(keyOf({ of: id, id: String(attempt) }), attempt, maybeName.value, id);
  }

  *pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt(() => this.sql.pending.all().map((r) => r.id));
  }

  *get(id: string): Effect.fn.Return<Option.Option<ThreadTitle>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.get.get(id)), ({ target, ref, post, attempt, suggestion, ...original }) =>
      ({ original, target: targetOf(target), ref, post, claim: attempt > 0, suggestion })));
  }

  *finish({ id, outcome, at }: { id: string; outcome: string; at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.db.transaction(() => {
      if (outcome === 'renamed') {
        const row = this.sql.get.get(id);
        if (row) this.sql.renamed.run(keyOf({ of: row.thread, id: row.suggestion }), row.thread, row.nameHash);
      }
      this.sql.finish.run(at, outcome, id);
    }).immediate());
  }

  private attempt<A>(work: () => A) {
    return Effect.try({ try: work, catch: (e) => new WatchStoreError({ reason: `thread title: ${String(e)}` }) });
  }
}
