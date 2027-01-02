import { Array as EffectArray, Effect, Option } from 'effect';
import { SqlClient } from 'effect/sql';
import type { Migrations } from '../database';

const TABLES = [
  `CREATE TABLE IF NOT EXISTS comment_sources (
    source TEXT PRIMARY KEY, cursor TEXT, read_at REAL, failing_since REAL, failure TEXT, watched TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    key TEXT PRIMARY KEY, source TEXT NOT NULL, found TEXT NOT NULL CHECK (found IN ('queued', 'before', 'agent', 'settled')),
    kind TEXT NOT NULL, post TEXT NOT NULL, target_key TEXT NOT NULL, target TEXT NOT NULL, ref TEXT NOT NULL, url TEXT NOT NULL,
    opening TEXT, acknowledgement_line TEXT, found_at REAL NOT NULL, delivery TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comment_deliveries (
    id TEXT PRIMARY KEY, target_key TEXT NOT NULL, target TEXT NOT NULL, prepared_at REAL NOT NULL, told_at REAL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_withdrawals (
    delivery TEXT NOT NULL REFERENCES comment_deliveries (id), key TEXT NOT NULL REFERENCES comments (key),
    whole INTEGER NOT NULL, withdrawn_at REAL NOT NULL, PRIMARY KEY (delivery, key)
  )`,
  `CREATE TABLE IF NOT EXISTS comment_posts (
    id TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES comments (key),
    purpose TEXT NOT NULL CHECK (purpose IN ('reply', 'acknowledgement', 'progress', 'delay', 'settled', 'edit')),
    added_at REAL NOT NULL, posting_at REAL, there_before TEXT, posted_at REAL, posted_post TEXT, posted_url TEXT, refused TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comment_post_styles (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), verdict TEXT NOT NULL CHECK (verdict IN ('passes', 'sent back', 'not posted')),
    reasons TEXT NOT NULL, checked_at REAL NOT NULL, delivery TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comment_reply_kinds (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), kind TEXT NOT NULL CHECK (kind IN ('answer', 'plan', 'addendum'))
  )`,
  'CREATE TABLE IF NOT EXISTS comment_pending_plans (key TEXT PRIMARY KEY REFERENCES comments (key), plan_url TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS comment_receipt_attempts (source TEXT, thread TEXT, retry_at REAL NOT NULL, PRIMARY KEY (source, thread))',
  'CREATE TABLE IF NOT EXISTS comment_notices (id TEXT PRIMARY KEY, processed REAL NOT NULL)',
  'CREATE TABLE IF NOT EXISTS comment_discovery (key TEXT PRIMARY KEY, platform TEXT NOT NULL, fallback INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS comment_early_reads (key TEXT PRIMARY KEY, message_at REAL NOT NULL, eyes_at REAL NOT NULL)',
  'CREATE TABLE IF NOT EXISTS comment_reads (key TEXT PRIMARY KEY REFERENCES comments (key), message_at REAL NOT NULL, eyes_at REAL NOT NULL)',
  'CREATE TABLE IF NOT EXISTS comment_dispatches (delivery TEXT PRIMARY KEY REFERENCES comment_deliveries (id), dispatched_at REAL NOT NULL)',
  `CREATE TABLE IF NOT EXISTS comment_reply_times (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), delivery TEXT NOT NULL REFERENCES comment_dispatches (delivery),
    read_key TEXT REFERENCES comment_reads (key), sending_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_reply_durations (
    id TEXT PRIMARY KEY REFERENCES comment_reply_times (id), read REAL, waiting REAL NOT NULL, agentic REAL NOT NULL,
    posting REAL NOT NULL, total REAL NOT NULL, assignment TEXT
  )`,
  // A source with no timing also keeps receipts until all image references have been read back.
  `CREATE TABLE IF NOT EXISTS comment_reply_parts (
    id TEXT NOT NULL REFERENCES comment_posts (id), part INTEGER NOT NULL, post TEXT NOT NULL, url TEXT NOT NULL,
    PRIMARY KEY (id, part), UNIQUE (id, post)
  )`,
  // The 0.29 table, kept for its unique task and run across sources.
  `CREATE TABLE IF NOT EXISTS discord_attempts (
    key TEXT NOT NULL REFERENCES comments (key), attempt INTEGER NOT NULL, owner TEXT NOT NULL,
    task TEXT NOT NULL UNIQUE, node TEXT NOT NULL, provider TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL, claimed_at REAL, reported_at REAL NOT NULL, commit_url TEXT, evidence TEXT, verified_post TEXT REFERENCES comment_posts (id),
    PRIMARY KEY (key, attempt)
  )`,
  `CREATE TABLE IF NOT EXISTS comment_updates (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), kind TEXT NOT NULL CHECK (kind IN ('check-in', 'no update', 'blocked')), covers TEXT NOT NULL
  )`,
  'CREATE TABLE IF NOT EXISTS comment_images (id TEXT PRIMARY KEY REFERENCES comment_posts (id), folder TEXT NOT NULL, pending TEXT)',
  `CREATE TABLE IF NOT EXISTS comment_uploads (
    id TEXT REFERENCES comment_images (id), slot INTEGER, remote TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (id, slot)
  )`,
  `CREATE TABLE IF NOT EXISTS comment_thread_repairs (
    key TEXT PRIMARY KEY REFERENCES comments (key), original TEXT NOT NULL REFERENCES comment_deliveries (id), observed_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_reminders (
    delivery TEXT PRIMARY KEY REFERENCES comment_deliveries (id), key TEXT NOT NULL REFERENCES comments (key),
    sequence INTEGER NOT NULL, since REAL NOT NULL, cancelled_at REAL, UNIQUE (key, sequence)
  )`,
  'CREATE TABLE IF NOT EXISTS comment_conversations (conversation TEXT PRIMARY KEY, assignment TEXT NOT NULL, session TEXT NOT NULL UNIQUE)',
  `CREATE TABLE IF NOT EXISTS comment_routes (
    key TEXT PRIMARY KEY REFERENCES comments (key), conversation TEXT NOT NULL REFERENCES comment_conversations (conversation)
  )`,
  `CREATE TABLE IF NOT EXISTS comment_runs (
    delivery TEXT NOT NULL REFERENCES comment_deliveries (id), key TEXT NOT NULL REFERENCES comments (key),
    answered REAL, stalled REAL, measured REAL, finished_measurement REAL, PRIMARY KEY (delivery, key)
  )`,
  `CREATE TABLE IF NOT EXISTS comment_draft_refusals (
    delivery TEXT PRIMARY KEY, key TEXT NOT NULL, reason TEXT NOT NULL, FOREIGN KEY (delivery, key) REFERENCES comment_runs (delivery, key)
  )`,
  'CREATE TABLE IF NOT EXISTS comment_ambiguous_handoffs (delivery TEXT PRIMARY KEY REFERENCES comment_dispatches (delivery), dispatched_at REAL NOT NULL)',
  `CREATE TABLE IF NOT EXISTS comment_settle_signals (
    key TEXT PRIMARY KEY, source TEXT NOT NULL, discussion TEXT NOT NULL, conversation TEXT NOT NULL, ref TEXT NOT NULL,
    target TEXT NOT NULL, url TEXT NOT NULL, said TEXT NOT NULL, open TEXT, found_at REAL NOT NULL,
    finished_at REAL, outcome TEXT, settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)), resume_at REAL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_settle_notices (
    signal TEXT NOT NULL REFERENCES comment_settle_signals (key), notice TEXT NOT NULL CHECK (notice IN ('resolving', 'missing permission')),
    there_before TEXT, tried_at REAL, post TEXT, url TEXT, refused TEXT, PRIMARY KEY (signal, notice)
  )`,
  `CREATE TABLE IF NOT EXISTS comment_event_conversations (
    key TEXT PRIMARY KEY REFERENCES comments (key), source TEXT NOT NULL, conversation TEXT NOT NULL
  )`,
  'CREATE TABLE IF NOT EXISTS comment_title_overflows (post_id TEXT PRIMARY KEY REFERENCES comment_posts (id), words INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS comment_conversation_titles (
    key TEXT PRIMARY KEY REFERENCES comments (key), conversation TEXT NOT NULL, title_key TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comment_title_suggestions (
    id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES comment_posts (id), attempt INTEGER NOT NULL,
    suggestion TEXT NOT NULL, finished_at REAL, outcome TEXT, UNIQUE (post_id, attempt)
  )`,
  'CREATE TABLE IF NOT EXISTS comment_titles_given (source TEXT NOT NULL, conversation TEXT NOT NULL, title_key TEXT NOT NULL, PRIMARY KEY (source, conversation))',
  `CREATE TABLE IF NOT EXISTS comment_feedback (
    key TEXT PRIMARY KEY REFERENCES comments (key), kind TEXT NOT NULL CHECK (kind IN ('explicit', 'plan refinement')),
    found_at REAL NOT NULL, lesson TEXT CHECK (lesson IN ('found', 'none')), item TEXT, finished_at REAL, outcome TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comment_progress_requests (
    id TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES comments (key), attempt INTEGER NOT NULL, asked_at REAL NOT NULL,
    delivery TEXT REFERENCES comment_deliveries (id), closed_at REAL,
    outcome TEXT CHECK (outcome IN ('reported', 'fallback', 'work ended', 'not watched')), post TEXT REFERENCES comment_posts (id),
    CHECK ((closed_at IS NULL) = (outcome IS NULL))
  )`,
  // An older version could keep a running Claim long after the worker ended. This holds those reports once, so their owner is
  // asked privately until it reports again, instead of a public fallback about a turn that may already be over.
  `CREATE TABLE IF NOT EXISTS comment_progress_inherited AS
    SELECT key, attempt, reported_at FROM discord_attempts WHERE state IN ('running', 'waiting')`,
  `CREATE TABLE IF NOT EXISTS comment_approval_recoveries (
    key TEXT NOT NULL, attempt INTEGER NOT NULL, delivery TEXT NOT NULL UNIQUE REFERENCES comment_deliveries (id),
    PRIMARY KEY (key, attempt), FOREIGN KEY (key, attempt) REFERENCES discord_attempts (key, attempt)
  )`,
  'CREATE TABLE IF NOT EXISTS flag_rules (flag TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), changed_at REAL NOT NULL)',
  `CREATE TABLE IF NOT EXISTS flag_shares (
    flag TEXT NOT NULL REFERENCES flag_rules (flag), variant TEXT NOT NULL,
    percent INTEGER NOT NULL CHECK (percent BETWEEN 0 AND 100), position INTEGER NOT NULL, PRIMARY KEY (flag, variant)
  )`,
];

/** What reads or follows the tables, made after any table is made again, since its indexes and triggers go with it. */
const AROUND_TABLES = [
  "CREATE INDEX IF NOT EXISTS comments_undelivered ON comments (target_key) WHERE found = 'queued' AND delivery IS NULL",
  'CREATE INDEX IF NOT EXISTS comments_latest_in_thread ON comments (source, ref, found)',
  'CREATE INDEX IF NOT EXISTS comment_deliveries_untold ON comment_deliveries (target_key) WHERE told_at IS NULL',
  'CREATE INDEX IF NOT EXISTS comment_withdrawals_key ON comment_withdrawals (key)',
  'CREATE INDEX IF NOT EXISTS comment_posts_posted ON comment_posts (posted_post)',
  'CREATE INDEX IF NOT EXISTS comment_posts_by_key ON comment_posts (key, purpose)',
  "CREATE INDEX IF NOT EXISTS comment_styles_pending ON comment_post_styles (id) WHERE verdict = 'sent back' AND delivery IS NULL",
  'CREATE INDEX IF NOT EXISTS comment_part_posts ON comment_reply_parts (post)',
  'CREATE INDEX IF NOT EXISTS comment_updates_covering ON comment_updates (covers)',
  'CREATE INDEX IF NOT EXISTS comment_routes_conversation ON comment_routes (conversation)',
  'CREATE INDEX IF NOT EXISTS comment_runs_unmeasured ON comment_runs (delivery) WHERE finished_measurement IS NULL',
  'CREATE INDEX IF NOT EXISTS comment_runs_pending ON comment_runs (key) WHERE answered IS NULL',
  'CREATE INDEX IF NOT EXISTS comment_draft_refusals_key ON comment_draft_refusals (key)',
  'CREATE INDEX IF NOT EXISTS comment_event_conversations_of ON comment_event_conversations (source, conversation)',
  // A discussion is settled by one signal at most, and a plan has one open request at most, whatever runs or retries.
  'CREATE UNIQUE INDEX IF NOT EXISTS comment_discussions_settled ON comment_settle_signals (source, discussion) WHERE settled = 1',
  'CREATE UNIQUE INDEX IF NOT EXISTS comment_progress_open ON comment_progress_requests (key) WHERE closed_at IS NULL',
  // The exact verified draft must have landed. A start, failed draft or webhook has no completion receipt.
  `CREATE VIEW IF NOT EXISTS comment_completions AS
    SELECT c.key AS work_id, c.source, c.ref, a.run AS run_id, a.commit_url, a.evidence,
           p.posted_post AS post, p.posted_url AS url, p.posted_at
    FROM discord_attempts a JOIN comments c ON c.key = a.key
    JOIN comment_posts p ON p.key = a.key AND p.id = a.verified_post
    WHERE a.state = 'completed' AND p.purpose = 'reply' AND p.posted_post IS NOT NULL`,
  `CREATE TRIGGER IF NOT EXISTS comment_run_answer AFTER INSERT ON comment_posts
    WHEN NEW.purpose = 'reply' BEGIN
      UPDATE comment_runs SET answered = NEW.added_at WHERE key = NEW.key AND answered IS NULL
        AND delivery IN (SELECT delivery FROM comment_dispatches WHERE dispatched_at <= NEW.added_at);
    END`,
  // They found a plan's verdict by the JSON in its reference, which the watch now decodes and compares itself.
  'DROP INDEX IF EXISTS discord_plan_decisions',
  'DROP INDEX IF EXISTS slack_plan_decisions',
];

/**
 * The tables an older version may have made with a CHECK or foreign key that refuses what is kept now, and how its SQL
 * shows it. `columns` are the ones copied.
 */
const MADE_AGAIN: ReadonlyArray<{ readonly table: string; readonly columns: string; readonly outdated: (sql: string) => boolean }> = [
  // Before 0.31.9 a reply's kind was an answer or a plan.
  { table: 'comment_reply_kinds', columns: 'id, kind', outdated: (sql) => !sql.includes("'addendum'") },
  {
    table: 'comment_posts', columns: 'id, key, purpose, added_at, posting_at, there_before, posted_at, posted_post, posted_url, refused',
    outdated: (sql) => !["'progress'", "'delay'", "'settled'"].every((purpose) => sql.includes(purpose)),
  },
  // Before 0.31.36 nothing found was a comment in a settled discussion.
  {
    table: 'comments', columns: 'key, source, found, kind, post, target_key, target, ref, url, opening, acknowledgement_line, found_at, delivery',
    outdated: (sql) => !sql.includes("'settled'"),
  },
  { table: 'comment_reply_parts', columns: 'id, part, post, url', outdated: (sql) => sql.includes('comment_reply_times') },
  // An assignment names any route the code supplies. An older table allowed three of them.
  { table: 'comment_conversations', columns: 'conversation, assignment, session', outdated: (sql) => /\bCHECK\b/i.test(sql) },
];

const run = Effect.fnUntraced(function* (statements: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) yield* sql.unsafe(statement);
});

const hasTable = Effect.fnUntraced(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`).length > 0;
});

