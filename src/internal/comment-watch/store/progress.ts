/**
 * WHAT THE WATCH KEEPS OF CHECK-INS (`progress.ts`): each request for an approved plan's hourly check-in, by the attempt
 * it asks about, and how it was closed. The worker's state is the attempt's (`discord_attempts`); the check-in kept for a
 * request is one of the watch's posts. A plan's hour runs from its worker turn's start or from its last check-in, whichever is later.
 */
import type { Database } from 'bun:sqlite';
import { Effect, Option } from 'effect';
import { PROGRESS_EVERY_SECONDS, PROGRESS_REPORT_WITHIN_SECONDS } from '../progress';
import { keyOf } from '../key';
import { AT_WORK } from '../worker';
import { WatchStoreError, type IProgressUpdates, type ProgressDue } from './interface';

/**
 * How a request was closed: the owning parent's check-in is the hour's, the one that says it gave no update is, the worker turn ended first,
 * or its place was not watched any more, so no check-in is asked for that attempt until it is watched again (`resume`).
 */
export type ProgressOutcome = 'reported' | 'fallback' | 'work ended' | 'not watched';

/** One request for a plan's hourly check-in, as the table holds it. */
export interface ProgressRequest {
  readonly id: string;
  readonly key: string;
  readonly attempt: number;
  readonly askedAt: number;
  /** The delivery that asks the owning parent; none for a request closed as its place was no longer watched. */
  readonly delivery: string | null;
  readonly closedAt: number | null;
  readonly outcome: ProgressOutcome | null;
  /** The check-in kept for it: the parent's, or the one that says it gave no update. */
  readonly post: string | null;
}

interface RequestRow {
  readonly id: string; readonly key: string; readonly attempt: number; readonly asked_at: number; readonly delivery: string | null;
  readonly closed_at: number | null; readonly outcome: ProgressOutcome | null; readonly post: string | null;
}

const requestOf = (r: RequestRow): ProgressRequest => ({
  id: r.id, key: r.key, attempt: r.attempt, askedAt: r.asked_at, delivery: r.delivery, closedAt: r.closed_at, outcome: r.outcome, post: r.post,
});

/** The latest attempt of its approval: a condition on `a`, a `discord_attempts` row. */
const LATEST = 'a.attempt = (SELECT MAX(b.attempt) FROM discord_attempts b WHERE b.key = a.key)';
/** When the plan's hour began: its worker turn's start (`claimed_at`, the Claim or the report that reopened the attempt), or its last check-in, whichever is later. */
const HOUR_BEGAN = `MAX(a.claimed_at, COALESCE((SELECT MAX(u.closed_at) FROM comment_progress_requests u WHERE u.key = a.key AND u.outcome IN ('reported', 'fallback')), 0))`;
/**
 * The plans due a request at ?1, with when each became due: the latest attempt was claimed and is still at work, its
 * approval was never withdrawn, no request of the plan is open, its place was not found unwatched for this attempt, and an
 * hour has passed since the hour began.
 */
const DUE_TO_ASK = `SELECT a.key, a.attempt, ${HOUR_BEGAN} + ${PROGRESS_EVERY_SECONDS} AS due_at FROM discord_attempts a
  WHERE ${LATEST} AND a.claimed_at IS NOT NULL AND a.state IN (${AT_WORK.map((state) => `'${state}'`).join(', ')})
    AND NOT EXISTS (SELECT 1 FROM comment_progress_inherited i WHERE i.key = a.key AND i.attempt = a.attempt AND i.reported_at = a.reported_at)
    AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.key = a.key)
    AND NOT EXISTS (SELECT 1 FROM comment_progress_requests r WHERE r.key = a.key
      AND (r.closed_at IS NULL OR (r.attempt = a.attempt AND r.outcome = 'not watched')))
    AND ${HOUR_BEGAN} + ${PROGRESS_EVERY_SECONDS} <= ?1`;
/** The open requests whose report did not come in time at ?1, with when each became due for the check-in that says the parent gave no update. */
const DUE_TO_FALL_BACK = `SELECT r.key, r.attempt, r.asked_at + ${PROGRESS_REPORT_WITHIN_SECONDS} AS due_at FROM comment_progress_requests r
  WHERE r.closed_at IS NULL AND r.asked_at + ${PROGRESS_REPORT_WITHIN_SECONDS} <= ?1`;

