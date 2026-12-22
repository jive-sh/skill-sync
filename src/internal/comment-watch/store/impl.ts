import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import { SqliteImages } from './images';
import type { IHeld } from '../held';
import { SqliteDispatch } from './dispatch';
import { DispatchMetrics } from '../dispatch/metrics';
import { T3_VARIANT, type Assignment, type IDispatchExperiment } from '../dispatch/experiment';
import { SqliteSettlements } from './settlements';
import { SqliteFeedback } from './feedback';
import { SqliteThreadTitles } from './titles';
import { SqliteProgress, type ProgressOutcome, type ProgressRequest } from './progress';
import { blocked, checkIn, checkInHours, checkInWithoutUpdate, PROGRESS_REPORT_WITHIN_SECONDS } from '../progress';
import { overlongTitle } from '../title';
import { replyDurations, threeLinesOf, type ReplyTimeline } from '../workflow/reply-timing';
import { titleLengthFailure } from '../style';
import { keyOf, replyId, targetKey } from '../key';
import { ACKNOWLEDGEMENT, asAgents, DELAY_NOTICE, isPlan, SETTLED_REPLY, withoutTag } from '../protocol';
import { reminderMessage } from '../message';
import { updatesPlan } from '../source/discord-channel/approval';
import { ACTIVE_POST } from './posts';
import { harnessReportReminder } from '../approval-reminders';
import { CURRENT_REDRAFT } from './redrafts';
import { DELAYED, DUE_REMINDERS, LEGACY_COMMENT, OBSOLETE_REMINDER, REMINDER_DETAIL, REMINDER_SCHEMA, WAITING, type Reminder } from './reminders';
import { AT_WORK, confirmsAssignment, isWorkerSource, progressRequestMessage, recoveryMessage, runOrdinal, type Worker, type WorkerReport } from '../worker';
import { isOrderKind, Refused, SourceEvent, Target, type EventKind, type ICommentSource } from '../source/interface';
import type { Delivery } from '../t3';
import type { ThreadRequest } from './interface';
import { afterFailure, afterRead, asSet, KeptPlace } from '../watching';
import { ReplyKindTaken, THREAD_SHOWS_A_POST_AFTER_SECONDS, WatchStoreError, type CommentRead, type Found, type ICommentStore, type KnownEvent, type PartReceipt, type Post, type Purpose, type ReminderSources, type ReplyTiming, type SentBack, type Style, type StyleVerdict, type UpdateKind } from './interface';

/** What a reply to a comment is, each with how a refusal names one. An addendum adds to the comment's pending plan. */
const REPLY_KINDS = { answer: 'an answer', plan: 'a plan', addendum: 'an addendum' } as const;
type ReplyKind = keyof typeof REPLY_KINDS;

/** The reply kinds table as `CREATE TABLE` takes it, under `name`, allowing every kind. */
const replyKindsTable = (name: string) =>
  `${name} (id TEXT PRIMARY KEY REFERENCES comment_posts (id), kind TEXT NOT NULL CHECK (kind IN (${Object.keys(REPLY_KINDS).map((kind) => `'${kind}'`).join(', ')})))`;

/** What a post is (`Purpose`), and 'edit': a "Done in" from before 0.15.0, which edited the acknowledgement. */
const PURPOSES = ['reply', 'acknowledgement', 'progress', 'delay', 'settled', 'edit'] as const satisfies ReadonlyArray<Purpose | 'edit'>;
/** Why something found is or is not queued (`Found`). */
const FOUND = ['queued', 'before', 'agent', 'settled'] as const satisfies ReadonlyArray<Found>;
const UPDATE_KINDS = ['check-in', 'no update', 'blocked'] as const satisfies ReadonlyArray<UpdateKind>;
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

const QUEUED_DECISION = "found = 'queued' AND kind IN ('plan approved', 'plan rejected') AND json_valid(ref)";
// A typed Discord verdict names the person's reply in post. The reference always names the original plan,
// including on rows written before hub notifications and on verdicts about a linked update.
const DISCORD_DECISION = `source = 'discord' AND ${QUEUED_DECISION}`;
const SLACK_DECISION = `source = 'slack' AND ${QUEUED_DECISION}`;
// Multi-path json_extract compares optional watch fields as part of a JSON array, including missing values.
const slackWatch = (ref: 'ref' | '?1') => `json_extract(${ref}, '$.team', '$.bot', '$.channel', '$.project', '$.watchId', '$.generation', '$.root')`;
const slackPlan = (ref: 'ref' | '?1') => `COALESCE(json_extract(${ref}, '$.plan'), json_extract(${ref}, '$.message'))`;
// Untimed providers also keep receipts until all image references have been read back.
const REPLY_PARTS = `CREATE TABLE IF NOT EXISTS comment_reply_parts (
  id TEXT NOT NULL REFERENCES comment_posts (id), part INTEGER NOT NULL, post TEXT NOT NULL, url TEXT NOT NULL,
  PRIMARY KEY (id, part), UNIQUE (id, post)
)`;
/** The comments table as `CREATE TABLE` takes it, under `name`, allowing every finding. */
const commentsTable = (name: string) => `${name} (
    key TEXT PRIMARY KEY, source TEXT NOT NULL, found TEXT NOT NULL CHECK (found IN (${FOUND.map((found) => `'${found}'`).join(', ')})),
    kind TEXT NOT NULL, post TEXT NOT NULL, target_key TEXT NOT NULL, target TEXT NOT NULL, ref TEXT NOT NULL, url TEXT NOT NULL,
    opening TEXT, acknowledgement_line TEXT, found_at REAL NOT NULL, delivery TEXT
  )`;