const hasColumn = Effect.fnUntraced(function* ({ table, column }: { readonly table: string; readonly column: string }) {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql`SELECT 1 FROM pragma_table_info(${table}) WHERE name = ${column}`).length > 0;
});

/**
 * SQLite cannot change a table's CHECK or foreign keys, so an outdated table is made again under its own name with its rows
 * in their order. Where foreign keys are enforced, the rows that refer to it wait for its rows until the migration commits.
 */
const makeOutdatedAgain = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA defer_foreign_keys = ON`;
  for (const { table, columns, outdated } of MADE_AGAIN) {
    const maybeMade = EffectArray.head(
      yield* sql<{ readonly sql: string }>`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ${table}`,
    );
    if (Option.isNone(maybeMade) || !outdated(maybeMade.value.sql)) continue;
    yield* run([
      `CREATE TEMP TABLE copied_rows AS SELECT ${columns} FROM ${table} ORDER BY rowid`,
      `DROP TABLE ${table}`,
      ...TABLES.filter((create) => create.startsWith(`CREATE TABLE IF NOT EXISTS ${table} `)),
      `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM copied_rows ORDER BY rowid`,
      'DROP TABLE copied_rows',
    ]);
  }
});

/**
 * Versions 0.29.2 to 0.31.3 kept titles in tables named for Discord, the one source whose conversations they changed. Their
 * rows move into the tables every source shares, whole and in order, and the old tables go.
 */
const moveDiscordTitles = Effect.gen(function* () {
  if (yield* hasTable('discord_overlong_titles')) {
    yield* run([
      'INSERT OR IGNORE INTO comment_title_overflows (post_id, words) SELECT post_id, words FROM discord_overlong_titles',
      'DROP TABLE discord_overlong_titles',
    ]);
  }
  if (yield* hasTable('discord_thread_origins')) {
    yield* run(['INSERT OR IGNORE INTO comment_conversation_titles (key, conversation, title_key) SELECT key, thread, name_hash FROM discord_thread_origins']);
    if (yield* hasTable('discord_bot_titles')) {
      yield* run([
        `INSERT OR IGNORE INTO comment_titles_given (source, conversation, title_key)
          SELECT c.source, b.thread, b.name_hash FROM discord_bot_titles b
          JOIN discord_thread_origins o ON o.thread = b.thread JOIN comments c ON c.key = o.key GROUP BY b.thread`,
        'DROP TABLE discord_bot_titles',
      ]);
    }
    yield* run([
      // Before 0.31.1 the name a thread was started with was the only one the bot had given it.
      `INSERT OR IGNORE INTO comment_titles_given (source, conversation, title_key)
        SELECT c.source, o.thread, o.name_hash FROM discord_thread_origins o JOIN comments c ON c.key = o.key
        WHERE c.kind = 'comment' AND c.post = o.thread`,
      'DROP TABLE discord_thread_origins',
    ]);
  }
  if (yield* hasTable('discord_title_suggestions')) {
    yield* run([
      `INSERT OR IGNORE INTO comment_title_suggestions (id, post_id, attempt, suggestion, finished_at, outcome)
        SELECT id, post_id, attempt, suggestion, finished_at, outcome FROM discord_title_suggestions ORDER BY rowid`,
      'DROP TABLE discord_title_suggestions',
    ]);
  }
});

export const watchDatabaseMigrations: Migrations = {
  // Any of these tables may already be there, made by a version from before this file recorded its migrations.
  '1_watch_tables': Effect.gen(function* () {
    yield* run(TABLES);
    // A null assignment identifies a four-line footer already frozen by 0.31.10–0.31.21. Those rows are never filled in.
    if (!(yield* hasColumn({ table: 'comment_reply_durations', column: 'assignment' }))) yield* run(['ALTER TABLE comment_reply_durations ADD COLUMN assignment TEXT']);
    if (!(yield* hasColumn({ table: 'comment_settle_signals', column: 'resume_at' }))) yield* run(['ALTER TABLE comment_settle_signals ADD COLUMN resume_at REAL']);
    // From 0.31.36 to 0.33.0 a reply in a settled discussion kept a second signal to settle it again. `open` is kept only for signals from before 0.31.36.
    if (yield* hasColumn({ table: 'comment_settle_signals', column: 'again' })) {
      yield* run([
        'DELETE FROM comment_settle_notices WHERE signal IN (SELECT key FROM comment_settle_signals WHERE again = 1)',
        'DELETE FROM comment_settle_signals WHERE again = 1',
        'ALTER TABLE comment_settle_signals DROP COLUMN again',
      ]);
    }
    yield* makeOutdatedAgain;
    yield* run([
      "UPDATE comment_conversations SET assignment = 't3' WHERE assignment = 'off'",
      "UPDATE comment_conversations SET assignment = 'custom' WHERE assignment = 'harness'",
      // Since 0.16.0 a Doc has no comments from before: one no agent has replied to is queued, so one kept as from before is forgotten.
      "DELETE FROM comments WHERE found = 'before' AND source LIKE 'google-doc:%'",
      ...AROUND_TABLES,
    ]);
    yield* moveDiscordTitles;
  }),
  '2_reopened_discussions': Effect.gen(function* () {
    if (!(yield* hasColumn({ table: 'comment_settle_signals', column: 'reopened_by' }))) yield* run(['ALTER TABLE comment_settle_signals ADD COLUMN reopened_by TEXT']);
  }),
  '3_post_models': run(['CREATE TABLE IF NOT EXISTS comment_post_models (post_id TEXT PRIMARY KEY REFERENCES comment_posts (id), model TEXT)']),
};
