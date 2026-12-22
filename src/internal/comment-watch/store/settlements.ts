import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { Target, type SettleSignal } from '../source/interface';
import { WatchStoreError, type ISettlements, type KeptNotice, type KeptSignal } from './interface';

interface SignalRow {
  key: string; source: string; discussion: string; conversation: string; ref: string; target: string; url: string; said: string; begun: number;
}
interface NoticeRow { there_before: string | null; tried_at: number | null; post: string | null; url: string | null; refused: string | null }

const targetOf = Schema.decodeUnknownSync(Schema.fromJsonString(Target));
const postsOf = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Whether signal `s` makes its discussion settled: it settled it, or it was taken and is not acted on yet. A person's signal
 * always wins, so from the moment it is taken nothing more in the discussion goes to an agent; only a source's refusal, which
 * finishes it unsettled, leaves the discussion open.
 */
const SETTLING = '(s.settled = 1 OR s.finished_at IS NULL)';

/** Whether the discussion of the comment whose key is `key` (an SQL expression) is settled, as `SETTLING` says. */
export const inSettledDiscussion = (key: string) => `EXISTS (SELECT 1 FROM comment_event_conversations e
  JOIN comment_settle_signals s ON s.source = e.source AND s.discussion = e.conversation WHERE e.key = ${key} AND ${SETTLING})`;

/**
 * Each settle signal a source gave, once, with what became of it, and the conversation each event found is in. A discussion
 * is settled by one signal at most: the database holds that, whatever runs or retries. That signal is queued again, with what its
 * source needs now, for as long as its place shows the discussion open.
 */
export class SqliteSettlements implements ISettlements {
  private readonly sql;

