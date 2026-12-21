import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { randomUUID } from 'node:crypto';
import { STALL_SECONDS, type Observation } from '../dispatch/metrics';
import { conversationKey } from '../dispatch/conversation';
import { T3_VARIANT, type Assignment, type IDispatchExperiment } from '../dispatch/experiment';
import { keyOf } from '../key';
import { isOrderKind, Target, type Listing, type SourceEvent } from '../source/interface';
import { WatchStoreError } from './interface';

export interface Run {
  readonly assignment: Assignment;
  /** A target queue can batch T3 deliveries. A conversation queue claims a single turn. */
  readonly queue: string;
  readonly session: string;
  readonly key: string;
  readonly dispatched: number | null;
  readonly answered: number | null;
  readonly resume: number;
  readonly reminder: number;
}

const conversationQueue = (conversation: string) => keyOf({ of: 'conversation', id: conversation });

const target = Schema.decodeUnknownSync(Schema.fromJsonString(Target));

/** The conversations table as `CREATE TABLE` takes it, under `name`. An assignment names any route the code supplies. */
const conversationsTable = (name: string) => `${name} (conversation TEXT PRIMARY KEY, assignment TEXT NOT NULL, session TEXT NOT NULL UNIQUE)`;

/**
 * An older daemon's table allows only `off`, `t3` and `native`, in a CHECK. SQLite cannot drop a table's CHECK, so the
 * table is made again without it, with its rows, in one transaction, as SQLite's ALTER TABLE page describes.
 */
const upgradeAssignments = (db: Database) => {
  // A populated comment_routes references this table. SQLite ignores changes to foreign_keys inside a transaction.
  const enforced = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys === 1;
  if (enforced) db.run('PRAGMA foreign_keys = OFF');
  try {
    db.transaction(() => {
      const table = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comment_conversations'").get();
      if (table !== null && /\bCHECK\b/i.test(table.sql)) {
        db.run(`CREATE TABLE ${conversationsTable('new_comment_conversations')}`);
        db.run('INSERT INTO new_comment_conversations SELECT conversation, assignment, session FROM comment_conversations ORDER BY rowid');
        db.run('DROP TABLE comment_conversations');
        db.run('ALTER TABLE new_comment_conversations RENAME TO comment_conversations');
        if (enforced && db.query('PRAGMA foreign_key_check').all().length > 0) throw new Error('a conversation migration left a broken reference');
      }
      db.run("UPDATE comment_conversations SET assignment = 't3' WHERE assignment = 'off'");
      db.run("UPDATE comment_conversations SET assignment = 'custom' WHERE assignment = 'harness'");
    }).immediate();
  } finally {
    if (enforced) db.run('PRAGMA foreign_keys = ON');
  }
};

