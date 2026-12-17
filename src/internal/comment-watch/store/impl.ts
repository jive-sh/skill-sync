import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import type { IHeld } from '../held';
import { SqliteDispatch } from './dispatch';
import { DispatchMetrics } from '../dispatch/metrics';
import type { Assignment, DispatchFlag } from '../dispatch/flag';
import { SqliteSettlements } from './settlements';
import { SqliteFeedback } from './feedback';
import { SqliteThreadTitles } from './titles';
import { overlongTitle } from '../title';
import { replyDurations, threeLinesOf, type ReplyTimeline } from '../workflow/reply-timing';
import { titleLengthFailure } from '../style';
import { TRY_UNANSWERED_AFTER_SECONDS } from '../tries';
import { keyOf, replyId, targetKey } from '../key';
import { ACKNOWLEDGEMENT, asAgents, isPlan } from '../protocol';
import { updatesPlan } from '../source/discord-channel/approval';
import { ACTIVE_POST } from './posts';
import { isWorkerSource, recoveryMessage, type Worker, type WorkerReport } from '../worker';
import { isOrderKind, SourceEvent, Target, type EventKind, type ICommentSource, type Listed, type Listing } from '../source/interface';
import type { Delivery } from '../t3';
import { afterFailure, afterRead, asSet, KeptPlace } from '../watching';
import { ReplyKindTaken, THREAD_SHOWS_A_POST_AFTER_SECONDS, WatchStoreError, type CommentRead, type Found, type ICommentStore, type KnownEvent, type OpenComment, type PartReceipt, type Post, type Purpose, type ReplyTiming, type SentBack, type Style, type StyleVerdict } from './interface';

/** What a reply to a comment is, each with how a refusal names one. An addendum adds to the comment's pending plan. */
const REPLY_KINDS = { answer: 'an answer', plan: 'a plan', addendum: 'an addendum' } as const;
type ReplyKind = keyof typeof REPLY_KINDS;

/** The reply kinds table as `CREATE TABLE` takes it, under `name`, allowing every kind. */
const replyKindsTable = (name: string) =>
  `${name} (id TEXT PRIMARY KEY REFERENCES comment_posts (id), kind TEXT NOT NULL CHECK (kind IN (${Object.keys(REPLY_KINDS).map((kind) => `'${kind}'`).join(', ')})))`;

/** What a post is (`Purpose`), and 'edit': a "Done in" from before 0.15.0, which edited the acknowledgement. */
const PURPOSES = ['reply', 'acknowledgement', 'note', 'edit'] as const;
const POST_COLUMNS = 'id, key, purpose, added_at, posting_at, there_before, posted_at, posted_post, posted_url, refused';

/** The posts table as `CREATE TABLE` takes it, under `name`, allowing every purpose. */
const postsTable = (name: string) => `${name} (
    id TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES comments (key), purpose TEXT NOT NULL CHECK (purpose IN (${PURPOSES.map((purpose) => `'${purpose}'`).join(', ')})),
    added_at REAL NOT NULL, posting_at REAL, there_before TEXT, posted_at REAL, posted_post TEXT, posted_url TEXT, refused TEXT
  )`;
