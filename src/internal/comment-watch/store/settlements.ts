import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { Target, type SettleSignal } from '../source/interface';
import { WatchStoreError, type ISettlements, type KeptSignal } from './interface';

interface SignalRow {
  key: string; source: string; discussion: string; conversation: string; ref: string; target: string; url: string; said: string; open: string | null;
}

const targetOf = Schema.decodeUnknownSync(Schema.fromJsonString(Target));

// Older completions can predate comment_event_conversations. The posted reply still names its exact thread.
const verified = `SELECT d.post, json_extract(d.ref, '$.thread') AS thread, json_extract(d.ref, '$.watchId') AS watch,
    json_extract(c.target, '$.id') AS project
  FROM comment_completions d JOIN comments c ON c.key = d.work_id
  WHERE d.source = 'discord' AND json_valid(d.ref) AND json_extract(c.target, '$.kind') = 'project'
    AND json_extract(d.ref, '$.channel') = json_extract(d.ref, '$.thread')`;

/**
 * Each settle signal a source gave, once, with what became of it, and the conversation each event found is in. A discussion
 * is settled by one signal at most: the database holds that, whatever runs or retries.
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
    // Events found before 0.31.10 have no conversation here, and hold no settlement open.
    db.run(`CREATE TABLE IF NOT EXISTS comment_event_conversations (
      key TEXT PRIMARY KEY REFERENCES comments (key), source TEXT NOT NULL, conversation TEXT NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS comment_event_conversations_of ON comment_event_conversations (source, conversation)');
    const columns = 'key, source, discussion, conversation, ref, target, url, said, open';
    this.sql = {
      verifiedDone: db.query<{ post: string }, [string, string, string | null]>(`SELECT post FROM (${verified})
        WHERE thread = ? AND project = ? AND watch IS ? ORDER BY length(post) DESC, post DESC LIMIT 1`),
      signal: db.query<null, [string, string, string, string, string, string, string, string, string | null, number]>(
        `INSERT INTO comment_settle_signals (${columns}, found_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING`),
      place: db.query<null, [string, string, string]>('INSERT INTO comment_event_conversations (key, source, conversation) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING'),
      pending: db.query<{ key: string }, [number]>('SELECT key FROM comment_settle_signals WHERE finished_at IS NULL AND (resume_at IS NULL OR resume_at <= ?) ORDER BY found_at, rowid'),
      next: db.query<{ at: number }, [number]>('SELECT resume_at AS at FROM comment_settle_signals WHERE finished_at IS NULL AND resume_at > ? ORDER BY resume_at LIMIT 1'),
      get: db.query<SignalRow, [string, number]>(`SELECT ${columns} FROM comment_settle_signals WHERE key = ? AND finished_at IS NULL AND (resume_at IS NULL OR resume_at <= ?)`),
      // Only legacy archive-only results can be superseded, and only by a later verified Done in that watch.
      // A pending settlement or any deletion attempt still excludes the whole conversation.
      settledBy: db.query<{ outcome: string }, [string, string, string | null, string]>(`SELECT outcome FROM comment_settle_signals
        WHERE source = ?1 AND (discussion = ?2 OR conversation = ?3) AND (key <> ?4 OR finished_at IS NOT NULL) AND settled = 1
        AND NOT (source = 'discord' AND finished_at IS NOT NULL AND outcome IS 'closed the thread'
          AND CASE WHEN json_valid(ref) THEN json_type(ref, '$.settlement') IS NULL ELSE 0 END
          AND (length(discussion), discussion) < (length(?2), ?2)
          AND EXISTS (SELECT 1 FROM comment_settle_signals candidate JOIN (${verified}) done ON done.thread = candidate.conversation
            WHERE candidate.key = ?4 AND candidate.source = 'discord' AND candidate.discussion = done.thread || '/' || done.post
              AND done.watch IS json_extract(candidate.ref, '$.watchId') AND done.project = json_extract(candidate.target, '$.id')))`),
      // An approval whose acknowledgement was refused is never worked on, and a rejected plan or a withdrawn event wants no reply.
      // Only a reply answers an event: an acknowledgement or a check-in leaves it waiting for one.
      unfinished: db.query<{ url: string }, [string, string]>(`SELECT c.url FROM comment_event_conversations e JOIN comments c ON c.key = e.key
        WHERE e.source = ?1 AND e.conversation = ?2 AND c.found = 'queued' AND c.kind <> 'plan rejected'
          AND NOT EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose IN ('reply', 'edit') AND p.posted_post IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose = 'acknowledgement' AND p.refused IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.key = c.key)
        ORDER BY c.found_at, c.rowid LIMIT 1`),
      advance: db.query<null, [string, string, number | null, string, string]>(
        'UPDATE comment_settle_signals SET ref = ?, outcome = ?, resume_at = ?, settled = 1 WHERE key = ? AND ref = ? AND finished_at IS NULL'),
      finish: db.query<null, [number, string, number, string]>(
        'UPDATE comment_settle_signals SET finished_at = ?, outcome = ?, settled = ? WHERE key = ? AND finished_at IS NULL'),
    };
  }

  /** These writes join the transaction that takes a listing, with its events and its cursor. */
  capture({ source, signal, at }: { readonly source: string; readonly signal: SettleSignal; readonly at: number }) {
    const { key, discussion, conversation, ref, target, url, said, open } = signal;
    this.sql.signal.run(key, source, discussion, conversation, ref, JSON.stringify(target), url, said, open, at);
  }

  place({ key, source, conversation }: { readonly key: string; readonly source: string; readonly conversation: string }) {
    this.sql.place.run(key, source, conversation);
  }

  verifiedDone({ thread, project, watchId }: Parameters<ISettlements['verifiedDone']>[0]): Option.Option<string> {
    return Option.fromNullishOr(this.sql.verifiedDone.get(thread, project, watchId ?? null)?.post);
  }

  *pending(now = Number.MAX_SAFE_INTEGER): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt(() => this.sql.pending.all(now).map((r) => r.key));
  }

  *nextResume(now: number): Effect.fn.Return<Option.Option<number>, WatchStoreError> {
    return yield* this.attempt(() => Option.fromNullishOr(this.sql.next.get(now)?.at));
  }

  *get(key: string, now = Number.MAX_SAFE_INTEGER): Effect.fn.Return<Option.Option<KeptSignal>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.get.get(key, now)), (r) => ({ ...r, target: targetOf(r.target) })));
  }

  *settledBy(signal: KeptSignal & { readonly wholeConversation?: boolean }): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    const conversation = signal.wholeConversation ? signal.conversation : null;
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.settledBy.get(signal.source, signal.discussion, conversation, signal.key)), (r) => r.outcome));
  }

  *unfinished(signal: KeptSignal): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return yield* this.attempt(() => Option.map(Option.fromNullishOr(this.sql.unfinished.get(signal.source, signal.conversation)), (r) => `${r.url} has no answer yet`));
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