export class SqliteDispatch {
  private readonly sql;
  constructor(private readonly db: Database, private readonly experiment: IDispatchExperiment, releaseMessage?: (delivery: string) => void) {
    db.run(`CREATE TABLE IF NOT EXISTS ${conversationsTable('comment_conversations')}`);
    upgradeAssignments(db);
    db.run(`CREATE TABLE IF NOT EXISTS comment_routes (
      key TEXT PRIMARY KEY REFERENCES comments(key), conversation TEXT NOT NULL REFERENCES comment_conversations(conversation))`);
    db.run('CREATE INDEX IF NOT EXISTS comment_routes_conversation ON comment_routes(conversation)');
    db.run(`CREATE TABLE IF NOT EXISTS comment_runs (
      delivery TEXT NOT NULL REFERENCES comment_deliveries(id), key TEXT NOT NULL REFERENCES comments(key),
      answered REAL, stalled REAL, measured REAL, finished_measurement REAL, PRIMARY KEY (delivery, key))`);
    db.run('CREATE INDEX IF NOT EXISTS comment_runs_unmeasured ON comment_runs(delivery) WHERE finished_measurement IS NULL');
    db.run('CREATE INDEX IF NOT EXISTS comment_runs_pending ON comment_runs(key) WHERE answered IS NULL');
    db.run(`CREATE TABLE IF NOT EXISTS comment_draft_refusals (
      delivery TEXT PRIMARY KEY, key TEXT NOT NULL, reason TEXT NOT NULL,
      FOREIGN KEY (delivery, key) REFERENCES comment_runs(delivery, key))`);
    db.run('CREATE INDEX IF NOT EXISTS comment_draft_refusals_key ON comment_draft_refusals(key)');
    db.run(`CREATE TRIGGER IF NOT EXISTS comment_run_answer AFTER INSERT ON comment_posts
      WHEN NEW.purpose = 'reply' BEGIN
        UPDATE comment_runs SET answered = NEW.added_at WHERE key = NEW.key AND answered IS NULL
          AND delivery IN (SELECT delivery FROM comment_dispatches WHERE dispatched_at <= NEW.added_at);
      END`);
    // An old router webhook with no receipt may still have executed. Keep its dispatch time for
    // report requests without manufacturing a delivery receipt or replaying the original batch.
    db.run(`CREATE TABLE IF NOT EXISTS comment_ambiguous_handoffs (
      delivery TEXT PRIMARY KEY REFERENCES comment_dispatches(delivery), dispatched_at REAL NOT NULL)`);
    this.sql = {
      assignment: db.query<{ assignment: Assignment }, [string]>(`SELECT assignment FROM comment_routes
        JOIN comment_conversations USING(conversation) WHERE key = ?`),
      route: db.query<{ assignment: Assignment; queue: string | null }, [string]>(`SELECT assignment,
        (SELECT c.target_key FROM comment_routes r JOIN comments c ON c.key = r.key WHERE r.conversation = a.conversation LIMIT 1) AS queue
        FROM comment_conversations a WHERE conversation = ?`),
      assign: db.query<null, [string, string, string]>(`INSERT INTO comment_conversations VALUES (?, ?, ?) ON CONFLICT(conversation) DO NOTHING`),
      attach: db.query<null, [string, string]>('INSERT INTO comment_routes VALUES (?, ?)'),
      claim: db.query<null, [string]>(`INSERT INTO comment_runs(delivery,key)
        SELECT ?1, c.key FROM comments c JOIN comment_routes r ON r.key = c.key
        WHERE c.delivery = ?1 OR c.key IN (
          SELECT p.key FROM comment_posts p JOIN comment_post_styles s ON p.id = s.id WHERE s.delivery = ?1
          UNION ALL SELECT key FROM comment_reminders WHERE delivery = ?1 AND cancelled_at IS NULL)`),
      refuse: db.query<null, [string, string, string]>(`INSERT INTO comment_draft_refusals (delivery, key, reason)
        VALUES (?, ?, ?) ON CONFLICT(delivery) DO NOTHING`),
      finish: db.query<null, [number, string, string]>(`UPDATE comment_runs SET answered = COALESCE(answered, ?)
        WHERE delivery = ? AND key = ?`),
      run: db.query<Run, [string]>(`SELECT a.assignment, a.session, r.key, q.target_key AS queue, d.dispatched_at AS dispatched, r.answered,
        EXISTS(SELECT 1 FROM comment_reminders m WHERE m.delivery = r.delivery) AS reminder,
        EXISTS(SELECT 1 FROM comment_runs prev JOIN comment_routes p ON p.key = prev.key
          WHERE p.conversation = a.conversation AND prev.answered IS NOT NULL AND prev.delivery <> r.delivery) AS resume
        FROM comment_runs r JOIN comment_routes c ON r.key = c.key JOIN comment_conversations a USING(conversation)
        JOIN comment_deliveries q ON q.id = r.delivery LEFT JOIN comment_dispatches d ON r.delivery = d.delivery WHERE r.delivery = ?`),
      sample: db.query<{
        delivery: string; key: string; assignment: string; dispatched_at: number;
        measured: number | null; stalled: number | null; answered: number | null;
      }, []>(`SELECT r.delivery, r.key, a.assignment, d.dispatched_at, r.measured, r.stalled, r.answered
        FROM comment_runs r JOIN comment_dispatches d USING(delivery)
        JOIN comment_routes c ON c.key = r.key JOIN comment_conversations a USING(conversation)
        WHERE r.finished_measurement IS NULL AND NOT EXISTS (
          SELECT 1 FROM comment_withdrawals w WHERE w.key = r.key AND w.delivery = r.delivery)`),
      measured: db.query<null, [number, number | null, string, string]>(`UPDATE comment_runs
        SET measured = COALESCE(measured, ?1), stalled = COALESCE(stalled, ?2),
            finished_measurement = CASE WHEN answered IS NOT NULL THEN ?1 END
        WHERE delivery = ?3 AND key = ?4`),
      known: db.query<{ key: string }, [string]>('SELECT key FROM comments WHERE key = ?'),
      legacy: db.query<{ key: string; source: string; ref: string; target: string }, []>(`SELECT key, source, ref, target FROM comments c
        WHERE found = 'queued' AND kind NOT IN ('plan approved','plan rejected')
        AND NOT EXISTS (SELECT 1 FROM comment_routes r WHERE r.key = c.key)`),
    };
    // Any conversation already seen by a pre-experiment daemon stays on T3, even if its webhook is still in flight.
    const retired = db.transaction(() => {
      for (const row of this.sql.legacy.all()) {
        const conversation = conversationKey(row.source, { target: target(row.target), ref: row.ref });
        this.sql.assign.run(conversation, T3_VARIANT, randomUUID());
        this.sql.attach.run(row.key, conversation);
      }
      return this.recoverDecisions();
    }).immediate();
    for (const delivery of retired) releaseMessage?.(delivery);
  }

