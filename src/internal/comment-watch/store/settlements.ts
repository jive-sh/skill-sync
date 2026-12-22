import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { keyOf } from '../key';
import { Target, type SettleSignal } from '../source/interface';
import { WatchStoreError, type ISettlements, type KeptSignal } from './interface';

interface SignalRow {
  key: string; source: string; discussion: string; conversation: string; ref: string; target: string; url: string; said: string; again: number;
}

const targetOf = Schema.decodeUnknownSync(Schema.fromJsonString(Target));

/** What a signal to settle a discussion again says it was, for the step's record. */
export const SETTLED_AGAIN = 'a comment after the discussion was settled';

/**
 * Whether signal `s` makes its discussion settled: it settled it, or it was taken and is not acted on yet. A person's signal
 * always wins, so from the moment it is taken nothing more in the discussion goes to an agent; only a source's refusal, which
 * finishes it unsettled, leaves the discussion open.
 */
const SETTLING = 's.again = 0 AND (s.settled = 1 OR s.finished_at IS NULL)';

/** Whether the discussion of the comment whose key is `key` (an SQL expression) is settled, as `SETTLING` says. */
export const inSettledDiscussion = (key: string) => `EXISTS (SELECT 1 FROM comment_event_conversations e
  JOIN comment_settle_signals s ON s.source = e.source AND s.discussion = e.conversation WHERE e.key = ${key} AND ${SETTLING})`;

/**
 * Each settle signal a source gave, once, with what became of it, and the conversation each event found is in. A discussion
 * is settled by one signal at most: the database holds that, whatever runs or retries. A signal to settle it again, after the
 * watch answered a comment there, has its source settle it once more and never counts as its settlement.
 */
export class SqliteSettlements implements ISettlements {
  private readonly sql;