export class SqliteProgress implements IProgressUpdates {
  private readonly sql;

  constructor(db: Database) {
    // `post` is the update kept for the request; `delivery`, the one that asks its owning parent, also its id.
    db.run(`CREATE TABLE IF NOT EXISTS comment_progress_requests (
      id TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES comments (key), attempt INTEGER NOT NULL, asked_at REAL NOT NULL,
      delivery TEXT REFERENCES comment_deliveries (id), closed_at REAL,
      outcome TEXT CHECK (outcome IN ('reported', 'fallback', 'work ended', 'not watched')), post TEXT REFERENCES comment_posts (id),
      CHECK ((closed_at IS NULL) = (outcome IS NULL))
    )`);
    // Older releases could keep a running Claim long after the worker ended. Snapshot those reports just once. Ask the
    // owner privately until it reports again, instead of posting a public fallback about a turn that may already be over.
    db.run(`CREATE TABLE IF NOT EXISTS comment_progress_inherited AS
      SELECT key, attempt, reported_at FROM discord_attempts WHERE state IN ('running', 'waiting')`);
    // A failed attempt's recovery delivery is keyed by the hash of its key and run. Keep that link for SQLite, including
    // failures recorded before this table existed. Delivery and report are written together in the caller's transaction.
    db.run(`CREATE TABLE IF NOT EXISTS comment_approval_recoveries (
      key TEXT NOT NULL, attempt INTEGER NOT NULL, delivery TEXT NOT NULL UNIQUE REFERENCES comment_deliveries (id),
      PRIMARY KEY (key, attempt), FOREIGN KEY (key, attempt) REFERENCES discord_attempts (key, attempt)
    )`);
    // A plan has one open request at most, whatever runs or retries.
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS comment_progress_open ON comment_progress_requests (key) WHERE closed_at IS NULL');
    this.sql = {
      recoveryFor: db.query<{ delivery: string }, [string, number]>(
        'SELECT delivery FROM comment_approval_recoveries WHERE key = ? AND attempt = ?'),
      recovery: db.query<null, [string, number, string]>(`INSERT OR IGNORE INTO comment_approval_recoveries (key, attempt, delivery)
        SELECT ?, ?, id FROM comment_deliveries WHERE id = ?`),
      pending: db.query<{ key: string }, [number]>(`SELECT key FROM (${DUE_TO_ASK} UNION ALL ${DUE_TO_FALL_BACK}) ORDER BY due_at, key`),
      dueToAsk: db.query<{ key: string; attempt: number }, [number, string]>(`SELECT key, attempt FROM (${DUE_TO_ASK}) WHERE key = ?2`),
      dueToFallBack: db.query<{ key: string; attempt: number }, [number, string]>(`SELECT key, attempt FROM (${DUE_TO_FALL_BACK}) WHERE key = ?2`),
      count: db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM comment_progress_requests WHERE key = ?'),
      latest: db.query<RequestRow, [string]>('SELECT * FROM comment_progress_requests WHERE key = ? ORDER BY asked_at DESC, rowid DESC LIMIT 1'),
      open: db.query<RequestRow, [string]>('SELECT * FROM comment_progress_requests WHERE key = ? AND closed_at IS NULL'),
      ask: db.query<null, [string, string, number, number, string | null]>(
        'INSERT INTO comment_progress_requests (id, key, attempt, asked_at, delivery) VALUES (?, ?, ?, ?, ?)'),
      stopped: db.query<null, [string, string, number, number, ProgressOutcome]>(
        'INSERT INTO comment_progress_requests (id, key, attempt, asked_at, closed_at, outcome) VALUES (?1, ?2, ?3, ?4, ?4, ?5) ON CONFLICT (id) DO NOTHING'),
      resume: db.query<null, [string]>(`DELETE FROM comment_progress_requests WHERE key = ?1 AND outcome = 'not watched'
        AND attempt = (SELECT MAX(b.attempt) FROM discord_attempts b WHERE b.key = ?1)`),
      close: db.query<null, [number, ProgressOutcome, string | null, string]>(
        'UPDATE comment_progress_requests SET closed_at = ?, outcome = ?, post = ? WHERE id = ? AND closed_at IS NULL'),
      redrafted: db.query<null, [string, string]>("UPDATE comment_progress_requests SET post = ? WHERE id = ? AND outcome = 'reported'"),
    };
    const failures = db.query<{ key: string; attempt: number; run: string }, []>(`SELECT a.key, a.attempt, a.run FROM discord_attempts a
      WHERE a.state = 'failed' AND NOT EXISTS (SELECT 1 FROM comment_approval_recoveries r WHERE r.key = a.key AND r.attempt = a.attempt)`);
    for (const { key, attempt, run } of failures.all()) this.trackRecovery({ key, attempt, delivery: keyOf({ of: key, id: run }) });
  }