  /** Old decisions bypassed the saved route. A worker already bound to a task must keep that ownership. */
  private recoverDecisions() {
    const { db } = this;
    const retired = new Set<string>();
    const cancel = db.query<{ delivery: string }, [string]>(`UPDATE comment_reminders SET cancelled_at = unixepoch()
      WHERE key = ? AND cancelled_at IS NULL AND delivery IN (SELECT id FROM comment_deliveries WHERE told_at IS NULL)
      RETURNING delivery`);
    const single = db.query<{ id: string }, [string, string]>(`SELECT id FROM comment_deliveries WHERE id = ?1
      AND NOT EXISTS (SELECT 1 FROM comments WHERE delivery = ?1 AND key <> ?2)
      AND NOT EXISTS (SELECT 1 FROM comment_post_styles WHERE delivery = ?1)`);
    const decisions = db.query<{
      key: string; source: string; ref: string; target: string; delivery: string | null;
      told_at: number | null; dispatched_at: number | null;
    }, []>(`SELECT c.key, c.source, c.ref, c.target, c.delivery, d.told_at, sent.dispatched_at
      FROM comments c LEFT JOIN comment_deliveries d ON d.id = c.delivery
      LEFT JOIN comment_dispatches sent ON sent.delivery = c.delivery
      WHERE c.found = 'queued' AND c.kind IN ('plan approved','plan rejected') AND c.source IN ('slack','discord')
        AND NOT EXISTS (SELECT 1 FROM comment_routes r WHERE r.key = c.key)
        AND NOT EXISTS (SELECT 1 FROM discord_attempts a WHERE a.key = c.key)
        AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.key = c.key)
        AND NOT EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose IN ('reply','edit') AND p.posted_post IS NOT NULL)
        AND EXISTS (SELECT 1 FROM comment_conversations WHERE assignment GLOB 'slack:?*')`).all();
    for (const row of decisions) {
      const conversation = conversationKey(row.source, { target: target(row.target), ref: row.ref });
      if (!this.sql.route.get(conversation)?.assignment.startsWith('slack:')) continue;
      const queue = conversationQueue(conversation);
      this.sql.attach.run(row.key, conversation);
      db.run('UPDATE comments SET target_key = ? WHERE key = ?', [queue, row.key]);
      // A pending request still contains worker instructions. The next check builds a report-only reminder.
      for (const { delivery } of cancel.all(row.key)) retired.add(delivery);
      const { delivery } = row;
      if (delivery === null || row.told_at !== null || retired.has(delivery)) continue;
      if (row.dispatched_at !== null) {
        db.run('INSERT INTO comment_ambiguous_handoffs VALUES (?, ?)', [delivery, row.dispatched_at]);
      } else if (single.get(delivery, row.key)) {
        db.run('UPDATE comment_deliveries SET target_key = ? WHERE id = ?', [queue, delivery]);
        this.claim(delivery);
        continue;
      } else {
        // Only split a batch that never left the watch. Preserve withdrawals and reprepare its other items.
        db.run(`UPDATE comments SET delivery = NULL WHERE delivery = ?1
          AND key NOT IN (SELECT key FROM comment_withdrawals WHERE delivery = ?1)`, [delivery]);
        db.run('UPDATE comment_post_styles SET delivery = NULL WHERE delivery = ?', [delivery]);
        db.run('DELETE FROM comment_runs WHERE delivery = ?', [delivery]);
        const withheld = db.run('UPDATE comment_withdrawals SET whole = 1 WHERE delivery = ?', [delivery]);
        if (!withheld.changes) db.run('DELETE FROM comment_deliveries WHERE id = ?', [delivery]);
      }
      retired.add(delivery);
    }
    return retired;
  }