  constructor(db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS comment_settle_signals (
      key TEXT PRIMARY KEY, source TEXT NOT NULL, discussion TEXT NOT NULL, conversation TEXT NOT NULL, ref TEXT NOT NULL,
      target TEXT NOT NULL, url TEXT NOT NULL, said TEXT NOT NULL, open TEXT, found_at REAL NOT NULL,
      finished_at REAL, outcome TEXT, settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)), resume_at REAL,
      again INTEGER NOT NULL DEFAULT 0 CHECK (again IN (0, 1))
    )`);
    if (db.query("SELECT 1 FROM pragma_table_info('comment_settle_signals') WHERE name = 'resume_at'").get() === null) {
      db.run('ALTER TABLE comment_settle_signals ADD COLUMN resume_at REAL');
    }
    // Since 0.31.36 a signal can settle its discussion again; `open` is kept only for signals from before.
    if (db.query("SELECT 1 FROM pragma_table_info('comment_settle_signals') WHERE name = 'again'").get() === null) {
      db.run('ALTER TABLE comment_settle_signals ADD COLUMN again INTEGER NOT NULL DEFAULT 0 CHECK (again IN (0, 1))');
    }
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS comment_discussions_settled ON comment_settle_signals (source, discussion) WHERE settled = 1');
    // Events found before 0.31.10 have no conversation here.
    db.run(`CREATE TABLE IF NOT EXISTS comment_event_conversations (
      key TEXT PRIMARY KEY REFERENCES comments (key), source TEXT NOT NULL, conversation TEXT NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS comment_event_conversations_of ON comment_event_conversations (source, conversation)');
    const columns = 'key, source, discussion, conversation, ref, target, url, said';
    this.sql = {
      signal: db.query<null, [string, string, string, string, string, string, string, string, number]>(
        `INSERT INTO comment_settle_signals (${columns}, found_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING`),
      place: db.query<null, [string, string, string]>('INSERT INTO comment_event_conversations (key, source, conversation) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING'),
      pending: db.query<{ key: string }, [number]>('SELECT key FROM comment_settle_signals WHERE finished_at IS NULL AND (resume_at IS NULL OR resume_at <= ?) ORDER BY found_at, rowid'),
      next: db.query<{ at: number }, [number]>('SELECT resume_at AS at FROM comment_settle_signals WHERE finished_at IS NULL AND resume_at > ? ORDER BY resume_at LIMIT 1'),
      get: db.query<SignalRow, [string, number]>(`SELECT ${columns}, again FROM comment_settle_signals WHERE key = ? AND finished_at IS NULL AND (resume_at IS NULL OR resume_at <= ?)`),
      settledBy: db.query<{ outcome: string }, [string, string, string]>(`SELECT outcome FROM comment_settle_signals
        WHERE source = ? AND discussion = ? AND (key <> ? OR finished_at IS NOT NULL) AND settled = 1`),
      isSettled: db.query<{ key: string }, [string, string]>(`SELECT key FROM comment_settle_signals s WHERE source = ? AND discussion = ? AND ${SETTLING}`),
      inSettled: db.query<{ key: string }, [string]>(`SELECT 1 AS key WHERE ${inSettledDiscussion('?1')}`),
      settling: db.query<{ key: string }, [string]>(`SELECT s.key FROM comment_event_conversations e JOIN comment_settle_signals s
        ON s.source = e.source AND s.discussion = e.conversation WHERE e.key = ? AND s.again = 0 AND s.finished_at IS NULL`),
      // The discussion a comment is in is its conversation where it is settled whole: a thread, or a comment and its replies.
      again: db.query<null, [string, number, string, string]>(`INSERT INTO comment_settle_signals (${columns}, found_at, again)
        SELECT ?1, s.source, s.discussion, s.conversation, s.ref, s.target, s.url, '${SETTLED_AGAIN}', ?2, 1
        FROM comment_event_conversations e JOIN comment_settle_signals s ON s.source = e.source AND s.discussion = e.conversation AND s.settled = 1
        WHERE e.key = ?3 AND e.source = ?4 ON CONFLICT (key) DO NOTHING`),
      advance: db.query<null, [string, string, number | null, string, string]>(
        'UPDATE comment_settle_signals SET ref = ?, outcome = ?, resume_at = ?, settled = 1 - again WHERE key = ? AND ref = ? AND finished_at IS NULL'),
      finish: db.query<null, [number, string, number, string]>(
        'UPDATE comment_settle_signals SET finished_at = ?, outcome = ?, settled = ? * (1 - again) WHERE key = ? AND finished_at IS NULL'),
    };
  }

  /** These writes join the transaction that takes a listing, with its events and its cursor. */
  capture({ source, signal, at }: { readonly source: string; readonly signal: SettleSignal; readonly at: number }) {
    const { key, discussion, conversation, ref, target, url, said } = signal;
    this.sql.signal.run(key, source, discussion, conversation, ref, JSON.stringify(target), url, said, at);
  }

  place({ key, source, conversation }: { readonly key: string; readonly source: string; readonly conversation: string }) {
    this.sql.place.run(key, source, conversation);
  }

  isSettled({ source, discussion }: Parameters<ISettlements['isSettled']>[0]): boolean {
    return this.sql.isSettled.get(source, discussion) !== null;
  }

  isInSettledDiscussion(key: string): boolean {
    return this.sql.inSettled.get(key) !== null;
  }

  isSettling(key: string): boolean {
    return this.sql.settling.get(key) !== null;
  }

  settleAgain({ key, source, at }: Parameters<ISettlements['settleAgain']>[0]) {
    this.sql.again.run(keyOf({ of: key, id: 'settle again' }), at, key, source);
  }

  *pending(now = Number.MAX_SAFE_INTEGER): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt(() => this.sql.pending.all(now).map((r) => r.key));
  }

  *nextResume(now: number): Effect.fn.Return<Option.Option<number>, WatchStoreError> {
    return yield* this.attempt(() => Option.fromNullishOr(this.sql.next.get(now)?.at));
  }

  *get(key: string, now = Number.MAX_SAFE_INTEGER): Effect.fn.Return<Option.Option<KeptSignal>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.get.get(key, now)), (r) => ({ ...r, target: targetOf(r.target), again: r.again === 1 })));
  }

  *settledBy(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.settledBy.get(signal.source, signal.discussion, signal.key)), (r) => r.outcome));
  }

  *advance({ signal, ref, outcome, resumeAt }: Parameters<ISettlements['advance']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt(() => this.sql.advance.run(ref, outcome, resumeAt ?? null, signal.key, signal.ref).changes === 1);
  }

  *finish({ key, outcome, settled, at }: { readonly key: string; readonly outcome: string; readonly settled: boolean; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.sql.finish.run(at, outcome, settled ? 1 : 0, key));
  }

  private attempt<A>(work: () => A) {
    return Effect.try({ try: work, catch: (e) => new WatchStoreError({ reason: `discussion settlement: ${String(e)}` }) });
  }
}