  constructor(db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS comment_settle_signals (
      key TEXT PRIMARY KEY, source TEXT NOT NULL, discussion TEXT NOT NULL, conversation TEXT NOT NULL, ref TEXT NOT NULL,
      target TEXT NOT NULL, url TEXT NOT NULL, said TEXT NOT NULL, open TEXT, found_at REAL NOT NULL,
      finished_at REAL, outcome TEXT, settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)), resume_at REAL
    )`);
    if (db.query("SELECT 1 FROM pragma_table_info('comment_settle_signals') WHERE name = 'resume_at'").get() === null) {
      db.run('ALTER TABLE comment_settle_signals ADD COLUMN resume_at REAL');
    }
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS comment_discussions_settled ON comment_settle_signals (source, discussion) WHERE settled = 1');
    db.run(`CREATE TABLE IF NOT EXISTS comment_settle_notices (
      signal TEXT NOT NULL REFERENCES comment_settle_signals (key), notice TEXT NOT NULL CHECK (notice IN ('resolving', 'missing permission')),
      there_before TEXT, tried_at REAL, post TEXT, url TEXT, refused TEXT, PRIMARY KEY (signal, notice)
    )`);
    // From 0.31.36 to 0.33.0 a reply in a settled discussion kept a second signal to settle it again. `open` is kept only for signals from before 0.31.36.
    db.transaction(() => {
      if (db.query("SELECT 1 FROM pragma_table_info('comment_settle_signals') WHERE name = 'again'").get() === null) return;
      db.run('DELETE FROM comment_settle_notices WHERE signal IN (SELECT key FROM comment_settle_signals WHERE again = 1)');
      db.run('DELETE FROM comment_settle_signals WHERE again = 1');
      db.run('ALTER TABLE comment_settle_signals DROP COLUMN again');
    }).immediate();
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
      // An unfinished signal has an outcome only once `advance` confirmed a change of its source's.
      get: db.query<SignalRow, [string, number]>(`SELECT ${columns}, outcome IS NOT NULL AS begun FROM comment_settle_signals WHERE key = ? AND finished_at IS NULL AND (resume_at IS NULL OR resume_at <= ?)`),
      // Another signal settled it, or has begun to: a signal settles nothing beside it.
      settledBy: db.query<{ outcome: string }, [string, string, string]>(`SELECT COALESCE(outcome, 'it is being settled again') AS outcome FROM comment_settle_signals
        WHERE source = ? AND discussion = ? AND key <> ? AND (settled = 1 OR (finished_at IS NULL AND outcome IS NOT NULL))`),
      isSettled: db.query<{ key: string }, [string, string]>(`SELECT key FROM comment_settle_signals s WHERE source = ? AND discussion = ? AND ${SETTLING}`),
      inSettled: db.query<{ key: string }, [string]>(`SELECT 1 AS key WHERE ${inSettledDiscussion('?1')}`),
      settling: db.query<{ key: string }, [string]>(`SELECT s.key FROM comment_event_conversations e JOIN comment_settle_signals s
        ON s.source = e.source AND s.discussion = e.conversation WHERE e.key = ? AND s.finished_at IS NULL`),
      settleStillOpen: db.query<null, [string, string, string]>(`UPDATE comment_settle_signals SET ref = ?, finished_at = NULL, outcome = NULL, resume_at = NULL
        WHERE source = ? AND discussion = ? AND settled = 1 AND finished_at IS NOT NULL`),
      advance: db.query<null, [string, string, number | null, string, string]>(
        'UPDATE comment_settle_signals SET ref = ?, outcome = ?, resume_at = ? WHERE key = ? AND ref = ? AND finished_at IS NULL'),
      finish: db.query<null, [number, string, number, string]>(
        'UPDATE comment_settle_signals SET finished_at = ?, outcome = ?, settled = MAX(settled, ?) WHERE key = ? AND finished_at IS NULL'),
      // That a discussion is being resolved is said once in it: a post made for another of its signals counts.
      notice: db.query<NoticeRow, [string, string]>(`SELECT n.there_before, n.tried_at, n.post, n.url, n.refused FROM comment_settle_notices n
        JOIN comment_settle_signals s ON s.key = n.signal JOIN comment_settle_signals own ON own.key = ?1
        WHERE n.notice = ?2 AND (n.signal = own.key OR (n.notice = 'resolving' AND n.post IS NOT NULL AND s.source = own.source AND s.discussion = own.discussion))
        ORDER BY n.post IS NULL, n.signal <> own.key LIMIT 1`),
      noticeTried: db.query<null, [string, string, string, number]>(`INSERT INTO comment_settle_notices (signal, notice, there_before, tried_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (signal, notice) DO UPDATE SET there_before = excluded.there_before, tried_at = excluded.tried_at`),
      noticeNotPosted: db.query<null, [string, string]>('UPDATE comment_settle_notices SET there_before = NULL, tried_at = NULL WHERE signal = ? AND notice = ? AND post IS NULL'),
      noticePosted: db.query<null, [string, string, string, string]>('UPDATE comment_settle_notices SET post = ?, url = ? WHERE signal = ? AND notice = ?'),
      noticeRefused: db.query<null, [string, string, string]>(`INSERT INTO comment_settle_notices (signal, notice, refused) VALUES (?, ?, ?)
        ON CONFLICT (signal, notice) DO UPDATE SET refused = excluded.refused`),
      leftOpenWith: db.query<{ outcome: string }, [string, string, string]>(`SELECT s.outcome FROM comment_settle_signals s
        JOIN comment_settle_notices n ON n.signal = s.key AND n.notice = 'missing permission'
        WHERE s.source = ? AND s.discussion = ? AND s.settled = 0 AND s.finished_at >= (SELECT found_at FROM comment_settle_signals WHERE key = ?)
        ORDER BY s.finished_at DESC LIMIT 1`),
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

  *settleStillOpen({ source, discussion, ref }: Parameters<ISettlements['settleStillOpen']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt(() => this.sql.settleStillOpen.run(ref, source, discussion).changes === 1);
  }

  *pending(now = Number.MAX_SAFE_INTEGER): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt(() => this.sql.pending.all(now).map((r) => r.key));
  }

  *nextResume(now: number): Effect.fn.Return<Option.Option<number>, WatchStoreError> {
    return yield* this.attempt(() => Option.fromNullishOr(this.sql.next.get(now)?.at));
  }

  *get(key: string, now = Number.MAX_SAFE_INTEGER): Effect.fn.Return<Option.Option<KeptSignal>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.get.get(key, now)), (r) => ({ ...r, target: targetOf(r.target), begun: r.begun === 1 })));
  }

  *noticeOf({ key, notice }: Parameters<ISettlements['noticeOf']>[0]): Effect.fn.Return<KeptNotice, WatchStoreError> {
    return yield* this.attempt(() => {
      const row = this.sql.notice.get(key, notice);
      return {
        maybeTried: row === null || row.tried_at === null || row.there_before === null ? Option.none() : Option.some({ thereBefore: postsOf(row.there_before), at: row.tried_at }),
        maybePosted: row === null || row.post === null || row.url === null ? Option.none() : Option.some({ post: row.post, url: row.url }),
        maybeRefused: Option.fromNullishOr(row?.refused),
      };
    });
  }

  *recordNoticeTried({ key, notice, thereBefore, at }: Parameters<ISettlements['recordNoticeTried']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.sql.noticeTried.run(key, notice, JSON.stringify(thereBefore), at));
  }

  *recordNoticeNotPosted({ key, notice }: Parameters<ISettlements['recordNoticeNotPosted']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.sql.noticeNotPosted.run(key, notice));
  }

  *recordNoticePosted({ key, notice, post, url }: Parameters<ISettlements['recordNoticePosted']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.sql.noticePosted.run(post, url, key, notice));
  }

  *recordNoticeRefused({ key, notice, why }: Parameters<ISettlements['recordNoticeRefused']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.sql.noticeRefused.run(key, notice, why));
  }

  *leftOpenWith(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.leftOpenWith.get(signal.source, signal.discussion, signal.key)), (r) => r.outcome));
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