  assignmentFor(key: string): Assignment | undefined {
    return this.sql.assignment.get(key)?.assignment;
  }

  existingOwner(source: string, event: Pick<SourceEvent, 'ref' | 'target'>) {
    const conversation = conversationKey(source, event);
    const route = this.sql.route.get(conversation);
    return route && { assignment: route.assignment, queue: conversationQueue(conversation) };
  }

  /** Evaluated before the write lock. Only the winning transaction can bind the conversation. */
  *choices(source: string, listing: Listing): Effect.fn.Return<ReadonlyMap<string, Assignment>, WatchStoreError> {
    const choices = new Map<string, Assignment>();
    const { experiment } = this;
    const pending = yield* Effect.try({
      try: () => {
        const missing = new Map<string, string>();
        for (const { event, before } of listing.events) {
          if (before || this.sql.known.get(event.key)) continue;
          if (!isOrderKind(event.kind) && source !== 'slack' && source !== 'discord') continue;
          const conversation = conversationKey(source, event);
          if (!this.sql.route.get(conversation)) missing.set(conversation, event.ref);
        }
        return missing;
      },
      catch: () => new WatchStoreError({ reason: 'could not read conversation assignments' }),
    });
    if (source.startsWith('project:')) {
      for (const conversation of pending.keys()) choices.set(conversation, T3_VARIANT);
      return choices;
    }
    yield* Effect.forEach(pending, ([conversation, ref]) => Effect.gen(function* () {
      const choice = yield* experiment.assignmentOf(conversation, { source, ref });
      choices.set(conversation, choice);
    }), { concurrency: 8 });
    return choices;
  }

  /** Called inside take's immediate transaction, before the event, route and source cursor commit together. */
  assign(source: string, event: SourceEvent, choices: ReadonlyMap<string, Assignment>, fallback: string) {
    const conversation = conversationKey(source, event);
    const choice = choices.get(conversation);
    const order = isOrderKind(event.kind);
    // Only an explicit harness can own a decision. The experiment's drafting variants still use T3 workers.
    if (choice !== undefined && (order || choice.startsWith('slack:'))) this.sql.assign.run(conversation, choice, randomUUID());
    const route = this.sql.route.get(conversation);
    if (!order && !route?.assignment.startsWith('slack:')) return undefined;
    if (!route) throw new Error('missing conversation assignment');
    // Preserve dedicated T3 turns from older releases. Batched deliveries always use this event's own target.
    const dedicated = conversationQueue(conversation);
    return route.assignment === T3_VARIANT && route.queue !== dedicated ? fallback : dedicated;
  }

  attach(source: string, event: Pick<SourceEvent, 'key' | 'target' | 'ref'>) {
    this.sql.attach.run(event.key, conversationKey(source, event));
  }

  claim(delivery: string) {
    this.sql.claim.run(delivery);
  }

  /** A valid receipt ends this drafting turn even when its words cannot be submitted. The comment still needs a reply. */
  *refuseDraft(input: { readonly delivery: string; readonly key: string; readonly reason: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* Effect.try({
      try: () => this.db.transaction(() => {
        this.sql.refuse.run(input.delivery, input.key, input.reason);
        this.sql.finish.run(input.at, input.delivery, input.key);
      }).immediate(),
      catch: () => new WatchStoreError({ reason: 'could not record a refused drafting turn' }),
    });
  }

  /** Read unfinished turns too. A late draft can cross the threshold between two samples. */
  *sample(at: number): Effect.fn.Return<ReadonlyArray<Observation>, WatchStoreError> {
    return yield* Effect.try({
      try: () => this.db.transaction(() => this.sql.sample.all().map((row) => {
        const elapsed = Math.max(0, (row.answered ?? at) - row.dispatched_at);
        const started = row.measured === null;
        const stalled = row.stalled === null && elapsed >= STALL_SECONDS;
        const finished = row.answered !== null;
        if (started || stalled || finished) this.sql.measured.run(at, stalled ? row.dispatched_at + STALL_SECONDS : null, row.delivery, row.key);
        return { assignment: row.assignment, started, stalled, finished, elapsed };
      })).immediate(),
      catch: () => new WatchStoreError({ reason: 'could not measure outstanding comment runs' }),
    });
  }

  *original(delivery: string): Effect.fn.Return<Option.Option<Run>, WatchStoreError> {
    return yield* Effect.try({
      try: () => Option.fromNullishOr(this.sql.run.get(delivery)),
      catch: () => new WatchStoreError({ reason: 'could not check the original delivery' }),
    });
  }
}