const COMMENT_COLUMNS = 'key, source, found, kind, post, target_key, target, ref, url, opening, acknowledgement_line, found_at, delivery';
const COMMENT_INDEXES = [
  `CREATE INDEX IF NOT EXISTS discord_plan_decisions ON comments (json_extract(ref, '$.channel'), json_extract(ref, '$.message')) WHERE ${DISCORD_DECISION}`,
  `CREATE INDEX IF NOT EXISTS slack_plan_decisions ON comments (${slackWatch('ref')}, ${slackPlan('ref')}) WHERE ${SLACK_DECISION}`,
  `CREATE INDEX IF NOT EXISTS comments_undelivered ON comments (target_key) WHERE found = 'queued' AND delivery IS NULL`,
];
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS comment_sources (
    source TEXT PRIMARY KEY, cursor TEXT, read_at REAL, failing_since REAL, failure TEXT, watched TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS ${commentsTable('comments')}`,
  ...COMMENT_INDEXES,
  `CREATE TABLE IF NOT EXISTS comment_deliveries (
    id TEXT PRIMARY KEY, target_key TEXT NOT NULL, target TEXT NOT NULL, prepared_at REAL NOT NULL, told_at REAL
  )`,
  'CREATE INDEX IF NOT EXISTS comment_deliveries_untold ON comment_deliveries (target_key) WHERE told_at IS NULL',
  `CREATE TABLE IF NOT EXISTS comment_withdrawals (
    delivery TEXT NOT NULL REFERENCES comment_deliveries (id), key TEXT NOT NULL REFERENCES comments (key),
    whole INTEGER NOT NULL, withdrawn_at REAL NOT NULL, PRIMARY KEY (delivery, key)
  )`,
  `CREATE TABLE IF NOT EXISTS ${postsTable('comment_posts')}`,
  POSTED_INDEX,
  // What Check style decided of each reply, beside it: `reasons` a JSON array; `delivery`, for one sent back, the delivery that told its drafting thread.
  `CREATE TABLE IF NOT EXISTS comment_post_styles (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), verdict TEXT NOT NULL CHECK (verdict IN ('passes', 'sent back', 'not posted')),
    reasons TEXT NOT NULL, checked_at REAL NOT NULL, delivery TEXT
  )`,
  // A message gets one reply of each kind. A reply kept before 0.31.3 has no kind and limits none.
  `CREATE TABLE IF NOT EXISTS ${replyKindsTable('comment_reply_kinds')}`,
  // The link to the plan pending when a comment was found. An addendum can still name it after the request file is gone.
  `CREATE TABLE IF NOT EXISTS comment_pending_plans (
    key TEXT PRIMARY KEY REFERENCES comments (key), plan_url TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_receipt_attempts (source TEXT, thread TEXT, retry_at REAL NOT NULL, PRIMARY KEY(source, thread))`,
  `CREATE TABLE IF NOT EXISTS comment_notices (id TEXT PRIMARY KEY, processed REAL NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS comment_discovery (key TEXT PRIMARY KEY, platform TEXT NOT NULL, fallback INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS comment_early_reads (key TEXT PRIMARY KEY, message_at REAL NOT NULL, eyes_at REAL NOT NULL)`,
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
    posting REAL NOT NULL, total REAL NOT NULL, assignment TEXT
  )`,
  REPLY_PARTS,
  // Keep the 0.29 table and its unique task/run bindings across sources and upgrades.
  `CREATE TABLE IF NOT EXISTS discord_attempts (
    key TEXT NOT NULL REFERENCES comments (key), attempt INTEGER NOT NULL, owner TEXT NOT NULL,
    task TEXT NOT NULL UNIQUE, node TEXT NOT NULL, provider TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL, claimed_at REAL, reported_at REAL NOT NULL, commit_url TEXT, evidence TEXT, verified_post TEXT REFERENCES comment_posts (id),
    PRIMARY KEY (key, attempt)
  )`,
  COMPLETIONS_VIEW,
  // What each update on an approved plan's work is (`UpdateKind`), beside its post, and what it covers: the check-in request
  // of its hour, or the worker run a Blocked post ended. Each has its own drafts.
  `CREATE TABLE IF NOT EXISTS comment_updates (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), kind TEXT NOT NULL CHECK (kind IN (${UPDATE_KINDS.map((kind) => `'${kind}'`).join(', ')})),
    covers TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS comment_updates_covering ON comment_updates (covers)',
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
 * SQLite cannot change a table's CHECK, so the posts table is made again allowing every purpose, including a delay notice,
 * with its rows in their order, in one transaction, as SQLite's ALTER TABLE page describes.
 * Its index and the view that reads it are made again with it, and its trigger by `SqliteDispatch`, which runs next. Where
 * foreign keys are enforced, they are off while it is made, since the tables that refer to it keep their rows, and checked
 * before it commits.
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

/**
 * Before 0.31.36 nothing found was a comment in a settled discussion. SQLite cannot change a table's CHECK, so the comments
 * table is made again allowing every finding, with its rows in their order, its indexes and the view that reads it, in one
 * transaction, as `allowEveryPurpose` does for the posts table.
 */
const allowEveryFinding = (db: Database) => {
  const allowsEvery = () => {
    const table = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comments'").get();
    return table === null || FOUND.every((found) => table.sql.includes(`'${found}'`));
  };
  if (allowsEvery()) return;
  // SQLite changes this setting only outside a transaction.
  const enforced = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys === 1;
  if (enforced) db.run('PRAGMA foreign_keys = OFF');
  try {
    db.transaction(() => {
      if (allowsEvery()) return;
      db.run('DROP VIEW IF EXISTS comment_completions');
      db.run(`CREATE TABLE ${commentsTable('new_comments')}`);
      db.run(`INSERT INTO new_comments (${COMMENT_COLUMNS}) SELECT ${COMMENT_COLUMNS} FROM comments ORDER BY rowid`);
      db.run('DROP TABLE comments');
      db.run('ALTER TABLE new_comments RENAME TO comments');
      for (const index of COMMENT_INDEXES) db.run(index);
      db.run(COMPLETIONS_VIEW);
      if (enforced && db.query('PRAGMA foreign_key_check').all().length > 0) throw new Error('a row refers to a comment the comments table no longer holds');
    }).immediate();
  } finally {
    if (enforced) db.run('PRAGMA foreign_keys = ON');
  }
};

/** Why different words are not posted where the comment already has a reply of their kind (`null`: any reply), naming that reply. */
const alreadyHas = (input: { readonly kind: ReplyKind | null; readonly url: string | null }): string =>
  `this comment already has ${input.kind === null ? 'a reply' : REPLY_KINDS[input.kind]} ${input.url === null ? 'waiting to be posted' : `at ${input.url}`}`;

interface EventRow { readonly key: string; readonly source: string; readonly kind: string; readonly post: string; readonly target: string; readonly ref: string; readonly url: string; readonly opening: string | null; readonly acknowledgement_line: string | null }
interface PostRow extends EventRow { readonly purpose: string; readonly posting_at: number | null; readonly there_before: string | null; readonly posted_post: string | null; readonly posted_url: string | null; readonly refused: string | null; readonly verdict: string | null; readonly reasons: string | null; readonly overlong_title_words: number | null; readonly fixed: string | null; readonly timed: number }
interface SentBackRow extends EventRow { readonly post_id: string; readonly reasons: string; readonly update_kind: UpdateKind | null }
interface DeliveryRow { readonly id: string; readonly target: string }
interface TimingRow {
  readonly key: string; readonly message_at: number | null; readonly eyes_at: number | null;
  readonly dispatched_at: number; readonly added_at: number; readonly found_at: number; readonly sending_at: number;
}
interface TimelineRow {
  readonly assignment: Assignment; readonly key: string; readonly kind: string; readonly purpose: string; readonly delivery: string | null;
  readonly found_at: number; readonly message_at: number | null; readonly eyes_at: number | null; readonly added_at: number; readonly sending_at: number;
}
interface DurationsRow { readonly assignment: Assignment | null; readonly read: number | null; readonly waiting: number; readonly agentic: number; readonly posting: number; readonly total: number }

const decodeKept = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(KeptPlace)));
const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(Target));
const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SourceEvent));
const decodePosts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** An approval whose acknowledgement was refused is never delivered: the agent could not say it is working on it. */
const DELIVERABLE = `NOT EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose = 'acknowledgement' AND p.refused IS NOT NULL)`;

/** The comments a reply was posted to: an agent's, or a "Done in" from before 0.15.0. An acknowledgement or an update answers none. */
const ANSWERED = `SELECT key FROM comment_posts WHERE purpose IN ('reply', 'edit') AND posted_post IS NOT NULL`;
/** The kind of post `p` where it is an update on an approved plan's work (`UpdateKind`); none for any other post. */
const UPDATE_KIND = '(SELECT u.kind FROM comment_updates u WHERE u.id = p.id)';
/**
 * What post `p` is where its words are the watch's own: the start message, or a check-in for a parent that gave no update.
 * Check style never judges them and no timing footer follows them. None where its words are an agent's.
 */
const FIXED = `CASE WHEN p.purpose = 'acknowledgement' THEN 'fixed start message'
  WHEN p.purpose = 'delay' THEN 'missing reply notice'
  WHEN p.purpose = 'settled' THEN 'fixed reply in a settled discussion'
  WHEN ${UPDATE_KIND} = 'no update' THEN 'fixed check-in for a parent that gave no update' END`;
/** Whether post `p` is an agent's words, which carry the timing footer as any reply does: a reply, or an update its parent reported. */
const TIMED = `(p.purpose = 'reply' OR (p.purpose = 'progress' AND (${FIXED}) IS NULL))`;

/** Failed drafts, including the originals in a prepared delivery. A retry must see the same inputs under its delivery ID. */
const SENT_BACK = `comment_post_styles s JOIN comment_posts p ON p.id = s.id JOIN comments c ON c.key = p.key WHERE s.verdict = 'sent back'`;
const PENDING_REDRAFT = `${SENT_BACK} AND s.delivery IS NULL AND ${CURRENT_REDRAFT}`;
/** Whether event `c` was withdrawn (`w`) from its delivery `d` before that was ever sent: no agent has seen it. */
const NEVER_SENT = `((d.told_at IS NULL OR d.told_at > w.withdrawn_at)
  AND NOT EXISTS (SELECT 1 FROM comment_dispatches x WHERE x.delivery = d.id AND x.dispatched_at <= w.withdrawn_at))`;
/**
 * Whether delivery `d` is still to be told: not told, not withdrawn whole, and not a request for a check-in that was
 * closed before it was told, which no report could answer any more.
 */
const UNTOLD = `told_at IS NULL AND NOT EXISTS (SELECT 1 FROM comment_ambiguous_handoffs h WHERE h.delivery = d.id)
  AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.delivery = d.id AND w.whole = 1)
  AND NOT EXISTS (SELECT 1 FROM comment_progress_requests r WHERE r.delivery = d.id AND r.closed_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM comment_reminders r WHERE r.delivery = d.id AND r.cancelled_at IS NOT NULL)`;
/** What an update is kept as: the same words for what it covers, the hour's request or the ended run, are the same post. */
const updateId = (input: { readonly covers: string; readonly text: string }) => keyOf({ of: input.covers, id: `update\n${input.text}` });

/**
 * What an update's words, as posted, answer, as the post `id`: a check-in the hour's request (`request`), and a Blocked post
 * the worker run that ended; the same words given already, their post; or nothing, and why.
 */
type UpdateAnswer =
  | { readonly kind: 'answers'; readonly update: UpdateKind; readonly covers: string; readonly request: ProgressRequest | null; readonly id: string; readonly text: string }
  | { readonly kind: 'answered'; readonly id: string }
  | { readonly kind: 'refused'; readonly why: string };
const recoveryId = (key: string, run: string) => keyOf({ of: key, id: run });

const heldEvent = (key: string) => `event-${key}.json`;
const heldMessage = (id: string) => `delivery-${id}.md`;
const heldPost = (id: string) => `post-${id}.md`;

/** A post kept for a comment: one an agent hands over (`addPost`), or the watch's fixed reply in a settled discussion. */
type KeptPost = Omit<Parameters<ICommentStore['addPost']>[0], 'purpose'> & { readonly purpose: Parameters<ICommentStore['addPost']>[0]['purpose'] | 'settled' };

const known = (r: EventRow): KnownEvent => ({ key: r.key, source: r.source, kind: r.kind as EventKind, post: r.post, target: decodeTarget(r.target), ref: r.ref, url: r.url, opening: r.opening, acknowledgementLine: r.acknowledgement_line });

/** Whether a harness turn drafts the answer, so a turn that ended without one leaves nothing running. A T3 worker owns every other. */
const draftedByHarness = ({ event, assignment }: Pick<ThreadRequest, 'event' | 'assignment'>): boolean =>
  assignment.startsWith('slack:') || (assignment !== T3_VARIANT && isOrderKind(event.kind));

type ReminderRow = EventRow & { readonly legacy: number };
const acceptsReminder = (sources: ReminderSources, row: ReminderRow) => {
  const source = sources.find((s) => s.id === row.source);
  return source !== undefined && source.acceptsReminder?.({ ...known(row), legacyComment: row.legacy === 1 }) !== false;
};

/** The watch's tables in one SQLite database, and the words of what waits in files. Every statement is prepared as it opens, so a wrong one fails there. */
export class SqliteCommentStore implements ICommentStore {
  readonly images: SqliteImages;
  readonly metrics: DispatchMetrics;
  readonly dispatch: SqliteDispatch;
  readonly titles: SqliteThreadTitles;
  readonly settlements: SqliteSettlements;
  readonly feedback: SqliteFeedback;
  readonly progress: SqliteProgress;
  private readonly sql;

  constructor(private readonly db: Database, private readonly held: IHeld, experiment: IDispatchExperiment) {
    db.run('PRAGMA busy_timeout = 5000');
    for (const statement of SCHEMA) db.run(statement);
    // A null assignment identifies a four-line footer already frozen by 0.31.10–0.31.21. Never backfill those rows.
    db.transaction(() => {
      if (db.query("SELECT 1 FROM pragma_table_info('comment_reply_durations') WHERE name = 'assignment'").get() === null) {
        db.run('ALTER TABLE comment_reply_durations ADD COLUMN assignment TEXT');
      }
    }).immediate();
    allowEveryReplyKind(db);
    allowEveryPurpose(db);
    allowEveryFinding(db);
    db.run("CREATE INDEX IF NOT EXISTS comment_styles_pending ON comment_post_styles (id) WHERE verdict = 'sent back' AND delivery IS NULL");
    db.run('CREATE INDEX IF NOT EXISTS comment_posts_by_key ON comment_posts (key, purpose)');
    db.transaction(() => {
      if (db.query<{ table: string }, []>('PRAGMA foreign_key_list(comment_reply_parts)').get()?.table !== 'comment_reply_times') return;
      db.run('ALTER TABLE comment_reply_parts RENAME TO timed_reply_parts');
      db.run(REPLY_PARTS);
      db.run('INSERT INTO comment_reply_parts SELECT id, part, post, url FROM timed_reply_parts');
      db.run('DROP TABLE timed_reply_parts');
    }).immediate();
    db.run('CREATE INDEX IF NOT EXISTS comment_part_posts ON comment_reply_parts(post)');
    this.images = new SqliteImages(db, held.folder);
    this.images.cleanup();
    this.metrics = new DispatchMetrics();
    for (const statement of REMINDER_SCHEMA) db.run(statement);
    this.dispatch = new SqliteDispatch(db, experiment, id => held.remove(heldMessage(id)));
    this.settlements = new SqliteSettlements(db);
    this.titles = new SqliteThreadTitles(db);
    this.feedback = new SqliteFeedback(db, held);
    this.progress = new SqliteProgress(db);
    const of = 'c.key, c.source, c.kind, c.post, c.target, c.ref, c.url, c.opening, c.acknowledgement_line';
    const reminderEvent = `SELECT ${of}, (${LEGACY_COMMENT}) AS legacy FROM comments c`;
    this.sql = {
      threadRequests: db.query<EventRow & { delivery: string; handed_over: ThreadRequest['handedOver']; replied: number; start_kept: number; stopped: number }, [string, string]>(`
        SELECT ${of}, c.delivery,
          CASE WHEN w.key IS NULL THEN 'told' WHEN ${NEVER_SENT} THEN 'never sent' ELSE 'withdrawn' END AS handed_over,
          EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose IN ('reply','edit','settled')) AS replied,
          EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose = 'acknowledgement') AS start_kept,
          EXISTS (SELECT 1 FROM comment_progress_requests q WHERE q.key = c.key AND q.outcome = 'not watched'
            AND q.attempt = (SELECT MAX(a.attempt) FROM discord_attempts a WHERE a.key = c.key)) AS stopped
        FROM comment_event_conversations e JOIN comments c ON e.key = c.key
        JOIN comment_deliveries d ON d.id = c.delivery
        LEFT JOIN comment_withdrawals w ON w.key = c.key AND w.delivery = d.id
        WHERE e.source = ? AND e.conversation = ? AND c.found = 'queued' AND c.kind NOT IN ('plan rejected','reaction')
          AND ((w.key IS NULL AND d.told_at IS NOT NULL) OR (w.key IS NOT NULL AND ${NEVER_SENT})
            OR (c.kind = 'plan approved' AND w.whole = 1 AND w.withdrawn_at > d.told_at
              AND NOT EXISTS (SELECT 1 FROM comment_routes r WHERE r.key = c.key)))
          AND NOT EXISTS (SELECT 1 FROM comment_withdrawals other WHERE other.key = c.key AND other.delivery <> d.id)`),
      repaired: db.query<{ key: string }, [string]>('SELECT key FROM comment_thread_repairs WHERE key = ?'),
      forgetRepair: db.query<null, [string]>('DELETE FROM comment_thread_repairs WHERE key = ?'),
      waiting: db.query<{ key: string }, [string]>(`SELECT key FROM (${WAITING}) WHERE key = ?`),
      workedOn: db.query<{ key: string }, [string]>(`SELECT key FROM discord_attempts WHERE key = ?1
        UNION ALL SELECT key FROM comment_reminders WHERE key = ?1 AND cancelled_at IS NULL LIMIT 1`),
      forgetWithdrawal: db.query<null, [string, string]>('DELETE FROM comment_withdrawals WHERE delivery = ? AND key = ?'),
      toDeliverAgain: db.query<null, [string]>('UPDATE comments SET delivery = NULL WHERE key = ?'),
      // Nothing is in it any more and it was never sent: the same comments again make the same delivery.
      emptyDelivery: db.query<{ id: string }, [string]>(`SELECT id FROM comment_deliveries d WHERE id = ? AND told_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.delivery = d.id) AND NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.delivery = d.id)
        AND NOT EXISTS (SELECT 1 FROM comment_post_styles s WHERE s.delivery = d.id) AND NOT EXISTS (SELECT 1 FROM comment_dispatches x WHERE x.delivery = d.id)`),
      forgetRun: db.query<null, [string, string]>('DELETE FROM comment_runs WHERE delivery = ? AND key = ?'),
      forgetDelivery: db.query<null, [string]>('DELETE FROM comment_deliveries WHERE id = ?'),
      requestReport: db.query('INSERT INTO comment_thread_repairs(key, original, observed_at) VALUES (?, ?, ?)'),
      routeReport: db.query('UPDATE comments SET target_key = ? WHERE key = ?'),
      processed: db.query<{ id: string }, [string]>('SELECT id FROM comment_notices WHERE id = ?'),
      notice: db.query('INSERT OR IGNORE INTO comment_notices VALUES (?, ?)'),
      discover: db.query('INSERT OR IGNORE INTO comment_discovery VALUES (?, ?, ?)'),
      early: db.query('INSERT OR IGNORE INTO comment_early_reads VALUES (?, ?, ?)'),
      earlyRead: db.query<{ message_at: number; eyes_at: number }, [string]>('SELECT * FROM comment_early_reads WHERE key = ?'),
      removeEarly: db.query('DELETE FROM comment_early_reads WHERE key = ?'),
      origin: db.query<{ platform: string; fallback: number; assignment: string }, [string]>(`
        SELECT d.platform, d.fallback, COALESCE(a.assignment, '${T3_VARIANT}') AS assignment FROM comment_discovery d
        LEFT JOIN comment_routes cr ON cr.key = d.key LEFT JOIN comment_conversations a USING(conversation) WHERE d.key = ?`),
      distribution: db.query<{ median: number; slowest: number }, [string]>(`
        WITH readings AS (SELECT eyes_at - message_at AS seconds, row_number() OVER (ORDER BY eyes_at - message_at) AS n,
          count(*) OVER () AS total FROM comment_reads JOIN comment_discovery USING(key) WHERE platform = ?)
        SELECT avg(CASE WHEN n IN ((total + 1) / 2, (total + 2) / 2) THEN seconds END) AS median, max(seconds) AS slowest FROM readings`),
      read: db.query<null, [string, number, number]>('INSERT INTO comment_reads (key, message_at, eyes_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING'),
      remindersDue: db.query<ReminderRow, [number]>(`${reminderEvent} JOIN (${DUE_REMINDERS}) due ON due.key = c.key ORDER BY due.since, c.key`),
      reminderEvent: db.query<ReminderRow, [string]>(`${reminderEvent} WHERE c.key = ? AND c.found = 'queued'`),
      queuedReminder: db.query<ReminderRow, [string]>(`${reminderEvent} JOIN comment_reminders m ON m.key = c.key WHERE m.delivery = ? AND m.cancelled_at IS NULL`),
      reminder: db.query<Reminder, [number, string]>(REMINDER_DETAIL),
      delayed: db.query<{ key: string }, [string]>(DELAYED),
      closeNotice: db.query<{ id: string }, [string]>(`UPDATE comment_posts SET refused = 'already answered'
        WHERE key = ? AND purpose = 'delay' AND posted_at IS NULL AND refused IS NULL RETURNING id`),
      keepReminder: db.query<null, [string, string, number, number]>('INSERT INTO comment_reminders(delivery,key,sequence,since) VALUES(?,?,?,?)'),
      exclusiveRun: db.query<{ key: string }, [string, string]>(`SELECT r.key FROM comment_runs r JOIN comment_dispatches d ON d.delivery = r.delivery
        JOIN comment_deliveries q ON q.id = r.delivery WHERE r.delivery = ? AND q.target_key <> ?`),
      obsolete: db.query<{ key: string }, [string, number]>(OBSOLETE_REMINDER),
      unwatched: db.query<{ key: string }, [string, number]>('UPDATE comment_reminders SET cancelled_at = ?2 WHERE delivery = ?1 AND cancelled_at IS NULL RETURNING key'),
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
          SELECT delivery FROM comment_reminders WHERE key = c.key AND cancelled_at IS NULL UNION ALL
          SELECT s.delivery FROM comment_posts draft JOIN comment_post_styles s ON s.id = draft.id
          WHERE draft.key = c.key AND s.verdict = 'sent back'
        )
        WHERE p.id = ? AND ${TIMED} AND p.there_before IS NULL AND d.dispatched_at <= p.added_at
        ORDER BY d.rowid DESC LIMIT 1 ON CONFLICT (id) DO NOTHING`),
      threeLines: db.query<TimingRow, [string]>(`
        SELECT c.key, r.message_at, r.eyes_at, d.dispatched_at, p.added_at, c.found_at, t.sending_at
        FROM comment_reply_times t JOIN comment_posts p ON p.id = t.id JOIN comments c ON c.key = p.key
        JOIN comment_dispatches d ON d.delivery = t.delivery LEFT JOIN comment_reads r ON r.key = t.read_key
        WHERE t.id = ?`),
      timeline: db.query<TimelineRow, [string]>(`
        SELECT c.key, c.kind, p.purpose, c.delivery, c.found_at, COALESCE(a.assignment, '${T3_VARIANT}') AS assignment, r.message_at, r.eyes_at, p.added_at, t.sending_at
        FROM comment_reply_times t JOIN comment_posts p ON p.id = t.id JOIN comments c ON c.key = p.key LEFT JOIN comment_reads r ON r.key = t.read_key
        LEFT JOIN comment_routes cr ON cr.key = c.key LEFT JOIN comment_conversations a USING(conversation)
        WHERE t.id = ?`),
      dispatchOf: db.query<{ dispatched_at: number }, [string]>('SELECT dispatched_at FROM comment_dispatches WHERE delivery = ?'),
      // Each request for the comment: its delivery, and each delivery of a draft of a reply to it sent back to be redrafted.
      requests: db.query<{ at: number }, [string, number]>(`SELECT d.dispatched_at AS at FROM comment_dispatches d WHERE d.delivery IN (
          SELECT c.delivery FROM comments c WHERE c.key = ?1
          UNION SELECT delivery FROM comment_reminders WHERE key = ?1 AND cancelled_at IS NULL
          UNION SELECT s.delivery FROM comment_posts draft JOIN comment_post_styles s ON s.id = draft.id WHERE draft.key = ?1 AND s.verdict = 'sent back'
        ) AND d.dispatched_at <= ?2 ORDER BY d.dispatched_at`),
      // Each draft an agent handed over for the event: its replies, and the check-ins on its plan's work.
      drafts: db.query<{ at: number }, [string, number]>(
        `SELECT p.added_at AS at FROM comment_posts p WHERE p.key = ? AND ${TIMED} AND p.added_at <= ? ORDER BY p.added_at, p.rowid`),
      keepDurations: db.query<null, [string, number | null, number, number, number, number, Assignment]>(
        'INSERT INTO comment_reply_durations (id, read, waiting, agentic, posting, total, assignment) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING'),
      durations: db.query<DurationsRow, [string]>('SELECT read, waiting, agentic, posting, total, assignment FROM comment_reply_durations WHERE id = ?'),
      cursor: db.query<{ cursor: string | null }, [string]>('SELECT cursor FROM comment_sources WHERE source = ?'),
      known: db.query<{ key: string }, [string]>('SELECT key FROM comments WHERE key = ?'),
      discordDecision: db.query<{ key: string }, [string]>(
        `SELECT key FROM comments WHERE ${DISCORD_DECISION}
          AND json_extract(ref, '$.channel') = json_extract(?1, '$.channel')
          AND json_extract(ref, '$.message') = json_extract(?1, '$.message') LIMIT 1`),
      slackDecision: db.query<{ key: string }, [string]>(
        `SELECT key FROM comments WHERE ${SLACK_DECISION}
          AND ${slackWatch('ref')} = ${slackWatch('?1')}
          AND ${slackPlan('ref')} = ${slackPlan('?1')} LIMIT 1`),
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
      onSettledThread: db.query<{ key: string }, [string]>("SELECT key FROM comments WHERE key = ? AND found = 'settled'"),
      toDeliver: db.query<{ target_key: string }, []>(
        `SELECT target_key, MIN(at) AS first FROM (
           SELECT target_key, found_at AS at FROM comments c WHERE found = 'queued' AND delivery IS NULL AND ${DELIVERABLE}
           UNION ALL SELECT target_key, prepared_at AS at FROM comment_deliveries d WHERE ${UNTOLD}
           UNION ALL SELECT c.target_key, s.checked_at AS at FROM ${PENDING_REDRAFT}
         ) GROUP BY target_key ORDER BY first`),
      sentBack: db.query<SentBackRow, [string, string | null]>(`SELECT ${of}, p.id AS post_id, s.reasons, ${UPDATE_KIND} AS update_kind
        FROM ${SENT_BACK} AND c.target_key = ? AND s.delivery IS ? AND (s.delivery IS NOT NULL OR ${CURRENT_REDRAFT}) ORDER BY s.checked_at, s.rowid`),
      sentBackInDelivery: db.query<{ id: string }, [string, string]>(`UPDATE comment_post_styles SET delivery = ?1 WHERE id = ?2
        AND EXISTS (SELECT 1 FROM ${PENDING_REDRAFT} AND p.id = ?2) RETURNING id`),
      obsoleteDrafts: db.query<{ id: string }, [string | null]>(`SELECT p.id FROM ${SENT_BACK}
        AND s.delivery IS NULL AND (?1 IS NULL OR p.key = ?1) AND NOT ${CURRENT_REDRAFT}`),
      sentBackTold: db.query<{ id: string }, [string]>('SELECT id FROM comment_post_styles WHERE delivery = ?'),
      addStyle: db.query<null, [string, string, string, number]>('INSERT INTO comment_post_styles (id, verdict, reasons, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING'),
      // The drafts sent back of what post `d` is a draft of: its event's posts of its purpose that cover what it covers, which
      // for a reply is nothing, so every reply.
      sentBackCount: db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM comment_post_styles s JOIN comment_posts p ON p.id = s.id
        JOIN comment_posts d ON d.id = ?1 WHERE s.verdict = 'sent back' AND p.key = d.key AND p.purpose = d.purpose
          AND (SELECT u.covers FROM comment_updates u WHERE u.id = p.id) IS (SELECT u.covers FROM comment_updates u WHERE u.id = d.id)`),
      undelivered: db.query<{ key: string; source: string }, [string, string | null]>(`SELECT key, source FROM comments c WHERE target_key = ? AND found = 'queued' AND delivery IS ? AND ${DELIVERABLE} ORDER BY found_at, rowid`),
      toSettled: db.query<null, [string, string | null]>(`UPDATE comments SET found = 'settled' WHERE key = ? AND found = 'queued' AND delivery IS ?`),
      inDelivery: db.query<{ key: string }, [string, string]>(`UPDATE comments SET delivery = ? WHERE key = ? AND found = 'queued' AND delivery IS NULL RETURNING key`),
      prepare: db.query<null, [string, string, string, number]>('INSERT INTO comment_deliveries (id, target_key, target, prepared_at) VALUES (?, ?, ?, ?)'),
      untoldOne: db.query<{ id: string }, [string]>('SELECT id FROM comment_deliveries WHERE id = ? AND told_at IS NULL'),
      untold: db.query<DeliveryRow, [string]>(`SELECT id, target FROM comment_deliveries d WHERE target_key = ? AND ${UNTOLD} ORDER BY prepared_at LIMIT 1`),
      deliveryEvents: db.query<EventRow, [string, string, string]>(`SELECT ${of} FROM comments c WHERE c.delivery = ?
        UNION SELECT ${of} FROM comments c JOIN comment_reminders m ON m.key = c.key WHERE m.delivery = ?
        UNION SELECT ${of} FROM ${SENT_BACK} AND s.delivery = ?`),
      recoveries: db.query<EventRow & { run: string }, [string]>(`SELECT ${of}, a.run FROM discord_attempts a
        JOIN comments c ON a.key = c.key JOIN comment_deliveries d ON d.target_key = c.target_key
        WHERE d.id = ? AND a.state = 'failed' AND c.source = 'slack'`),
      withdrawn: db.query<{ key: string }, [string]>('SELECT key FROM comment_withdrawals WHERE delivery = ?'),
      withdraw: db.query<null, [string, string, number, number]>(`INSERT INTO comment_withdrawals (delivery, key, whole, withdrawn_at)
        VALUES (?, ?, ?, ?) ON CONFLICT (delivery, key) DO UPDATE SET whole = excluded.whole`),
      told: db.query<null, [number, string]>('UPDATE comment_deliveries SET told_at = ? WHERE id = ? AND told_at IS NULL'),
      releaseRequests: db.query<{ key: string }, [string]>(`SELECT c.key FROM comments c WHERE c.delivery = ?
        AND (c.kind = 'plan rejected' OR c.key IN (${ANSWERED}) OR EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.key = c.key))`),
      worker: db.query<Worker & { readonly claimed_at: number | null; readonly verified_post: string | null }, [string]>('SELECT * FROM discord_attempts WHERE key = ? ORDER BY attempt DESC LIMIT 1'),
      // When an attempt's worker turn started: its Claim, or the report of the later turn that reopened it.
      turnStart: db.query<{ claimed_at: number | null }, [string, number]>('SELECT claimed_at FROM discord_attempts WHERE key = ? AND attempt = ?'),
      reopen: db.query<null, [number, string, number]>('UPDATE discord_attempts SET claimed_at = ? WHERE key = ? AND attempt = ?'),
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
        s.verdict, s.reasons, t.words AS overlong_title_words, ${FIXED} AS fixed, ${TIMED} AS timed FROM comment_posts p JOIN comments c ON c.key = p.key
        LEFT JOIN comment_post_styles s ON s.id = p.id LEFT JOIN comment_title_overflows t ON t.post_id = p.id WHERE p.id = ?`),
      posting: db.query<null, [number, string, string]>('UPDATE comment_posts SET posting_at = ?, there_before = COALESCE(there_before, ?) WHERE id = ?'),
      notPosted: db.query<null, [string]>('UPDATE comment_posts SET posting_at = NULL, there_before = NULL WHERE id = ?'),
      toPost: db.query<{ id: string }, [number]>(
        `SELECT id FROM comment_posts p WHERE posted_at IS NULL AND refused IS NULL AND (posting_at IS NULL OR posting_at <= ?)
         AND (purpose <> 'acknowledgement' OR EXISTS (
           SELECT 1 FROM discord_attempts a WHERE a.key = p.key AND a.claimed_at IS NOT NULL AND a.state IN ('running', 'completed')
         ) OR (EXISTS (SELECT 1 FROM comments c JOIN comment_deliveries d ON d.id = c.delivery WHERE c.key = p.key AND d.told_at IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM comment_posts r WHERE r.key = p.key AND r.purpose = 'reply')))
         AND ((purpose <> 'progress' AND NOT EXISTS (SELECT 1 FROM discord_attempts a WHERE a.verified_post = p.id))
           OR EXISTS (SELECT 1 FROM discord_attempts a WHERE a.key = p.key AND a.state = 'completed' AND a.claimed_at IS NULL
             AND (a.verified_post = p.id OR EXISTS (SELECT 1 FROM comment_updates u WHERE u.id = p.id AND u.kind = 'blocked' AND u.covers = a.run)))
           OR EXISTS (SELECT 1 FROM comment_posts start WHERE start.key = p.key AND start.purpose = 'acknowledgement' AND start.posted_post IS NOT NULL))
         AND NOT EXISTS (SELECT 1 FROM comment_post_styles s WHERE s.id = p.id AND s.verdict <> 'passes') ORDER BY added_at, rowid`),
      posted: db.query<null, [number, string, string, string]>('UPDATE comment_posts SET posted_at = ?, posted_post = ?, posted_url = ? WHERE id = ? AND posted_at IS NULL'),
      postedUrl: db.query<{ posted_url: string | null }, [string]>('SELECT posted_url FROM comment_posts WHERE id = ?'),
      // A post that still stands: nothing refused it, and Check style passed it or has yet to judge it.
      standing: db.query<{ id: string }, [string]>(`SELECT post.id FROM comment_posts post WHERE post.id = ? AND ${ACTIVE_POST}`),
      // Each check-in of a plan not posted yet: none may be posted once its worker turn has ended. A Blocked post is that end.
      refuseCheckIns: db.query<{ id: string }, [string, string]>(
        `UPDATE comment_posts SET refused = ? WHERE key = ? AND purpose = 'progress' AND posted_at IS NULL AND refused IS NULL
         AND id IN (SELECT id FROM comment_updates WHERE kind <> 'blocked') RETURNING id`),
      addUpdate: db.query<null, [string, UpdateKind, string]>('INSERT INTO comment_updates (id, kind, covers) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING'),
      // The update still standing that covers an hour's request or an ended run.
      standingUpdate: db.query<{ id: string; posted_url: string | null }, [string]>(`SELECT post.id, post.posted_url FROM comment_posts post
        JOIN comment_updates u ON u.id = post.id WHERE u.covers = ? AND ${ACTIVE_POST} ORDER BY post.rowid LIMIT 1`),
      refused: db.query<null, [string, string]>('UPDATE comment_posts SET refused = ? WHERE id = ? AND posted_at IS NULL'),
      refusedApproval: db.query<{ key: string }, [string]>(`SELECT c.key FROM comments c JOIN comment_posts p ON p.key = c.key
        WHERE p.id = ? AND p.purpose = 'acknowledgement' AND p.refused IS NOT NULL AND c.delivery IS NULL`),
      postedHere: db.query<{ id: string }, [string, string]>(`
        SELECT p.id FROM comment_posts p JOIN comments c ON c.key = p.key
        WHERE c.source = ?1 AND (p.posted_post = ?2 OR p.id IN (SELECT id FROM comment_reply_parts WHERE post = ?2))`),
      answered: db.query<{ key: string }, [string]>(`${ANSWERED} AND key = ? LIMIT 1`),
      unanswered: db.query<{ ref: string }, [string]>(`SELECT ref FROM comments WHERE source = ? AND found = 'queued' AND kind = 'comment' AND key NOT IN (${ANSWERED})`),
      newestThere: db.query<{ kind: string }, [string]>(
        `SELECT n.kind FROM comments e JOIN comments n ON n.source = e.source AND n.ref = e.ref AND n.found = 'queued' WHERE e.key = ? ORDER BY n.rowid DESC LIMIT 1`),
    };
    this.forgetSuperseded(null);
  }

  /** Only after commit: a rollback can leave the old draft current. Startup covers a crash between commit and removal. */
  private forgetSuperseded(key: string | null) {
    for (const { id } of this.sql.obsoleteDrafts.all(key)) this.held.remove(heldPost(id));
  }

  *cursorOf(source: string): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return Option.fromNullishOr((yield* this.attempt('read a cursor', () => this.sql.cursor.get(source)))?.cursor);
  }

  known(key: string) { return this.sql.known.get(key) !== null; }

  claimReceipt({ source, thread, at, windowMs }: Parameters<ICommentStore['claimReceipt']>[0]) {
    // A Docs eyes reply can succeed before the daemon sees the response. Wait out the same visibility
    // window across a restart, then check the current thread again before a second attempt.
    return this.db.query(`INSERT INTO comment_receipt_attempts VALUES (?, ?, ?)
      ON CONFLICT(source, thread) DO UPDATE SET retry_at = excluded.retry_at WHERE retry_at <= ?`)
      .run(source, thread, at + windowMs / 1000, at).changes === 1;
  }

  releaseReceipt(source: string, thread: string) {
    this.db.query('DELETE FROM comment_receipt_attempts WHERE source = ? AND thread = ?').run(source, thread);
  }

  processed(id: string) { return this.sql.processed.get(id) !== null; }

  earlyRead({ key, messageAt, eyesAt }: CommentRead) {
    if (Number.isFinite(messageAt) && messageAt <= eyesAt) this.sql.early.run(key, messageAt, eyesAt);
  }

  *take(input: Parameters<ICommentStore['take']>[0]): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const { source, listing, classify, tag, at } = input;
    const choices = yield* this.dispatch.choices(source, listing);
    const { pickup } = input;
    const receipts = new Map<string, CommentRead>();
    const result = yield* this.attempt('take a listing', () => this.db.transaction(() => {
      const taken: string[] = [];
      // Taken first: a comment read in the same listing as a COMPLETE is in a settled discussion.
      for (const signal of listing.settles) this.settlements.capture({ source, signal, at });
      for (const { event, ...listed } of listing.events) {
        if (this.sql.known.get(event.key) !== null) continue;
        // Approval and rejection have distinct event keys. Under this IMMEDIATE transaction the first
        // queued verdict settles the plan, even if the polling cursor still contains it after a push.
        if (!isOrderKind(event.kind)) {
          if (source === 'discord' && this.sql.discordDecision.get(event.ref)) continue;
          if (source === 'slack' && this.sql.slackDecision.get(event.ref)) continue;
        }
        const found = classify({ event, ...listed });
        // Written before its row is committed: a row without its words could not be delivered.
        if (found === 'queued') this.held.write({ name: heldEvent(event.key), text: JSON.stringify(event) });
        const fallback = targetKey(event.target);
        const route = found === 'queued' ? this.dispatch.assign(source, event, choices, fallback) : undefined;
        const queue = route ?? fallback;
        const row = this.sql.insert.get(event.key, source, found, event.kind, event.post, queue, JSON.stringify(event.target), event.ref, event.url, event.opening, event.acknowledgementLine, at);
        if (row !== null && found === 'queued') {
          if (route) this.dispatch.attach(source, event);
          taken.push(row.key);
          if (pickup && isOrderKind(event.kind) && event.kind !== 'reaction') {
            this.sql.discover.run(event.key, pickup.platform, Number(pickup.fallback || pickup.key !== event.key));
            const early = this.sql.earlyRead.get(event.key);
            if (early) {
              this.sql.read.run(event.key, early.message_at, early.eyes_at);
              this.sql.removeEarly.run(event.key);
              receipts.set(event.key, { key: event.key, messageAt: early.message_at, eyesAt: early.eyes_at });
            }
          }
          if (event.conversationTitle !== undefined) this.titles.capture({ key: row.key, source, title: event.conversationTitle });
          if (event.discordPlan !== undefined) this.sql.keepPendingPlan.run(row.key, event.discordPlan);
          this.settlements.place({ key: row.key, source, conversation: listed.conversation });
          this.feedback.capture({ event, at });
        }
        if (row !== null && found === 'settled') {
          // The watch answers it itself, and where that reply opens its discussion again, the next listing shows it open and it is settled again.
          // Explicit feedback still reaches skill refinement; there is no plan left to refine.
          this.settlements.place({ key: row.key, source, conversation: listed.conversation });
          this.keepSettledReply({ event, tag: tag ?? '', at });
          this.feedback.capture({ event, at, explicitOnly: true });
        }
      }
      const kept = this.kept(source);
      if (pickup?.id) {
        // A focused read can observe a later post while its neighbours are still hidden. Only a
        // complete scheduled listing owns the polling cursor, including sweep and reaction state.
        this.sql.notice.run(pickup.id, at);
      } else {
        this.sql.moved.run(source, listing.cursor, at, JSON.stringify(listing.watched.map((read) => afterRead({ kept: kept.find((k) => k.id === read.id) ?? null, read, at }))));
      }
      return taken;
    }).immediate());
    for (const key of result) {
      const origin = this.sql.origin.get(key);
      if (origin?.fallback) yield* this.metrics.observeFallback(origin.platform);
      const receipt = receipts.get(key);
      if (receipt) yield* this.observeRead(receipt);
    }
    return result;
  }

  *recordRead({ key, messageAt, eyesAt }: CommentRead): Effect.fn.Return<void, WatchStoreError> {
    if (!Number.isFinite(messageAt) || !Number.isFinite(eyesAt) || messageAt > eyesAt) return;
    const first = yield* this.attempt('record when the comment was read', () => this.sql.read.run(key, messageAt, eyesAt).changes);
    if (!first) return;
    this.sql.removeEarly.run(key);
    yield* this.observeRead({ key, messageAt, eyesAt });
  }

  private *observeRead({ key, messageAt, eyesAt }: CommentRead) {
    const origin = this.sql.origin.get(key);
    if (origin) {
      const summary = this.sql.distribution.get(origin.platform)!;
      yield* this.metrics.observeRead({ ...origin, fallback: !!origin.fallback, seconds: eyesAt - messageAt, ...summary });
    }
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
      const frozen = row === null ? null : { assignment: row.assignment, measured: this.sql.origin.get(row.key) !== null, reply: row.purpose === 'reply', durations: replyDurations(this.timelineOf(row)) };
      if (frozen !== null) {
        const { maybeRead, waiting, agentic, posting, total } = frozen.durations;
        this.sql.keepDurations.run(id, Option.getOrNull(maybeRead), waiting, agentic, posting, total, frozen.assignment);
      }
      return { frozen, timing: this.frozenTiming(id) };
    }).immediate());
    // The dispatch experiment measures replies: an update on a plan's work shows its footer, and is no sample.
    if (frozen !== null && frozen.reply) yield* this.metrics.observeReply(frozen.assignment, frozen.measured
      ? { ...frozen.durations, maybeRead: Option.none() } : frozen.durations);
    return timing;
  }

  /** Discord gives no reaction timestamp. Reactions and approvals use detection through the first dispatch for Read. */
  private timelineOf(row: TimelineRow): ReplyTimeline {
    const readUntilDispatch = row.kind === 'plan approved' || row.kind === 'reaction';
    const read = row.message_at === null || row.eyes_at === null ? null : { messageAt: row.message_at, eyesAt: row.eyes_at };
    const firstRequest = row.delivery === null ? null : this.sql.dispatchOf.get(row.delivery)?.dispatched_at ?? null;
    return {
      startedAt: readUntilDispatch || read === null ? row.found_at : read.messageAt,
      maybeReadEnd: readUntilDispatch ? Option.fromNullishOr(firstRequest) : read === null ? Option.none() : Option.some(read.eyesAt),
      requests: this.sql.requests.all(row.key, row.added_at).map((r) => r.at),
      drafts: this.sql.drafts.all(row.key, row.added_at).map((r) => r.at),
      sendingAt: row.sending_at,
    };
  }

  /** A reply's frozen times: the parts, or for one first tried before 0.31.10, the three lines it was tried with; none untimed. */
  private frozenTiming(id: string): Option.Option<ReplyTiming> {
    const kept = this.sql.durations.get(id);
    if (kept !== null) return Option.some({ maybeAssignment: Option.fromNullishOr(kept.assignment), durations: { maybeRead: Option.fromNullishOr(kept.read), waiting: kept.waiting, agentic: kept.agentic, posting: kept.posting, total: kept.total } });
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

  *answerSettled({ event, delivery, tag, at }: Parameters<ICommentStore['answerSettled']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt('answer a comment in a settled discussion', () => this.db.transaction(() => {
      if (this.sql.toSettled.run(event.key, delivery).changes !== 1) return false;
      this.keepSettledReply({ event, tag, at });
      return true;
    }).immediate());
  }

  *sentBack(target: string, delivery?: string): Effect.fn.Return<ReadonlyArray<SentBack>, WatchStoreError> {
    return yield* this.attempt('read the drafts sent back', () => this.sql.sentBack.all(target, delivery ?? null).map((r) => {
      const owner = isWorkerSource(r.source) && r.kind === 'plan approved' ? this.sql.worker.get(r.key)?.owner : undefined;
      return {
        ...(this.held.has(heldEvent(r.key)) ? { original: decodeEvent(this.held.read(heldEvent(r.key))).text } : {}),
        post: r.post_id, event: known(r), draft: this.held.read(heldPost(r.post_id)), reasons: decodePosts(r.reasons),
        // The watch's own check-in for a parent that gave no update is never judged, so never sent back.
        ...(r.update_kind === null || r.update_kind === 'no update' ? {} : { update: r.update_kind }),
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
      const rows = this.sql.deliveryEvents.all(id, id, id);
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
      if (whole) {
        for (const key of keys) this.held.remove(heldEvent(key));
        this.releaseDelivery(id);
      }
    });
  }

  private releaseDelivery(id: string) {
    for (const { key } of this.sql.releaseRequests.all(id)) this.held.remove(heldEvent(key));
    for (const { id: post } of this.sql.sentBackTold.all(id)) this.held.remove(heldPost(post));
    this.held.remove(heldMessage(id));
  }

  *recordTold({ id, at }: { readonly id: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a delivery', () => {
      this.sql.told.run(at, id);
      // Discard the batch and any returned drafts. Each unanswered request stays available for its own reminders.
      this.releaseDelivery(id);
    });
  }

  *reportWorker({ key, report, tag, at }: { readonly key: string; readonly report: WorkerReport; readonly tag: string; readonly at: number }) {
    const kept = yield* this.attempt('record the worker', () => this.db.transaction(() => {
      const { worker, verified, progress, blocked: blockedWords } = report;
      const event = this.sql.event.get(key);
      if (!event || !isWorkerSource(event.source) || !this.sql.assigned.get(key)) return { refused: 'this approval has no delivery' };
      if (this.dispatch.assignmentFor(key)?.startsWith('slack:')) return { refused: 'only the assigned Slack harness can report this approval' };
      const previous = this.sql.worker.get(key);
      const same = previous?.attempt === worker.attempt;
      // A later turn in the same child, after a turn that ended with no Done, such as one a Blocked post ended, reopens the
      // attempt: the person's answer, or another follow-up, started it. So does one after a turn cut off, once its owner goes on with it.
      const reopens = same && ['completed', 'cancelled', 'interrupted'].includes(previous.state) && previous.verified_post === null && AT_WORK.includes(worker.state)
        && worker.run !== previous.run && worker.run !== report.firstRun;
      if (same) {
        // A report of the task's first run must be the run this attempt holds. A later run in the same child replaces it.
        if (previous.task !== worker.task || previous.owner !== worker.owner || previous.thread !== worker.thread ||
            previous.provider !== worker.provider || previous.node !== worker.node || (worker.run === report.firstRun && previous.run !== worker.run)) {
          return { refused: 'another worker owns this attempt' };
        }
        // A delayed report for an earlier follow-up must not replace a newer Claim or result.
        const previousOrdinal = runOrdinal(worker.thread, previous.run);
        const newer = runOrdinal(worker.thread, worker.run) > previousOrdinal;
        if (worker.run !== previous.run && Number.isSafeInteger(previousOrdinal) && !newer) return { refused: 'stale or conflicting work assignment' };
        // The same child can exhaust its provider before the owner sees it running. No Claim or start post is implied.
        const failedBeforeClaim = previous.state === 'completed' && previous.verified_post === null && worker.state === 'failed' && newer;
        if (['failed', 'cancelled', 'interrupted', 'completed'].includes(previous.state) && previous.state !== worker.state && !reopens && !failedBeforeClaim) {
          return { refused: 'this attempt already ended' };
        }
        if (previous.state === 'failed') return { waiting: 'recovery was already requested' };
      } else {
        const next = previous === null ? worker.attempt === 1
          : previous.state === 'failed' && previous.attempt + 1 === worker.attempt && previous.owner === worker.owner && previous.thread === worker.thread;
        if (!next || this.sql.bound.get(worker.thread, key, worker.task, worker.run)) return { refused: 'stale or conflicting work assignment' };
      }
      const turnStartedAt = same ? previous.claimed_at : null;
      const missingClaim = turnStartedAt === null && !confirmsAssignment({
        source: event.source, key, report, recovery: worker.attempt > 1 ? this.progress.recoveryFor({ key, attempt: worker.attempt - 1 }) : null,
      });
      if (verified && missingClaim) return { refused: 'report the running worker before completion' };
      if (blockedWords !== undefined && missingClaim) return { refused: 'report the running worker before its Blocked post' };
      if (blockedWords !== undefined && same && previous.verified_post !== null) return { refused: 'this plan has its Done already' };
      const answer = progress !== undefined ? this.progressAnswer({ key, attempt: worker.attempt, turnStartedAt, words: progress, tag })
        : blockedWords !== undefined ? this.blockedAnswer({ run: worker.run, words: blockedWords, tag }) : null;
      if (answer?.kind === 'answered') return { id: answer.id };
      if (answer?.kind === 'refused') return { refused: answer.why };
      const firstClaim = worker.state === 'running' && turnStartedAt === null;
      if (firstClaim && report.threadTitle !== undefined) {
        const maybeCount = overlongTitle(report.threadTitle);
        if (Option.isSome(maybeCount)) return { refused: `${titleLengthFailure(maybeCount.value)} Use the same worker and attempt.` };
      }
      this.sql.report.run(key, worker.attempt, worker.owner, worker.task, worker.node, worker.provider, worker.thread, worker.run,
        worker.state, worker.state === 'running' ? at : null, at);
      // The reopened turn's check-ins count from its start.
      if (reopens) this.sql.reopen.run(at, key, worker.attempt);
      if (!AT_WORK.includes(worker.state)) this.endProgress({ key, at });
      if (answer?.kind === 'answers') {
        this.keepUpdate({ id: answer.id, key, text: answer.text, update: answer.update, covers: answer.covers, at });
        // A redraft of a check-in Check style sent back stands for its request in place of the draft.
        if (answer.request !== null && answer.request.closedAt === null) this.closeProgress({ request: answer.request, outcome: 'reported', post: answer.id, at });
        else if (answer.request !== null) this.progress.redrafted({ id: answer.request.id, post: answer.id });
        return { id: answer.id };
      }
      if (worker.state === 'failed') {
        // A recovery is a new operation, retried under one delivery ID even after a lost webhook response.
        const delivery = recoveryId(key, worker.run);
        const message = recoveryMessage({ key, url: event.url, worker, delivery });
        this.held.write({ name: heldMessage(delivery), text: message });
        this.sql.prepare.run(delivery, targetKey(decodeTarget(event.target)), event.target, at);
        this.progress.trackRecovery({ key, attempt: worker.attempt, delivery });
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
      const draft = { key, purpose: 'reply' as const, text, ...(verified.images ? { images: verified.images } : {}) };
      const existing = this.sql.activeReply.get(key, null);
      if (existing !== null) {
        return existing.id === this.postFor(draft).id ? { id: existing.id } : { refused: alreadyHas({ kind: null, url: existing.posted_url }) };
      }
      const id = this.keepPost({ ...draft, at });
      this.sql.verified.run(worker.run, verified.commit, verified.evidence, id, key, worker.attempt);
      return { id };
    }).immediate());
    yield* this.attempt('release superseded drafts', () => this.forgetSuperseded(key));
    return kept;
  }

  /**
   * What a check-in's words answer, posted under the prefix of their request's hour: the plan's open request for the attempt,
   * or the one whose check-in Check style sent back or refused, with the post they are kept as. Where the watch asked for none,
   * or the request was answered already, a retry of the words that answered it gets their post, and any other words why they
   * make none. `turnStartedAt` is none before the attempt's Claim. Inside `reportWorker`'s transaction.
   */
  private progressAnswer({ key, attempt, turnStartedAt, words, tag }: { readonly key: string; readonly attempt: number; readonly turnStartedAt: number | null; readonly words: string; readonly tag: string }): UpdateAnswer {
    if (turnStartedAt === null) return { kind: 'refused', why: 'report the running worker before its check-in' };
    const asked = this.progress.latest(key);
    if (asked === null || asked.attempt !== attempt || asked.outcome === 'work ended' || asked.outcome === 'not watched') {
      return { kind: 'refused', why: 'no check-in is asked for now: the watch asks the owning parent for one an hour after a worker turn starts, and an hour after each check-in' };
    }
    const text = checkIn({ hours: checkInHours({ turnStartedAt, askedAt: asked.askedAt }), words, tag });
    const id = updateId({ covers: asked.id, text });
    const answers = { kind: 'answers', update: 'check-in', covers: asked.id, request: asked, id, text } as const;
    if (asked.closedAt === null) return answers;
    if (asked.post === id) return { kind: 'answered', id };
    if (asked.outcome === 'reported' && asked.post !== null && this.sql.standing.get(asked.post) === null) return answers;
    const url = asked.post === null ? null : this.sql.postedUrl.get(asked.post)?.posted_url ?? null;
    const where = url === null ? 'waiting to be posted' : `at ${url}`;
    return {
      kind: 'refused',
      why: asked.outcome === 'fallback'
        ? `this hour's check-in says you gave no update, ${where}, since no report came within ${PROGRESS_REPORT_WITHIN_SECONDS / 60} minutes: report again when the watch next asks`
        : `this hour's check-in is already ${where}`,
    };
  }

  /**
   * What a Blocked report's words answer: the worker run that ended, `run`, with the post they are kept as. The same words
   * again get that post, and other words, while that run's Blocked post stands, why they make none. Inside `reportWorker`'s
   * transaction.
   */
  private blockedAnswer({ run, words, tag }: { readonly run: string; readonly words: string; readonly tag: string }): UpdateAnswer {
    const text = blocked({ words, tag });
    const id = updateId({ covers: run, text });
    if (this.sql.post.get(id) !== null) return { kind: 'answered', id };
    const standing = this.sql.standingUpdate.get(run);
    if (standing !== null) return { kind: 'refused', why: `this turn's Blocked post is already ${standing.posted_url === null ? 'waiting to be posted' : `at ${standing.posted_url}`}` };
    return { kind: 'answers', update: 'blocked', covers: run, request: null, id, text };
  }

  /** Keeps an update's words as the post `id`, once, with what it is and what it covers. */
  private keepUpdate({ id, key, text, update, covers, at }: { readonly id: string; readonly key: string; readonly text: string; readonly update: UpdateKind; readonly covers: string; readonly at: number }) {
    if (this.sql.post.get(id) !== null) return;
    this.held.write({ name: heldPost(id), text });
    this.sql.addPost.run(id, key, 'progress', at);
    this.sql.addUpdate.run(id, update, covers);
  }

  /** Closes a request, and lets go of the words of its delivery where that was never told: no report could answer it now. */
  private closeProgress({ request, outcome, post, at }: { readonly request: ProgressRequest; readonly outcome: ProgressOutcome; readonly post: string | null; readonly at: number }) {
    this.progress.close({ id: request.id, outcome, post, at });
    if (request.delivery !== null && this.sql.untoldOne.get(request.delivery) !== null) this.held.remove(heldMessage(request.delivery));
  }

  /**
   * A worker turn ended: the plan's open request is closed, and no check-in of it not posted yet ever is, so none follows the
   * report of that end. A Blocked post is that report, and is posted.
   */
  private endProgress({ key, at }: { readonly key: string; readonly at: number }) {
    const open = this.progress.open(key);
    if (open !== null) this.closeProgress({ request: open, outcome: 'work ended', post: null, at });
    for (const { id } of this.sql.refuseCheckIns.all('the worker turn ended before this check-in was posted', key)) this.held.remove(heldPost(id));
  }

  private requestsIn(source: string, conversation: string): ReadonlyArray<ThreadRequest> {
    return this.sql.threadRequests.all(source, conversation).map((row) => {
      const event = known(row);
      return {
        conversation, event, delivery: row.delivery, assignment: this.dispatch.existingOwner(source, event)?.assignment ?? T3_VARIANT,
        handedOver: row.handed_over, replied: row.replied === 1, startMessageKept: row.start_kept === 1, checkInsStopped: row.stopped === 1,
      };
    });
  }

  /** The request as it was read, where nothing has changed for it since: its reply can land while its source is asked. */
  private stillStands({ event, conversation, delivery, assignment, handedOver }: ThreadRequest): boolean {
    return this.requestsIn(event.source, conversation).some((r) => r.event.key === event.key && r.delivery === delivery
      && r.assignment === assignment && r.handedOver === handedOver && !r.replied);
  }

  private nothingGetsReport({ event, assignment, handedOver }: ThreadRequest): boolean {
    if (this.sql.repaired.get(event.key) !== null) return false;
    if (draftedByHarness({ event, assignment })) {
      return (handedOver === 'told' || assignment.startsWith('slack:')) && this.sql.workedOn.get(event.key) === null && !this.settlements.isInSettledDiscussion(event.key);
    }
    // A reminder asks for every other report in time, but none asks after a worker turn that was cut off.
    const state = this.sql.worker.get(event.key)?.state;
    return handedOver === 'told' && (state === 'cancelled' || state === 'interrupted');
  }

  *threadRequests(source: string, conversation: string): Effect.fn.Return<ReadonlyArray<ThreadRequest>, WatchStoreError> {
    return yield* this.attempt('read the requests in a thread', () => this.requestsIn(source, conversation));
  }

  *lacksReportRequest(request: ThreadRequest): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt('check for a missing report', () => this.nothingGetsReport(request));
  }

  *requestReport(request: ThreadRequest, text: string, at: number): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt('queue the missing report', () => this.db.transaction(() => {
      const { event, delivery, assignment } = request;
      if (!this.stillStands(request) || !this.nothingGetsReport(request)) return false;
      if (draftedByHarness({ event, assignment })) {
        const route = this.dispatch.existingOwner(event.source, event);
        if (route && !this.dispatch.assignmentFor(event.key)) {
          this.dispatch.attach(event.source, event);
          this.sql.routeReport.run(route.queue, event.key);
        }
        if (!this.held.has(heldEvent(event.key))) this.holdAgain({ event, text });
      }
      this.sql.requestReport.run(event.key, delivery, at);
      // Something newer, such as a rejection of the plan, can rule the report out: then nothing is asked, now or later.
      if (this.sql.waiting.get(event.key) !== null) return true;
      this.sql.forgetRepair.run(event.key);
      return false;
    }).immediate());
  }

  *deliverAgain(request: ThreadRequest, text: string): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt('deliver a withdrawn approval', () => this.db.transaction(() => {
      const { event, delivery } = request;
      if (request.handedOver !== 'never sent' || !this.stillStands(request)) return false;
      this.holdAgain({ event, text });
      this.sql.forgetWithdrawal.run(delivery, event.key);
      this.sql.forgetRun.run(delivery, event.key);
      this.sql.toDeliverAgain.run(event.key);
      if (this.sql.emptyDelivery.get(delivery) !== null) this.sql.forgetDelivery.run(delivery);
      return true;
    }).immediate());
  }

  /** Holds a request's words again, from its thread: they were let go once it was handed over or withdrawn. */
  private holdAgain({ event, text }: { readonly event: KnownEvent; readonly text: string }) {
    const restored: SourceEvent = { ...event, text, title: '', where: null, conversation: null };
    this.held.write({ name: heldEvent(event.key), text: JSON.stringify(restored) });
  }

  *remindersDue(now: number, sources: ReminderSources) {
    return yield* this.attempt('list unanswered deliveries', () =>
      this.sql.remindersDue.all(now).filter((row) => acceptsReminder(sources, row)).map((row) => row.key));
  }

  *remind({ key, now, tag, sources }: Parameters<ICommentStore['remind']>[0]) {
    return yield* this.attempt('request a missing reply', () => this.db.transaction(() => {
      const due = this.sql.reminder.get(now, key);
      const event = this.sql.reminderEvent.get(key);
      if (!due || !event || !acceptsReminder(sources, event) || this.sql.untold.get(due.target_key)) return Option.none();
      const delivery = keyOf({ of: key, id: `reminder-${due.sequence}` });
      // Older releases deleted the request at Tell. Their reminders still have the link and original delivery ID.
      const words = this.held.has(heldEvent(key)) ? decodeEvent(this.held.read(heldEvent(key))).text : undefined;
      const request = {
        original: due.original, words, refusal: due.refusal, reasons: due.reasons === null ? [] : decodePosts(due.reasons),
      };
      const text = event.kind === 'plan approved' && this.dispatch.assignmentFor(key)?.startsWith('slack:')
        ? harnessReportReminder(request)
        : reminderMessage({
          ...request, event, delivery, correction: due.correction,
          worker: event.kind === 'plan approved' ? this.sql.worker.get(key) : null,
        });
      // The third confirmed reminder has had its full interval to receive a response. The fourth and later prompts continue.
      // A legacy delivery receipt alone cannot rule out an answer posted outside the tracked reply path.
      if ((event.legacy !== 1 || words !== undefined) && this.sql.delayed.get(key)) {
        const id = keyOf({ of: key, id: 'delay' });
        if (!this.sql.post.get(id)) {
          this.held.write({ name: heldPost(id), text: asAgents({ text: DELAY_NOTICE, opening: event.opening, tag: tag ?? '' }) });
          this.sql.addPost.run(id, key, 'delay', now);
        }
      }
      this.sql.prepare.run(delivery, due.target_key, event.target, now);
      this.sql.keepReminder.run(delivery, key, due.sequence, due.since);
      this.dispatch.claim(delivery);
      this.held.write({ name: heldMessage(delivery), text: tag ? withoutTag({ text, tag }) : text });
      return Option.some({ target: due.target_key, delivery });
    }).immediate());
  }

  *delayNotice(key: string, sources: ReminderSources): Effect.fn.Return<'post' | 'wait' | 'obsolete', WatchStoreError> {
    return yield* this.attempt('recheck the missing reply', () => {
      const event = this.sql.reminderEvent.get(key);
      if (!event || !this.sql.delayed.get(key)) return 'obsolete' as const;
      // After a restart the source may still be waiting for its first successful listing.
      return acceptsReminder(sources, event) ? 'post' as const : 'wait' as const;
    });
  }

  *cancelObsoleteReminder({ id, now, sources }: Parameters<ICommentStore['cancelObsoleteReminder']>[0]) {
    return yield* this.attempt('check a queued reminder', () => {
      const cancelled = this.db.transaction(() => {
        const event = this.sql.queuedReminder.get(id);
        if (!event || this.sql.exclusiveRun.get(id, targetKey(decodeTarget(event.target)))) return false;
        return (acceptsReminder(sources, event) ? this.sql.obsolete : this.sql.unwatched).get(id, now) !== null;
      }).immediate();
      if (cancelled) this.held.remove(heldMessage(id));
      return cancelled;
    });
  }

  *askForProgress({ key, now }: { readonly key: string; readonly now: number }): Effect.fn.Return<Option.Option<{ readonly delivery: string; readonly target: string }>, WatchStoreError> {
    const kept = yield* this.attempt('ask for progress', () => this.db.transaction(() => {
      const due = this.progress.dueFor({ key, now });
      const event = this.sql.event.get(key);
      const worker = this.sql.worker.get(key);
      if (due === null || due.due !== 'ask' || event === null || worker === null || worker.attempt !== due.attempt) return Option.none();
      const delivery = this.progress.nextRequest(key);
      const target = targetKey(decodeTarget(event.target));
      this.held.write({ name: heldMessage(delivery), text: progressRequestMessage({ key, url: event.url, worker, delivery }) });
      this.sql.prepare.run(delivery, target, event.target, now);
      this.progress.ask({ id: delivery, key, attempt: worker.attempt, at: now });
      return Option.some({ delivery, target });
    }).immediate());
    yield* this.attempt('release superseded drafts', () => this.forgetSuperseded(key));
    return kept;
  }

  *fallBackProgress({ key, tag, now }: { readonly key: string; readonly tag: string; readonly now: number }): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return yield* this.attempt('keep the check-in for a parent that gave no update', () => this.db.transaction(() => {
      const due = this.progress.dueFor({ key, now });
      const request = this.progress.open(key);
      const turnStartedAt = request === null ? null : this.sql.turnStart.get(key, request.attempt)?.claimed_at ?? null;
      if (due === null || due.due !== 'fall back' || request === null || turnStartedAt === null) return Option.none();
      const text = checkInWithoutUpdate({ hours: checkInHours({ turnStartedAt, askedAt: request.askedAt }), tag });
      const id = updateId({ covers: request.id, text });
      this.keepUpdate({ id, key, text, update: 'no update', covers: request.id, at: now });
      this.closeProgress({ request, outcome: 'fallback', post: id, at: now });
      return Option.some(id);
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
    yield* this.attempt('release superseded drafts', () => this.forgetSuperseded(input.key));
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
  private postFor({ key, purpose, text, threadTitle, images }: Omit<KeptPost, 'at'>): { readonly id: string; readonly maybeCount: Option.Option<number> } {
    const post = purpose === 'acknowledgement' || purpose === 'settled' ? keyOf({ of: key, id: purpose }) : images ? keyOf({ of: replyId(key, text), id: JSON.stringify(images) }) : replyId(key, text);
    const maybeCount = threadTitle === undefined ? Option.none() : overlongTitle(threadTitle);
    if (this.sql.post.get(post) !== null || Option.isNone(maybeCount)) return { id: post, maybeCount };
    return { id: keyOf({ of: post, id: `title\n${threadTitle}` }), maybeCount };
  }

  /** Keeps the watch's fixed reply to a comment in a settled discussion. */
  private keepSettledReply({ event, tag, at }: { readonly event: Pick<SourceEvent, 'key' | 'opening'>; readonly tag: string; readonly at: number }) {
    this.keepPost({ key: event.key, purpose: 'settled', text: asAgents({ text: SETTLED_REPLY, opening: event.opening, tag }), at });
  }

  private keepPost(input: KeptPost): string {
    const { key, purpose, text, at, threadTitle } = input;
    const { id, maybeCount } = this.postFor(input);
    if (this.sql.post.get(id) !== null) return id;
    this.sql.addPost.run(id, key, purpose, at);
    if (input.images) this.images.reserve(id, key, input.images);
    this.held.write({ name: heldPost(id), text });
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
        fixed: row.fixed, timed: row.timed === 1,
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
      const row = this.sql.post.get(input.id);
      this.sql.posted.run(input.at, input.post, input.url, input.id);
      // A comment answered as settled only after it was found queued (`answerSettled`) has its words held too.
      if (row?.purpose === 'reply' || row?.purpose === 'edit' || row?.purpose === 'settled') {
        this.held.remove(heldEvent(row.key));
        for (const notice of this.sql.closeNotice.all(row.key)) this.held.remove(heldPost(notice.id));
      }
      this.images.cleanup();
      this.held.remove(heldPost(input.id));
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

  *sentBackCount(id: string): Effect.fn.Return<number, WatchStoreError> {
    return (yield* this.attempt('count the drafts sent back', () => this.sql.sentBackCount.get(id)))?.n ?? 0;
  }

  *recordRefused({ id, why }: { readonly id: string; readonly why: string }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a refusal', () => {
      this.sql.refused.run(why, id);
      // A terminal refusal during Prepare has no delivery whose cleanup could release the plan.
      const approval = this.sql.refusedApproval.get(id);
      if (approval) this.held.remove(heldEvent(approval.key));
      this.held.remove(heldPost(id));
    });
  }

  postedHere(input: { readonly source: string; readonly post: string }): boolean {
    return this.sql.postedHere.get(input.source, input.post) !== null;
  }

  isQueued(key: string): boolean {
    return this.sql.event.get(key) !== null;
  }

  isOnSettledThread(key: string): boolean {
    return this.sql.onSettledThread.get(key) !== null;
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
    return Effect.try({ try: f, catch: (e) => e instanceof Refused ? new WatchStoreError({ reason: e.plain, imageRefusal: e.plain }) : new WatchStoreError({ reason: `could not ${what}: ${e instanceof Error ? e.message : String(e)}` }) });
  }
}
