import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { Target, type CompletedPlan, type ThreadActivity } from '../source/interface';
import { WatchStoreError, type ISettlements } from './interface';

// Approval owns the view. Neither a reply's words nor a settlement checkpoint can create a receipt.
const receipts = `SELECT v.work_id, v.source, v.ref, v.post, v.posted_at, c.target, s.marked_at, s.finished_at, a.verified_post
  FROM comment_completions v JOIN comments c ON c.key = v.work_id AND c.source = v.source AND c.ref = v.ref
  JOIN discord_attempts a ON a.key = v.work_id AND a.run = v.run_id
  LEFT JOIN comment_settlements s ON s.work_id = v.work_id AND s.post = v.post
  WHERE c.kind = 'plan approved' AND c.found = 'queued' AND v.posted_at IS NOT NULL
    AND length(trim(v.post)) > 0 AND length(trim(v.url)) > 0 AND length(trim(v.run_id)) > 0
    AND length(trim(v.commit_url)) > 0 AND length(trim(v.evidence)) > 0`;

interface Receipt {
  verified_post: string;
  work_id: string;
  source: string;
  ref: string;
  post: string;
  target: string;
  posted_at: number;
  marked_at: number | null;
}

const targetOf = Schema.decodeUnknownSync(Schema.fromJsonString(Target));

export class SqliteSettlements implements ISettlements {
  private readonly sql;

  constructor(db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS comment_settlements (
      work_id TEXT NOT NULL REFERENCES comments (key), post TEXT NOT NULL, marked_at REAL NOT NULL,
      finished_at REAL, outcome TEXT, PRIMARY KEY (work_id, post)
    )`);
    const pending = receipts + ' AND s.finished_at IS NULL';
    this.sql = {
      waiting: db.query<Receipt, []>(pending + ' ORDER BY v.posted_at, v.work_id'),
      receipt: db.query<Receipt, [string]>(pending + ' AND v.work_id = ?'),
      mark: db.query<null, [string, string, number]>(
        'INSERT INTO comment_settlements (work_id, post, marked_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'),
      finish: db.query<null, [number, string, string, string]>(
        'UPDATE comment_settlements SET finished_at = ?, outcome = ? WHERE work_id = ? AND post = ? AND finished_at IS NULL'),
      // The original question has the parent channel as its channel and the starter message as its thread.
      thread: db.query<ThreadActivity, [string]>(`WITH receipts AS (${receipts})
        SELECT c.kind, c.url, c.post AS event, json_extract(c.ref, '$.message') AS message, p.posted_post AS reply,
          r.post AS completion, r.marked_at AS marked, p.purpose
        FROM comments c LEFT JOIN receipts r ON r.work_id = c.key
        LEFT JOIN comment_posts p ON p.key = c.key AND p.refused IS NULL AND NOT EXISTS
          (SELECT 1 FROM comment_post_styles style WHERE style.id = p.id AND style.verdict <> 'passes')
        WHERE c.source = 'discord' AND c.found = 'queued' AND json_extract(c.ref, '$.thread') = ?`),
    };
  }

  *pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt(() => this.sql.waiting.all().map((r) => r.work_id));
  }

  *get(key: string): Effect.fn.Return<Option.Option<CompletedPlan>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.receipt.get(key)), (r) => ({
      key, source: r.source, ref: r.ref, post: r.post, target: targetOf(r.target), marked: r.marked_at !== null,
      ...(r.source === 'slack' ? { verifiedPost: r.verified_post } : {}),
    })));
  }

  *marked(input: { plan: CompletedPlan; at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.sql.mark.run(input.plan.key, input.plan.post, input.at));
  }

  *finish(input: { plan: CompletedPlan; at: number; outcome: string }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt(() => this.sql.finish.run(input.at, input.outcome, input.plan.key, input.plan.post));
  }

  *discordThread(thread: string): Effect.fn.Return<ReadonlyArray<ThreadActivity>, WatchStoreError> {
    return yield* this.attempt(() => this.sql.thread.all(thread));
  }

  private attempt<A>(work: () => A) {
    return Effect.try({ try: work, catch: (e) => new WatchStoreError({ reason: `plan settlement: ${String(e)}` }) });
  }
}