  /** Bind the operation that asks for attempt N + 1 to the failure of attempt N. */
  trackRecovery({ key, attempt, delivery }: { readonly key: string; readonly attempt: number; readonly delivery: string }) {
    this.sql.recovery.run(key, attempt, delivery);
  }

  /** The one operation that can have started the next attempt in this same child. */
  recoveryFor({ key, attempt }: { readonly key: string; readonly attempt: number }): string | null {
    return this.sql.recoveryFor.get(key, attempt)?.delivery ?? null;
  }

  *pending(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt('read the plans due a check-in', () => this.sql.pending.all(now).map((r) => r.key));
  }

  *due({ key, now }: { readonly key: string; readonly now: number }): Effect.fn.Return<Option.Option<ProgressDue>, WatchStoreError> {
    return yield* this.attempt('read what is due for a plan', () => Option.fromNullishOr(this.dueFor({ key, now })));
  }

  *stop({ key, attempt, now }: { readonly key: string; readonly attempt: number; readonly now: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('stop asking for progress', () => {
      this.sql.stopped.run(keyOf({ of: key, id: `progress\nnot watched\n${attempt}` }), key, attempt, now, 'not watched');
    });
  }

  *resume(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt('ask for progress again', () => this.sql.resume.run(key).changes > 0);
  }

  /** What is due for a plan at `now`, inside a transaction of the caller's; none where nothing is. */
  dueFor({ key, now }: { readonly key: string; readonly now: number }): ProgressDue | null {
    const ask = this.sql.dueToAsk.get(now, key);
    if (ask !== null) return { due: 'ask', attempt: ask.attempt };
    const fallBack = this.sql.dueToFallBack.get(now, key);
    return fallBack === null ? null : { due: 'fall back', attempt: fallBack.attempt };
  }

  /** The plan's newest request, open or closed; none before its first. */
  latest(key: string): ProgressRequest | null {
    const row = this.sql.latest.get(key);
    return row === null ? null : requestOf(row);
  }

  /** The plan's open request; none where none is open. */
  open(key: string): ProgressRequest | null {
    const row = this.sql.open.get(key);
    return row === null ? null : requestOf(row);
  }

  /** The id of the plan's next request, which the delivery that asks has too: the same for the same plan until that request is kept. */
  nextRequest(key: string): string {
    return keyOf({ of: key, id: `progress\n${(this.sql.count.get(key)?.n ?? 0) + 1}` });
  }

  /** Keeps an open request of the plan's attempt, asked by the delivery `id` kept before it; inside the caller's transaction. */
  ask({ id, key, attempt, at }: { readonly id: string; readonly key: string; readonly attempt: number; readonly at: number }): void {
    this.sql.ask.run(id, key, attempt, at, id);
  }

  /** Closes an open request, with the update kept for it where one was; inside the caller's transaction. */
  close({ id, outcome, post, at }: { readonly id: string; readonly outcome: ProgressOutcome; readonly post: string | null; readonly at: number }): void {
    this.sql.close.run(at, outcome, post, id);
  }

  /** A redraft of a reported check-in stands for its request in place of the draft Check style sent back or refused. */
  redrafted({ id, post }: { readonly id: string; readonly post: string }): void {
    this.sql.redrafted.run(post, id);
  }

  private attempt<A>(what: string, f: () => A): Effect.Effect<A, WatchStoreError> {
    return Effect.try({ try: f, catch: (e) => new WatchStoreError({ reason: `could not ${what}: ${e instanceof Error ? e.message : String(e)}` }) });
  }
}