const POSTED_INDEX = 'CREATE INDEX IF NOT EXISTS comment_posts_posted ON comment_posts (posted_post)';
// The exact verified draft must have landed. A start, failed draft or webhook has no completion receipt.
const COMPLETIONS_VIEW = `CREATE VIEW IF NOT EXISTS comment_completions AS
    SELECT c.key AS work_id, c.source, c.ref, a.run AS run_id, a.commit_url, a.evidence,
           p.posted_post AS post, p.posted_url AS url, p.posted_at
    FROM discord_attempts a JOIN comments c ON c.key = a.key
    JOIN comment_posts p ON p.key = a.key AND p.id = a.verified_post
    WHERE a.state = 'completed' AND p.purpose = 'reply' AND p.posted_post IS NOT NULL`;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS comment_sources (
    source TEXT PRIMARY KEY, cursor TEXT, read_at REAL, failing_since REAL, failure TEXT, watched TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    key TEXT PRIMARY KEY, source TEXT NOT NULL, found TEXT NOT NULL CHECK (found IN ('queued', 'before', 'agent')),
    kind TEXT NOT NULL, post TEXT NOT NULL, target_key TEXT NOT NULL, target TEXT NOT NULL, ref TEXT NOT NULL, url TEXT NOT NULL,
    opening TEXT, acknowledgement_line TEXT, found_at REAL NOT NULL, delivery TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS comments_undelivered ON comments (target_key) WHERE found = 'queued' AND delivery IS NULL`,
  `CREATE TABLE IF NOT EXISTS comment_deliveries (
    id TEXT PRIMARY KEY, target_key TEXT NOT NULL, target TEXT NOT NULL, prepared_at REAL NOT NULL, told_at REAL
  )`,
  'CREATE INDEX IF NOT EXISTS comment_deliveries_untold ON comment_deliveries (target_key) WHERE told_at IS NULL',
  `CREATE TABLE IF NOT EXISTS comment_withdrawals (
    delivery TEXT NOT NULL REFERENCES comment_deliveries (id), key TEXT NOT NULL REFERENCES comments (key),
    whole INTEGER NOT NULL, withdrawn_at REAL NOT NULL, PRIMARY KEY (delivery, key)
  )`,
  // Each try of a comment under the rule for handing it over again (`tries.ts`): its first handover, then each again, by the delivery that made it.
  `CREATE TABLE IF NOT EXISTS comment_tries (
    key TEXT NOT NULL REFERENCES comments (key), try INTEGER NOT NULL, delivery TEXT NOT NULL REFERENCES comment_deliveries (id),
    PRIMARY KEY (key, try)
  )`,
  'CREATE INDEX IF NOT EXISTS comment_tries_delivery ON comment_tries (delivery)',
  `CREATE TABLE IF NOT EXISTS ${postsTable('comment_posts')}`,
  POSTED_INDEX,
  // What Check style decided of each reply, beside it: `reasons` a JSON array; `delivery`, for one sent back, the delivery that told its drafting thread.
  `CREATE TABLE IF NOT EXISTS comment_post_styles (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), verdict TEXT NOT NULL CHECK (verdict IN ('passes', 'sent back', 'not posted')),
    reasons TEXT NOT NULL, checked_at REAL NOT NULL, delivery TEXT
  )`,
  // A message gets one reply of each kind. A reply kept before 0.31.3 has no kind and limits none.
  `CREATE TABLE IF NOT EXISTS ${replyKindsTable('comment_reply_kinds')}`,
  // The link to the plan pending when a comment was found, which its addendum names. Its event's file goes once it is told.
  `CREATE TABLE IF NOT EXISTS comment_pending_plans (
    key TEXT PRIMARY KEY REFERENCES comments (key), plan_url TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_reads (
    key TEXT PRIMARY KEY REFERENCES comments (key), message_at REAL NOT NULL, eyes_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_dispatches (
    delivery TEXT PRIMARY KEY REFERENCES comment_deliveries (id), dispatched_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_reply_times (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), delivery TEXT NOT NULL REFERENCES comment_dispatches (delivery),
    read_key TEXT REFERENCES comment_reads (key), sending_at REAL NOT NULL
  )`,
  // Since 0.31.10 the parts of a reply's time are frozen with it, in seconds, Read none where unknown. One frozen before has
  // none, and keeps the three lines it was first tried with.
  `CREATE TABLE IF NOT EXISTS comment_reply_durations (
    id TEXT PRIMARY KEY REFERENCES comment_reply_times (id), read REAL, waiting REAL NOT NULL, agentic REAL NOT NULL,
    posting REAL NOT NULL, total REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_reply_parts (
    id TEXT NOT NULL REFERENCES comment_reply_times (id), part INTEGER NOT NULL, post TEXT NOT NULL UNIQUE, url TEXT NOT NULL,
    PRIMARY KEY (id, part)
  )`,
  // Keep the 0.29 table and its unique task/run bindings across sources and upgrades.
  `CREATE TABLE IF NOT EXISTS discord_attempts (
    key TEXT NOT NULL REFERENCES comments (key), attempt INTEGER NOT NULL, owner TEXT NOT NULL,
    task TEXT NOT NULL UNIQUE, node TEXT NOT NULL, provider TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL, claimed_at REAL, reported_at REAL NOT NULL, commit_url TEXT, evidence TEXT, verified_post TEXT REFERENCES comment_posts (id),
    PRIMARY KEY (key, attempt)
  )`,
  COMPLETIONS_VIEW,
  // Since 0.16.0 a Doc has no comments from before: one no agent has replied to is queued, so one kept as from before is forgotten.
  "DELETE FROM comments WHERE found = 'before' AND source LIKE 'google-doc:%'",
];

/**
 * Before 0.31.9 a reply's kind was an answer or a plan. SQLite cannot change a table's CHECK, so the table is made again
 * allowing every kind, with its rows, in one transaction, as SQLite's ALTER TABLE page describes.
 */
const allowEveryReplyKind = (db: Database) => {
  db.transaction(() => {
    const table = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comment_reply_kinds'").get();
    if (table === null || Object.keys(REPLY_KINDS).every((kind) => table.sql.includes(`'${kind}'`))) return;
    db.run(`CREATE TABLE ${replyKindsTable('new_comment_reply_kinds')}`);
    db.run('INSERT INTO new_comment_reply_kinds (id, kind) SELECT id, kind FROM comment_reply_kinds ORDER BY rowid');
    db.run('DROP TABLE comment_reply_kinds');
    db.run('ALTER TABLE new_comment_reply_kinds RENAME TO comment_reply_kinds');
  }).immediate();
};

/**
 * Before 0.31.12 a post was a reply or an acknowledgement. SQLite cannot change a table's CHECK, so the posts table is made
 * again allowing a note, with its rows in their order, in one transaction, as SQLite's ALTER TABLE page describes. Its index
 * and the view that reads it are made again with it, and its trigger by `SqliteDispatch`, which runs next. Where foreign keys
 * are enforced, they are off while it is made, since the tables that refer to it keep their rows, and checked before it commits.
 */
const allowEveryPurpose = (db: Database) => {
  const allowsEvery = () => {
    const table = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comment_posts'").get();
    return table === null || PURPOSES.every((purpose) => table.sql.includes(`'${purpose}'`));
  };
  if (allowsEvery()) return;
  // SQLite changes this setting only outside a transaction.
  const enforced = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys === 1;
  if (enforced) db.run('PRAGMA foreign_keys = OFF');
  try {
    db.transaction(() => {
      if (allowsEvery()) return;
      db.run('DROP VIEW IF EXISTS comment_completions');
      db.run(`CREATE TABLE ${postsTable('new_comment_posts')}`);
      db.run(`INSERT INTO new_comment_posts (${POST_COLUMNS}) SELECT ${POST_COLUMNS} FROM comment_posts ORDER BY rowid`);
      db.run('DROP TABLE comment_posts');
      db.run('ALTER TABLE new_comment_posts RENAME TO comment_posts');
      db.run(POSTED_INDEX);
      db.run(COMPLETIONS_VIEW);
      if (enforced && db.query('PRAGMA foreign_key_check').all().length > 0) throw new Error('a row refers to a post the posts table no longer holds');
    }).immediate();
  } finally {
    if (enforced) db.run('PRAGMA foreign_keys = ON');
  }
};

/** Why different words are not posted where the comment already has a reply of their kind (`null`: any reply), naming that reply. */
const alreadyHas = (input: { readonly kind: ReplyKind | null; readonly url: string | null }): string =>
  `this comment already has ${input.kind === null ? 'a reply' : REPLY_KINDS[input.kind]} ${input.url === null ? 'waiting to be posted' : `at ${input.url}`}`;

/** A post to keep, of any purpose: `addPost`'s, or the note `noteNoReply` keeps. */
type PostInput = Omit<Parameters<ICommentStore['addPost']>[0], 'purpose'> & { readonly purpose: Purpose };

interface EventRow { readonly key: string; readonly source: string; readonly kind: string; readonly post: string; readonly target: string; readonly ref: string; readonly url: string; readonly opening: string | null; readonly acknowledgement_line: string | null }
interface PostRow extends EventRow { readonly purpose: string; readonly posting_at: number | null; readonly there_before: string | null; readonly posted_post: string | null; readonly posted_url: string | null; readonly refused: string | null; readonly verdict: string | null; readonly reasons: string | null; readonly overlong_title_words: number | null }
interface SentBackRow extends EventRow { readonly post_id: string; readonly reasons: string }
interface DeliveryRow { readonly id: string; readonly target: string }
interface TimingRow {
  readonly key: string; readonly message_at: number | null; readonly eyes_at: number | null;
  readonly dispatched_at: number; readonly added_at: number; readonly found_at: number; readonly sending_at: number;
}
interface TimelineRow {
  readonly assignment: Assignment; readonly key: string; readonly kind: string; readonly delivery: string | null;
  readonly found_at: number; readonly message_at: number | null; readonly eyes_at: number | null; readonly added_at: number; readonly sending_at: number;
}
interface DurationsRow { readonly read: number | null; readonly waiting: number; readonly agentic: number; readonly posting: number; readonly total: number }

const decodeKept = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(KeptPlace)));
const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(Target));
const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SourceEvent));
const decodePosts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** An approval whose acknowledgement was refused is never delivered: the agent could not say it is working on it. */
const DELIVERABLE = `NOT EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose = 'acknowledgement' AND p.refused IS NOT NULL)`;

/** The comments a reply was posted to: an agent's, or a "Done in" from before 0.15.0. An acknowledgement or a note answers none. */
const ANSWERED = `SELECT key FROM comment_posts WHERE purpose IN ('reply', 'edit') AND posted_post IS NOT NULL`;

/**
 * Whether a comment, `c`, is open under the rule for handing it over again (`tries.ts`): it had a try, and since then no reply
 * to it was posted, no note queued and no delivery of it withdrawn.
 */
const OPEN = `EXISTS (SELECT 1 FROM comment_tries t WHERE t.key = c.key) AND c.key NOT IN (${ANSWERED})
  AND NOT EXISTS (SELECT 1 FROM comment_posts note WHERE note.key = c.key AND note.purpose = 'note')
  AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.key = c.key)`;
/**
 * Whether comment `c` is due for another try or its note at ?1: it is open, no try of it waits to be told, no reply of it
 * stands waiting to be checked or posted, and its newest request for a draft was told at least `TRY_UNANSWERED_AFTER_SECONDS`
 * before ?1 with no draft since.
 */
const DUE = `${OPEN}
  AND NOT EXISTS (SELECT 1 FROM comment_tries t JOIN comment_deliveries d ON d.id = t.delivery WHERE t.key = c.key AND d.told_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM comment_posts post WHERE post.key = c.key AND post.purpose = 'reply' AND ${ACTIVE_POST})
  AND COALESCE((SELECT r.answered IS NULL AND d.told_at <= ?1 - ${TRY_UNANSWERED_AFTER_SECONDS}
    FROM comment_runs r JOIN comment_deliveries d ON d.id = r.delivery
    WHERE r.key = c.key AND d.told_at IS NOT NULL ORDER BY d.told_at DESC, d.rowid DESC LIMIT 1), 0)`;
/** The comments whose conversation the rule for handing over again covers: those outside the dispatch experiment, whose turns are never repeated. */
const UNDER_RULE = `SELECT r.key FROM comment_routes r JOIN comment_conversations a ON a.conversation = r.conversation WHERE a.assignment = 'off'`;

/** The drafts sent back and in no delivery yet, `c` their events, `p` their posts and `s` their verdicts: a FROM clause and its WHERE. */
const SENT_BACK = `comment_post_styles s JOIN comment_posts p ON p.id = s.id JOIN comments c ON c.key = p.key WHERE s.verdict = 'sent back'`;
const UNTOLD = 'told_at IS NULL AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.delivery = d.id AND w.whole = 1)';
const recoveryId = (key: string, run: string) => keyOf({ of: key, id: run });

const heldEvent = (key: string) => `event-${key}.json`;
const heldMessage = (id: string) => `delivery-${id}.md`;
const heldPost = (id: string) => `post-${id}.md`;

const known = (r: EventRow): KnownEvent => ({ key: r.key, source: r.source, kind: r.kind as EventKind, post: r.post, target: decodeTarget(r.target), ref: r.ref, url: r.url, opening: r.opening, acknowledgementLine: r.acknowledgement_line });

/** The watch's tables in one SQLite database, and the words of what waits in files. Every statement is prepared as it opens, so a wrong one fails there. */
export class SqliteCommentStore implements ICommentStore {
  readonly metrics = new DispatchMetrics();
  readonly dispatch: SqliteDispatch;
  readonly titles: SqliteThreadTitles;
  readonly settlements: SqliteSettlements;
  readonly feedback: SqliteFeedback;
  private readonly sql;

  constructor(private readonly db: Database, private readonly held: IHeld, flag?: DispatchFlag) {
    db.run('PRAGMA busy_timeout = 5000');
    for (const statement of SCHEMA) db.run(statement);
    allowEveryReplyKind(db);
    allowEveryPurpose(db);
    this.dispatch = new SqliteDispatch(db, flag);
    this.settlements = new SqliteSettlements(db);
    this.titles = new SqliteThreadTitles(db);
    this.feedback = new SqliteFeedback(db, held);
    const of = 'c.key, c.source, c.kind, c.post, c.target, c.ref, c.url, c.opening, c.acknowledgement_line';
    this.sql = {
      read: db.query<null, [string, number, number]>('INSERT INTO comment_reads (key, message_at, eyes_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING'),
      dispatch: db.query<null, [string, number]>('INSERT INTO comment_dispatches (delivery, dispatched_at) VALUES (?, ?) ON CONFLICT (delivery) DO NOTHING'),
      confirmed: db.query<PartReceipt, [string]>('SELECT post, url FROM comment_reply_parts WHERE id = ? ORDER BY part'),
      confirm: db.query<null, [string, number, string, string]>('INSERT INTO comment_reply_parts (id, part, post, url) VALUES (?, ?, ?, ?)'),
      // The last dispatch for this comment before the draft arrived may be a request to redraft.
      // A post already tried by an older daemon must still match its original, untimed words.
      freezeTiming: db.query<null, [number, string]>(`
        INSERT INTO comment_reply_times (id, delivery, read_key, sending_at)
        SELECT p.id, d.delivery, r.key, ?
        FROM comment_posts p JOIN comments c ON c.key = p.key
        LEFT JOIN comment_reads r ON r.key = c.key
        JOIN comment_dispatches d ON d.delivery IN (
          SELECT c.delivery UNION ALL
          SELECT s.delivery FROM comment_posts draft JOIN comment_post_styles s ON s.id = draft.id
          WHERE draft.key = c.key AND s.verdict = 'sent back'
          UNION ALL SELECT t.delivery FROM comment_tries t WHERE t.key = c.key
        )
        WHERE p.id = ? AND p.purpose = 'reply' AND p.there_before IS NULL AND d.dispatched_at <= p.added_at
        ORDER BY d.rowid DESC LIMIT 1 ON CONFLICT (id) DO NOTHING`),
      threeLines: db.query<TimingRow, [string]>(`
        SELECT c.key, r.message_at, r.eyes_at, d.dispatched_at, p.added_at, c.found_at, t.sending_at
        FROM comment_reply_times t JOIN comment_posts p ON p.id = t.id JOIN comments c ON c.key = p.key
        JOIN comment_dispatches d ON d.delivery = t.delivery LEFT JOIN comment_reads r ON r.key = t.read_key
        WHERE t.id = ?`),
      timeline: db.query<TimelineRow, [string]>(`
        SELECT c.key, c.kind, c.delivery, c.found_at, COALESCE(a.assignment, 'off') AS assignment, r.message_at, r.eyes_at, p.added_at, t.sending_at
        FROM comment_reply_times t JOIN comment_posts p ON p.id = t.id JOIN comments c ON c.key = p.key LEFT JOIN comment_reads r ON r.key = t.read_key
        LEFT JOIN comment_routes cr ON cr.key = c.key LEFT JOIN comment_conversations a USING(conversation)
        WHERE t.id = ?`),
      dispatchOf: db.query<{ dispatched_at: number }, [string]>('SELECT dispatched_at FROM comment_dispatches WHERE delivery = ?'),
      // Each request for the comment: its delivery, each delivery of a draft of a reply to it sent back to be redrafted, and each try that handed it over again.
      requests: db.query<{ at: number }, [string, number]>(`SELECT d.dispatched_at AS at FROM comment_dispatches d WHERE d.delivery IN (
          SELECT c.delivery FROM comments c WHERE c.key = ?1
          UNION SELECT s.delivery FROM comment_posts draft JOIN comment_post_styles s ON s.id = draft.id WHERE draft.key = ?1 AND s.verdict = 'sent back'
          UNION SELECT t.delivery FROM comment_tries t WHERE t.key = ?1
        ) AND d.dispatched_at <= ?2 ORDER BY d.dispatched_at`),
      drafts: db.query<{ at: number }, [string, number]>(
        "SELECT added_at AS at FROM comment_posts WHERE key = ? AND purpose = 'reply' AND added_at <= ? ORDER BY added_at, rowid"),
      keepDurations: db.query<null, [string, number | null, number, number, number, number]>(
        'INSERT INTO comment_reply_durations (id, read, waiting, agentic, posting, total) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING'),
      durations: db.query<DurationsRow, [string]>('SELECT read, waiting, agentic, posting, total FROM comment_reply_durations WHERE id = ?'),
      cursor: db.query<{ cursor: string | null }, [string]>('SELECT cursor FROM comment_sources WHERE source = ?'),
      known: db.query<{ key: string }, [string]>('SELECT key FROM comments WHERE key = ?'),
      insert: db.query<{ key: string }, [string, string, Found, string, string, string, string, string, string, string | null, string | null, number]>(
        `INSERT INTO comments (key, source, found, kind, post, target_key, target, ref, url, opening, acknowledgement_line, found_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO NOTHING RETURNING key`),
      moved: db.query<null, [string, string, number, string]>(
        `INSERT INTO comment_sources (source, cursor, read_at, watched) VALUES (?, ?, ?, ?)
         ON CONFLICT (source) DO UPDATE SET cursor = excluded.cursor, read_at = excluded.read_at, watched = excluded.watched, failing_since = NULL, failure = NULL`),
      failing: db.query<{ failing_since: number | null }, [string]>('SELECT failing_since FROM comment_sources WHERE source = ?'),
      failed: db.query<null, [string, number, string, string]>(
        `INSERT INTO comment_sources (source, failing_since, failure, watched) VALUES (?, ?, ?, ?)
         ON CONFLICT (source) DO UPDATE SET failing_since = COALESCE(failing_since, excluded.failing_since), failure = excluded.failure, watched = excluded.watched`),
      watched: db.query<{ watched: string | null }, [string]>('SELECT watched FROM comment_sources WHERE source = ?'),
      event: db.query<EventRow, [string]>(`SELECT ${of} FROM comments c WHERE c.key = ? AND c.found = 'queued'`),
      toDeliver: db.query<{ target_key: string }, []>(
        `SELECT target_key, MIN(at) AS first FROM (
           SELECT target_key, found_at AS at FROM comments c WHERE found = 'queued' AND delivery IS NULL AND ${DELIVERABLE}
           UNION ALL SELECT target_key, prepared_at AS at FROM comment_deliveries d WHERE ${UNTOLD}
           UNION ALL SELECT c.target_key, s.checked_at AS at FROM ${SENT_BACK} AND s.delivery IS NULL
         ) GROUP BY target_key ORDER BY first`),
      sentBack: db.query<SentBackRow, [string, string | null]>(`SELECT ${of}, p.id AS post_id, s.reasons FROM ${SENT_BACK} AND c.target_key = ? AND s.delivery IS ? ORDER BY s.checked_at, s.rowid`),
      sentBackInDelivery: db.query<{ id: string }, [string, string]>(`UPDATE comment_post_styles SET delivery = ? WHERE id = ? AND verdict = 'sent back' AND delivery IS NULL RETURNING id`),
      sentBackTold: db.query<{ id: string }, [string]>('SELECT id FROM comment_post_styles WHERE delivery = ?'),
      addStyle: db.query<null, [string, string, string, number]>('INSERT INTO comment_post_styles (id, verdict, reasons, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING'),
      sentBackCount: db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM comment_post_styles s JOIN comment_posts p ON p.id = s.id WHERE p.key = ? AND s.verdict = 'sent back'`),
      undelivered: db.query<{ key: string; source: string }, [string, string | null]>(`SELECT key, source FROM comments c WHERE target_key = ? AND found = 'queued' AND delivery IS ? AND ${DELIVERABLE} ORDER BY found_at, rowid`),
      inDelivery: db.query<{ key: string }, [string, string]>(`UPDATE comments SET delivery = ? WHERE key = ? AND found = 'queued' AND delivery IS NULL RETURNING key`),
      prepare: db.query<null, [string, string, string, number]>('INSERT INTO comment_deliveries (id, target_key, target, prepared_at) VALUES (?, ?, ?, ?)'),
      untoldOne: db.query<{ id: string }, [string]>('SELECT id FROM comment_deliveries WHERE id = ? AND told_at IS NULL'),
      untold: db.query<DeliveryRow, [string]>(`SELECT id, target FROM comment_deliveries d WHERE target_key = ? AND ${UNTOLD} ORDER BY prepared_at LIMIT 1`),
      deliveryEvents: db.query<EventRow, [string]>(`SELECT ${of} FROM comments c WHERE c.delivery = ?1
        UNION SELECT ${of} FROM ${SENT_BACK} AND s.delivery = ?1
        UNION SELECT ${of} FROM comment_tries t JOIN comments c ON c.key = t.key WHERE t.delivery = ?1`),
      recoveries: db.query<EventRow & { run: string }, [string]>(`SELECT ${of}, a.run FROM discord_attempts a
        JOIN comments c ON a.key = c.key JOIN comment_deliveries d ON d.target_key = c.target_key
        WHERE d.id = ? AND a.state = 'failed' AND c.source = 'slack'`),
      withdrawn: db.query<{ key: string }, [string]>('SELECT key FROM comment_withdrawals WHERE delivery = ?'),
      withdraw: db.query<null, [string, string, number, number]>(`INSERT INTO comment_withdrawals (delivery, key, whole, withdrawn_at)
        VALUES (?, ?, ?, ?) ON CONFLICT (delivery, key) DO UPDATE SET whole = excluded.whole`),
      told: db.query<null, [number, string]>('UPDATE comment_deliveries SET told_at = ? WHERE id = ? AND told_at IS NULL'),
      keysTold: db.query<{ key: string }, [string]>('SELECT key FROM comments WHERE delivery = ?1 UNION SELECT key FROM comment_tries WHERE delivery = ?1'),
      // Each comment a delivery handed over the first time, where the rule covers its conversation, has its first try.
      firstTries: db.query<null, [string]>(`INSERT INTO comment_tries (key, try, delivery)
        SELECT c.key, 1, ?1 FROM comments c WHERE c.delivery = ?1 AND c.found = 'queued' AND c.key IN (${UNDER_RULE})
        ON CONFLICT (key, try) DO NOTHING`),
      open: db.query<{ key: string }, [string]>(`SELECT c.key FROM comments c WHERE c.key = ? AND ${OPEN}`),
      closedBy: db.query<{ key: string }, [string]>(`SELECT c.key FROM comment_posts p JOIN comments c ON c.key = p.key
        WHERE p.id = ? AND EXISTS (SELECT 1 FROM comment_tries t WHERE t.key = c.key) AND NOT (${OPEN})`),
      openTries: db.query<{ tries: number }, [string]>(`SELECT (SELECT MAX(t.try) FROM comment_tries t WHERE t.key = c.key) AS tries
        FROM comments c WHERE c.key = ? AND ${OPEN}`),
      due: db.query<{ key: string }, [number]>(`SELECT c.key FROM comments c WHERE ${DUE} ORDER BY c.found_at, c.rowid`),
      dueOne: db.query<{ tries: number; target_key: string; target: string }, [number, string]>(`SELECT c.target_key, c.target,
        (SELECT MAX(t.try) FROM comment_tries t WHERE t.key = c.key) AS tries FROM comments c WHERE c.key = ?2 AND ${DUE}`),
      tryOf: db.query<{ delivery: string }, [string, number]>('SELECT delivery FROM comment_tries WHERE key = ? AND try = ?'),
      addTry: db.query<null, [string, number, string]>('INSERT INTO comment_tries (key, try, delivery) VALUES (?, ?, ?)'),
      noteOf: db.query<{ id: string }, [string]>("SELECT id FROM comment_posts WHERE key = ? AND purpose = 'note'"),
      worker: db.query<Worker & { readonly claimed_at: number | null }, [string]>('SELECT * FROM discord_attempts WHERE key = ? ORDER BY attempt DESC LIMIT 1'),
      bound: db.query<{ key: string }, [string, string, string, string]>(
        'SELECT key FROM discord_attempts WHERE (thread = ? AND key <> ?) OR task = ? OR run = ? LIMIT 1'),
      assigned: db.query<{ key: string }, [string]>(
        `SELECT key FROM comments c WHERE key = ? AND kind = 'plan approved' AND delivery IS NOT NULL
         AND (source <> 'slack' OR (EXISTS (SELECT 1 FROM comment_dispatches d WHERE d.delivery = c.delivery)
           AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.key = c.key)))`),
      // An attempt holds the latest run reported for its task. Once it has a verified completion, the run changes only with new verified evidence.
      report: db.query<null, [string, number, string, string, string, string, string, string, string, number | null, number]>(
        `INSERT INTO discord_attempts (key, attempt, owner, task, node, provider, thread, run, state, claimed_at, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key, attempt) DO UPDATE SET
         run = CASE WHEN verified_post IS NULL THEN excluded.run ELSE run END,
         state = excluded.state, claimed_at = COALESCE(claimed_at, excluded.claimed_at), reported_at = excluded.reported_at`),
      verified: db.query<null, [string, string, string, string, string, number]>(
        'UPDATE discord_attempts SET run = ?, commit_url = ?, evidence = ?, verified_post = ? WHERE key = ? AND attempt = ?'),
      activeReply: db.query<{ id: string; posted_url: string | null }, [string, ReplyKind | null]>(
        `SELECT post.id, post.posted_url FROM comment_posts post LEFT JOIN comment_reply_kinds k ON k.id = post.id
         WHERE post.key = ?1 AND post.purpose = 'reply' AND (?2 IS NULL OR k.kind = ?2) AND ${ACTIVE_POST} ORDER BY post.rowid LIMIT 1`),
      addPost: db.query<null, [string, string, string, number]>('INSERT INTO comment_posts (id, key, purpose, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING'),
      addKind: db.query<null, [string, ReplyKind]>('INSERT INTO comment_reply_kinds (id, kind) VALUES (?, ?) ON CONFLICT (id) DO NOTHING'),
      keepPendingPlan: db.query<null, [string, string]>('INSERT INTO comment_pending_plans (key, plan_url) VALUES (?, ?)'),
      pendingPlan: db.query<{ plan_url: string }, [string]>('SELECT plan_url FROM comment_pending_plans WHERE key = ?'),
      post: db.query<PostRow, [string]>(`SELECT ${of}, p.purpose, p.posting_at, p.there_before, p.posted_post, p.posted_url, p.refused,
        s.verdict, s.reasons, t.words AS overlong_title_words FROM comment_posts p JOIN comments c ON c.key = p.key
        LEFT JOIN comment_post_styles s ON s.id = p.id LEFT JOIN comment_title_overflows t ON t.post_id = p.id WHERE p.id = ?`),
      posting: db.query<null, [number, string, string]>('UPDATE comment_posts SET posting_at = ?, there_before = COALESCE(there_before, ?) WHERE id = ?'),
      notPosted: db.query<null, [string]>('UPDATE comment_posts SET posting_at = NULL, there_before = NULL WHERE id = ?'),
      toPost: db.query<{ id: string }, [number]>(
        `SELECT id FROM comment_posts p WHERE posted_at IS NULL AND refused IS NULL AND (posting_at IS NULL OR posting_at <= ?)
         AND (purpose <> 'acknowledgement' OR EXISTS (
           SELECT 1 FROM discord_attempts a WHERE a.key = p.key AND a.claimed_at IS NOT NULL AND a.state IN ('running', 'completed')
         ))
         AND (NOT EXISTS (SELECT 1 FROM discord_attempts a WHERE a.verified_post = p.id)
           OR EXISTS (SELECT 1 FROM comment_posts start WHERE start.key = p.key AND start.purpose = 'acknowledgement' AND start.posted_post IS NOT NULL))
         AND NOT EXISTS (SELECT 1 FROM comment_post_styles s WHERE s.id = p.id AND s.verdict <> 'passes') ORDER BY added_at, rowid`),
      posted: db.query<null, [number, string, string, string]>('UPDATE comment_posts SET posted_at = ?, posted_post = ?, posted_url = ? WHERE id = ? AND posted_at IS NULL'),
      refused: db.query<null, [string, string]>('UPDATE comment_posts SET refused = ? WHERE id = ? AND posted_at IS NULL'),
      postedHere: db.query<{ id: string }, [string, string]>(`
        SELECT p.id FROM comment_posts p JOIN comments c ON c.key = p.key
        WHERE c.source = ?1 AND (p.posted_post = ?2 OR p.id IN (SELECT id FROM comment_reply_parts WHERE post = ?2))`),
      answered: db.query<{ key: string }, [string]>(`${ANSWERED} AND key = ? LIMIT 1`),
      unanswered: db.query<{ ref: string }, [string]>(`SELECT ref FROM comments WHERE source = ? AND found = 'queued' AND kind = 'comment' AND key NOT IN (${ANSWERED})`),
      newestThere: db.query<{ kind: string }, [string]>(
        `SELECT n.kind FROM comments e JOIN comments n ON n.source = e.source AND n.ref = e.ref AND n.found = 'queued' WHERE e.key = ? ORDER BY n.rowid DESC LIMIT 1`),
    };
  }

  *cursorOf(source: string): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return Option.fromNullishOr((yield* this.attempt('read a cursor', () => this.sql.cursor.get(source)))?.cursor);
  }

  *take(input: { readonly source: string; readonly listing: Listing; readonly classify: (listed: Listed) => Found; readonly at: number }): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const { source, listing, classify, at } = input;
    const choices = yield* this.dispatch.choices(source, listing.events);
    return yield* this.attempt('take a listing', () => this.db.transaction(() => {
      const taken = this.keep({ source, events: listing.events, classify, choices, at });
      for (const signal of listing.settles) this.settlements.capture({ source, signal, at });
      const kept = this.kept(source);
      this.sql.moved.run(source, listing.cursor, at, JSON.stringify(listing.watched.map((read) => afterRead({ kept: kept.find((k) => k.id === read.id) ?? null, read, at }))));
      return taken;
    }).immediate());
  }

  *takeMissed(input: { readonly source: string; readonly events: ReadonlyArray<Listed>; readonly classify: (listed: Listed) => Found; readonly at: number }): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const { source, events, classify, at } = input;
    const choices = yield* this.dispatch.choices(source, events);
    return yield* this.attempt('take what the sweep found', () => this.db.transaction(() => this.keep({ source, events, classify, choices, at })).immediate());
  }

  /** Inside a transaction: each event not found before, kept with why it is or is not queued. Gives the events it queued. */
  private keep(input: { readonly source: string; readonly events: ReadonlyArray<Listed>; readonly classify: (listed: Listed) => Found; readonly choices: ReadonlyMap<string, Assignment>; readonly at: number }): ReadonlyArray<string> {
    const { source, classify, choices, at } = input;
    const taken: string[] = [];
    for (const { event, ...listed } of input.events) {
      if (this.sql.known.get(event.key) !== null) continue;
      const found = classify({ event, ...listed });
      // Written before its row is committed: a row without its words could not be delivered.
      if (found === 'queued') this.held.write({ name: heldEvent(event.key), text: JSON.stringify(event) });
      const route = found === 'queued' && isOrderKind(event.kind);
      const queue = route ? this.dispatch.assign(source, event, choices, targetKey(event.target)) : targetKey(event.target);
      const row = this.sql.insert.get(event.key, source, found, event.kind, event.post, queue, JSON.stringify(event.target), event.ref, event.url, event.opening, event.acknowledgementLine, at);
      if (row !== null && found === 'queued') {
        if (route) this.dispatch.attach(source, event);
        taken.push(row.key);
        if (event.conversationTitle !== undefined) this.titles.capture({ key: row.key, source, title: event.conversationTitle });
        if (event.discordPlan !== undefined) this.sql.keepPendingPlan.run(row.key, event.discordPlan);
        this.settlements.place({ key: row.key, source, conversation: listed.conversation });
        this.feedback.capture({ event, at });
      }
    }
    return taken;
  }

  *recordRead({ key, messageAt, eyesAt }: CommentRead): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record when the comment was read', () => this.sql.read.run(key, messageAt, eyesAt));
  }

  *recordDispatch({ id, at, exclusive }: Parameters<ICommentStore['recordDispatch']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('claim the delivery', () => {
      const { changes } = this.sql.dispatch.run(id, at);
      if (exclusive && !changes) throw new Error('already dispatched, reconcile the original run');
    });
  }

  *confirmedParts(id: string): Effect.fn.Return<ReadonlyArray<PartReceipt>, WatchStoreError> {
    return yield* this.attempt('read confirmed reply parts', () => this.sql.confirmed.all(id));
  }

  *recordPart({ id, part, receipt }: { readonly id: string; readonly part: number; readonly receipt: PartReceipt }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a confirmed reply part', () => this.sql.confirm.run(id, part, receipt.post, receipt.url));
  }

  *replyTiming({ id, at }: { readonly id: string; readonly at: number }): Effect.fn.Return<Option.Option<ReplyTiming>, WatchStoreError> {
    const { frozen, timing } = yield* this.attempt('record reply timing', () => this.db.transaction(() => {
      const first = this.sql.freezeTiming.run(at, id).changes === 1;
      const row = first ? this.sql.timeline.get(id) : null;
      const frozen = row === null ? null : { assignment: row.assignment, durations: replyDurations(this.timelineOf(row)) };
      if (frozen !== null) {
        const { maybeRead, waiting, agentic, posting, total } = frozen.durations;
        this.sql.keepDurations.run(id, Option.getOrNull(maybeRead), waiting, agentic, posting, total);
      }
      return { frozen, timing: this.frozenTiming(id) };
    }).immediate());
    if (frozen !== null) yield* this.metrics.observeReply(frozen.assignment, frozen.durations);
    return timing;
  }

  /** What a reply's times are worked out from: an approval's clock starts when the watch read it, and its Read ends as its work is requested. */
  private timelineOf(row: TimelineRow): ReplyTimeline {
    const approval = row.kind === 'plan approved';
    const read = row.message_at === null || row.eyes_at === null ? null : { messageAt: row.message_at, eyesAt: row.eyes_at };
    const firstRequest = row.delivery === null ? null : this.sql.dispatchOf.get(row.delivery)?.dispatched_at ?? null;
    return {
      startedAt: approval || read === null ? row.found_at : read.messageAt,
      maybeReadEnd: approval ? Option.fromNullishOr(firstRequest) : read === null ? Option.none() : Option.some(read.eyesAt),
      requests: this.sql.requests.all(row.key, row.added_at).map((r) => r.at),
      drafts: this.sql.drafts.all(row.key, row.added_at).map((r) => r.at),
      sendingAt: row.sending_at,
    };
  }

  /** A reply's frozen times: the parts, or for one first tried before 0.31.10, the three lines it was tried with; none untimed. */
  private frozenTiming(id: string): Option.Option<ReplyTiming> {
    const kept = this.sql.durations.get(id);
    if (kept !== null) return Option.some({ durations: { maybeRead: Option.fromNullishOr(kept.read), waiting: kept.waiting, agentic: kept.agentic, posting: kept.posting, total: kept.total } });
    const row = this.sql.threeLines.get(id);
    if (row === null) return Option.none();
    return Option.some(threeLinesOf({
      maybeRead: row.message_at === null || row.eyes_at === null ? Option.none() : Option.some({ key: row.key, messageAt: row.message_at, eyesAt: row.eyes_at }),
      dispatchedAt: row.dispatched_at, repliedAt: row.added_at, receivedAt: row.found_at, sendingAt: row.sending_at,
    }));
  }

  *listingFailed({ source, why, plain, at }: { readonly source: Pick<ICommentSource, 'id' | 'settings'>; readonly why: string; readonly plain: string; readonly at: number }): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt('record a failed listing', () => {
      const was = this.sql.failing.get(source.id)?.failing_since ?? null;
      const kept = this.kept(source.id);
      this.sql.failed.run(source.id, at, why, JSON.stringify(source.settings.map((settings) => afterFailure({ kept: kept.find((k) => k.id === settings.id) ?? null, settings, at, reason: plain }))));
      return was === null;
    });
  }

  *watched(source: Pick<ICommentSource, 'id' | 'settings'>): Effect.fn.Return<ReadonlyArray<KeptPlace>, WatchStoreError> {
    return yield* this.attempt('read what is watched', () => {
      const kept = this.kept(source.id);
      return source.settings.map((settings) => asSet({ kept: kept.find((k) => k.id === settings.id) ?? null, settings }));
    });
  }

  /** A source's places as the last read left them; none before the first. */
  private kept(source: string): ReadonlyArray<KeptPlace> {
    const text = this.sql.watched.get(source)?.watched ?? null;
    return text === null ? [] : decodeKept(text);
  }

  *event(key: string): Effect.fn.Return<Option.Option<KnownEvent>, WatchStoreError> {
    return Option.map(Option.fromNullishOr(yield* this.attempt('read an event', () => this.sql.event.get(key))), known);
  }

  *toDeliver(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return (yield* this.attempt('read what to deliver', () => this.sql.toDeliver.all())).map((r) => r.target_key);
  }

  *undelivered(target: string, delivery?: string): Effect.fn.Return<ReadonlyArray<{ readonly source: string; readonly event: SourceEvent }>, WatchStoreError> {
    return yield* this.attempt('read what to deliver', () => this.sql.undelivered.all(target, delivery ?? null).map((r) => ({ source: r.source, event: decodeEvent(this.held.read(heldEvent(r.key))) })));
  }

  *sentBack(target: string, delivery?: string): Effect.fn.Return<ReadonlyArray<SentBack>, WatchStoreError> {
    return yield* this.attempt('read the drafts sent back', () => this.sql.sentBack.all(target, delivery ?? null).map((r) => {
      const owner = isWorkerSource(r.source) && r.kind === 'plan approved' ? this.sql.worker.get(r.key)?.owner : undefined;
      return {
        post: r.post_id, event: known(r), draft: this.held.read(heldPost(r.post_id)), reasons: decodePosts(r.reasons),
        ...(owner === undefined ? {} : { owner }),
      };
    }));
  }

  *prepare(input: Parameters<ICommentStore['prepare']>[0]): Effect.fn.Return<Delivery, WatchStoreError> {
    const { target, events, sentBack, message, at } = input;
    const id = keyOf({ of: targetKey(target), id: [...events, ...sentBack].sort().join('\n') });
    return yield* this.attempt('prepare a delivery', () => {
      try {
        return this.db.transaction(() => {
          if (input.queue && input.queue !== targetKey(target) && (events.length + sentBack.length !== 1 || this.sql.untold.get(input.queue))) {
            throw new Error('each experiment delivery claims one turn in an idle conversation');
          }
          for (const key of events) if (this.sql.inDelivery.get(id, key) === null) throw new Error(`${key} is in a delivery already`);
          for (const post of sentBack) if (this.sql.sentBackInDelivery.get(id, post) === null) throw new Error(`the draft ${post} is in a delivery already`);
          this.sql.prepare.run(id, input.queue ?? targetKey(target), JSON.stringify(target), at);
          this.dispatch.claim(id);
          this.held.write({ name: heldMessage(id), text: message });
          return { id, target, message };
        }).immediate();
      } catch (e) {
        // It lost to another prepare: its words are no delivery's, unless that one is the same and waits to be told.
        if (this.sql.untoldOne.get(id) === null) this.held.remove(heldMessage(id));
        throw e;
      }
    });
  }

  *untold(target: string): Effect.fn.Return<Option.Option<Delivery>, WatchStoreError> {
    return yield* this.attempt('read a delivery', () => {
      const row = this.sql.untold.get(target);
      return row === null ? Option.none() : Option.some({ id: row.id, target: decodeTarget(row.target), message: this.held.read(heldMessage(row.id)) });
    });
  }

  *deliveryEvents(id: string) {
    return yield* this.attempt('read the events in a delivery', () => {
      const rows = this.sql.deliveryEvents.all(id);
      // Recovery is a standalone delivery keyed by the failed run, not the approval's initial delivery.
      if (!rows.length) {
        const failed = this.sql.recoveries.all(id).find((r) => recoveryId(r.key, r.run) === id);
        if (failed) rows.push(failed);
      }
      const withdrawn = new Set(this.sql.withdrawn.all(id).map((r) => r.key));
      return rows.map((r) => ({ ...known(r), withdrawn: withdrawn.has(r.key) }));
    });
  }

  *withdraw({ id, keys, whole, at }: { id: string; keys: ReadonlyArray<string>; whole: boolean; at: number }) {
    yield* this.attempt('withdraw stale work', () => {
      this.db.transaction(() => {
        for (const key of keys) this.sql.withdraw.run(id, key, Number(whole), at);
      }).immediate();
      if (whole) this.releaseDelivery(id);
    });
  }

  /** The words of what a delivery held go, but a comment's that is open: it may be handed over again. */
  private releaseDelivery(id: string) {
    for (const { key } of this.sql.keysTold.all(id)) if (this.sql.open.get(key) === null) this.held.remove(heldEvent(key));
    for (const { id: post } of this.sql.sentBackTold.all(id)) this.held.remove(heldPost(post));
    this.held.remove(heldMessage(id));
  }

  *recordTold({ id, at }: { readonly id: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a delivery', () => {
      this.db.transaction(() => {
        this.sql.told.run(at, id);
        this.sql.firstTries.run(id);
      }).immediate();
      // It is told: its words are kept no longer, but those of a comment it leaves open.
      this.releaseDelivery(id);
    });
  }

  *toHandOverAgain(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return (yield* this.attempt('read the comments to hand over again', () => this.sql.due.all(now))).map((r) => r.key);
  }

  *openComment(key: string): Effect.fn.Return<Option.Option<OpenComment>, WatchStoreError> {
    return yield* this.attempt('read an open comment', () => {
      const row = this.sql.openTries.get(key);
      return row === null ? Option.none() : Option.some({ event: decodeEvent(this.held.read(heldEvent(key))), tries: row.tries });
    });
  }

  *handOverAgain({ key, try: next, message, at }: Parameters<ICommentStore['handOverAgain']>[0]): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    const id = keyOf({ of: key, id: `try ${next}` });
    return yield* this.attempt('prepare a try', () => {
      try {
        return this.db.transaction((): Option.Option<string> => {
          // Prepared before, as by a run cut off after it: the same delivery.
          if (this.sql.tryOf.get(key, next) !== null) return Option.some(id);
          const due = this.sql.dueOne.get(at, key);
          if (due === null || due.tries + 1 !== next) return Option.none();
          // Written before its row is committed, as `prepare` writes a delivery's.
          this.held.write({ name: heldMessage(id), text: message });
          this.sql.prepare.run(id, due.target_key, due.target, at);
          this.sql.addTry.run(key, next, id);
          this.dispatch.claim(id);
          return Option.some(id);
        }).immediate();
      } catch (e) {
        if (this.sql.untoldOne.get(id) === null) this.held.remove(heldMessage(id));
        throw e;
      }
    });
  }

  *noteNoReply({ key, text, at }: Parameters<ICommentStore['noteNoReply']>[0]): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return yield* this.attempt('keep the note that no agent replied', () => {
      const kept = this.db.transaction((): Option.Option<string> => {
        const noted = this.sql.noteOf.get(key);
        if (noted !== null) return Option.some(noted.id);
        return this.sql.dueOne.get(at, key) === null ? Option.none() : Option.some(this.keepPost({ key, purpose: 'note', text, at }));
      }).immediate();
      // It is no longer open: its words go.
      if (Option.isSome(kept)) this.held.remove(heldEvent(key));
      return kept;
    });
  }

  *reportWorker({ key, report, tag, at }: { readonly key: string; readonly report: WorkerReport; readonly tag: string; readonly at: number }) {
    return yield* this.attempt('record the worker', () => this.db.transaction(() => {
      const { worker, verified } = report;
      const event = this.sql.event.get(key);
      if (!event || !isWorkerSource(event.source) || !this.sql.assigned.get(key)) return { refused: 'this approval has no delivery' };
      const previous = this.sql.worker.get(key);
      const same = previous?.attempt === worker.attempt;
      if (same) {
        // A report of the task's first run must be the run this attempt holds. A later run in the same child, once ended, replaces it.
        if (previous.task !== worker.task || previous.owner !== worker.owner || previous.thread !== worker.thread ||
            previous.provider !== worker.provider || previous.node !== worker.node || (worker.run === report.firstRun && previous.run !== worker.run)) {
          return { refused: 'another worker owns this attempt' };
        }
        if (['failed', 'cancelled', 'interrupted', 'completed'].includes(previous.state) && previous.state !== worker.state) {
          return { refused: 'this attempt already ended' };
        }
        if (previous.state === 'failed') return { waiting: 'recovery was already requested' };
      } else {
        const next = previous === null ? worker.attempt === 1
          : previous.state === 'failed' && previous.attempt + 1 === worker.attempt && previous.owner === worker.owner && previous.thread === worker.thread;
        if (!next || this.sql.bound.get(worker.thread, key, worker.task, worker.run)) return { refused: 'stale or conflicting work assignment' };
      }
      if (verified && (!same || previous.claimed_at === null)) return { refused: 'report the running worker before completion' };
      const firstClaim = worker.state === 'running' && (!same || previous.claimed_at === null);
      if (firstClaim && report.threadTitle !== undefined) {
        const maybeCount = overlongTitle(report.threadTitle);
        if (Option.isSome(maybeCount)) return { refused: `${titleLengthFailure(maybeCount.value)} Use the same worker and attempt.` };
      }
      this.sql.report.run(key, worker.attempt, worker.owner, worker.task, worker.node, worker.provider, worker.thread, worker.run,
        worker.state, worker.state === 'running' ? at : null, at);
      if (worker.state === 'failed') {
        // A recovery is a new operation, retried under one delivery ID even after a lost webhook response.
        const delivery = recoveryId(key, worker.run);
        const message = recoveryMessage({ key, url: event.url, worker, delivery });
        this.held.write({ name: heldMessage(delivery), text: message });
        this.sql.prepare.run(delivery, targetKey(decodeTarget(event.target)), event.target, at);
        return { waiting: 'recovery was queued for the owning thread' };
      }
      if (worker.state === 'running') {
        const text = asAgents({ text: ACKNOWLEDGEMENT, opening: null, tag });
        const id = this.keepPost({ key, purpose: 'acknowledgement', text, at });
        if (firstClaim && report.threadTitle !== undefined) {
          this.titles.suggest({ id, name: report.threadTitle, attempt: worker.attempt });
        }
        return { id };
      }
      if (!verified) return { waiting: `the worker is ${worker.state} without verified completion` };
      const text = asAgents({ text: verified.words, opening: null, tag });
      const existing = this.sql.activeReply.get(key, null);
      if (existing !== null) {
        return existing.id === this.postFor({ key, purpose: 'reply', text }).id ? { id: existing.id } : { refused: alreadyHas({ kind: null, url: existing.posted_url }) };
      }
      const id = this.keepPost({ key, purpose: 'reply', text, at });
      this.sql.verified.run(worker.run, verified.commit, verified.evidence, id, key, worker.attempt);
      return { id };
    }).immediate());
  }

  *addPost(input: Parameters<ICommentStore['addPost']>[0]): Effect.fn.Return<string, WatchStoreError | ReplyKindTaken> {
    const kept = yield* this.attempt('keep a post to be made', () => this.db.transaction((): { readonly id: string } | { readonly taken: string } => {
      const event = this.sql.event.get(input.key);
      if (event === null) throw new Error(`${input.key} is no comment in the queue`);
      if (input.purpose === 'reply') {
        // A like gets one reply. Any other message gets one reply of each kind, from whichever agent hands each over first.
        const kind = event.kind === 'reaction' ? null : this.replyKindOf(input);
        const first = this.sql.activeReply.get(input.key, kind);
        // The same words again are that reply, as a retry is. Other words never get its link: they are refused.
        if (first !== null && first.id !== this.postFor(input).id) return { taken: alreadyHas({ kind, url: first.posted_url }) };
      }
      return { id: this.keepPost(input) };
    }).immediate());
    if ('taken' in kept) return yield* Effect.fail(new ReplyKindTaken({ plain: kept.taken }));
    return kept.id;
  }

  /** A reply's kind: an addendum where its words open with the prefix for the plan pending when its comment was found, else a plan or an answer. */
  private replyKindOf({ key, text }: { readonly key: string; readonly text: string }): ReplyKind {
    const pending = this.sql.pendingPlan.get(key);
    if (pending !== null && updatesPlan({ words: text, plan: pending.plan_url })) return 'addendum';
    return isPlan(text) ? 'plan' : 'answer';
  }

  /**
   * The post words are kept as: the one kept before with the same words, or, with a title too long to suggest, one of
   * their own, since a rejected title must not reserve the receipt for a corrected plan with identical words.
   */
  private postFor({ key, purpose, text, threadTitle }: Omit<PostInput, 'at'>): { readonly id: string; readonly maybeCount: Option.Option<number> } {
    // A comment has one acknowledgement and one note, whatever their words.
    const post = purpose === 'reply' ? replyId(key, text) : keyOf({ of: key, id: purpose });
    const maybeCount = threadTitle === undefined ? Option.none() : overlongTitle(threadTitle);
    if (this.sql.post.get(post) !== null || Option.isNone(maybeCount)) return { id: post, maybeCount };
    return { id: keyOf({ of: post, id: `title\n${threadTitle}` }), maybeCount };
  }

  private keepPost(input: PostInput): string {
    const { key, purpose, text, at, threadTitle } = input;
    const { id, maybeCount } = this.postFor(input);
    if (this.sql.post.get(id) !== null) return id;
    this.held.write({ name: heldPost(id), text });
    this.sql.addPost.run(id, key, purpose, at);
    if (purpose === 'reply') this.sql.addKind.run(id, this.replyKindOf({ key, text }));
    if (Option.isSome(maybeCount)) this.titles.recordOverflow({ id, words: maybeCount.value });
    else if (threadTitle !== undefined) this.titles.suggest({ id, name: threadTitle, attempt: 0 });
    return id;
  }

  *post({ id, now }: { readonly id: string; readonly now: number }): Effect.fn.Return<Post, WatchStoreError> {
    return yield* this.attempt('read a post', () => {
      const row = this.sql.post.get(id);
      if (row === null) throw new Error(`there is no post ${id}`);
      // A draft sent back is never posted, and its words are kept only until its thread is told.
      const done = row.posted_post !== null || row.refused !== null || row.verdict === 'sent back';
      return {
        id, event: known(row), purpose: row.purpose as Purpose, text: done ? '' : this.held.read(heldPost(id)),
        ...(row.overlong_title_words === null ? {} : { overlongTitleWords: row.overlong_title_words }),
        mayHaveJustLanded: row.posting_at !== null && row.posting_at > now - THREAD_SHOWS_A_POST_AFTER_SECONDS,
        thereBefore: row.there_before === null ? null : decodePosts(row.there_before),
        posted: row.posted_post === null ? Option.none() : Option.some({ post: row.posted_post, url: row.posted_url ?? '' }),
        refused: row.refused,
        style: row.verdict === null ? null : { verdict: row.verdict as StyleVerdict, reasons: decodePosts(row.reasons ?? '[]') },
      };
    });
  }

  *toPost(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return (yield* this.attempt('read the posts to make', () => this.sql.toPost.all(now - THREAD_SHOWS_A_POST_AFTER_SECONDS))).map((r) => r.id);
  }

  *recordPosting(input: { readonly id: string; readonly thereBefore: ReadonlyArray<string>; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a post about to be made', () => this.sql.posting.run(input.at, JSON.stringify(input.thereBefore), input.id));
  }

  *recordNotPosted(id: string): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a post not made', () => this.sql.notPosted.run(id));
  }

  *recordPosted(input: { readonly id: string; readonly post: string; readonly url: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a post', () => {
      this.sql.posted.run(input.at, input.post, input.url, input.id);
      this.held.remove(heldPost(input.id));
      // A reply that answers a comment kept open for another try closes it: its words go.
      const closed = this.sql.closedBy.get(input.id);
      if (closed !== null) this.held.remove(heldEvent(closed.key));
    });
  }

  *recordStyle({ id, style, at }: { readonly id: string; readonly style: Style; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a style verdict', () => this.db.transaction(() => {
      this.sql.addStyle.run(id, style.verdict, JSON.stringify(style.reasons), at);
      if (style.verdict !== 'not posted') return;
      this.sql.refused.run(style.reasons.join('; '), id);
      this.held.remove(heldPost(id));
    }).immediate());
  }

  *sentBackCount(key: string): Effect.fn.Return<number, WatchStoreError> {
    return (yield* this.attempt('count the drafts sent back', () => this.sql.sentBackCount.get(key)))?.n ?? 0;
  }

  *recordRefused({ id, why }: { readonly id: string; readonly why: string }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a refusal', () => {
      this.sql.refused.run(why, id);
      this.held.remove(heldPost(id));
    });
  }

  postedHere(input: { readonly source: string; readonly post: string }): boolean {
    return this.sql.postedHere.get(input.source, input.post) !== null;
  }

  isQueued(key: string): boolean {
    return this.sql.event.get(key) !== null;
  }

  isKnown(key: string): boolean {
    return this.sql.known.get(key) !== null;
  }

  isAnswered(key: string): boolean {
    return this.sql.answered.get(key) !== null;
  }

  unansweredComments(source: string): ReadonlyArray<Pick<SourceEvent, 'ref'>> {
    return this.sql.unanswered.all(source);
  }

  standsRejected(key: string): boolean {
    return this.sql.newestThere.get(key)?.kind === 'plan rejected';
  }

  private attempt<A>(what: string, f: () => A): Effect.Effect<A, WatchStoreError> {
    return Effect.try({ try: f, catch: (e) => new WatchStoreError({ reason: `could not ${what}: ${e instanceof Error ? e.message : String(e)}` }) });
  }
}
