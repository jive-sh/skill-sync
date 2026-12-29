/**
 * THE WATCH'S TABLES as its queries read and write them, each column with its Effect schema. The tables themselves are made
 * by `../watch-database-migrations.ts`. The short names after them are the aliases the shared conditions are written on
 * (`posts.ts`, `redrafts.ts`, `reminders.ts`): a query that uses a condition gives its tables the same aliases.
 */
import { pipe, Schema } from 'effect';
import { Column, PrimaryKey, Query, Table, Type, Unique } from 'effect-qb';
import { Assignment } from '../dispatch/experiment';
import { HeldImage } from '../images';
import { EventKind, Target } from '../source/interface';
import { KeptPlace } from '../watching';
import { WorkerState } from '../worker';

const Strings = Schema.Array(Schema.String);
/** A text column that holds only what its schema allows. */
const oneOf = <S extends Schema.Top>(schema: S) => Column.custom(schema, Type.text());
/** SQLite numbers each row in the order it was inserted. Never written. */
const rowid = () => Column.int().pipe(Column.generated(Query.literal(0)));

export const sources = Table.make('comment_sources', {
  source: Column.text().pipe(Column.primaryKey),
  cursor: Column.text().pipe(Column.nullable),
  read_at: Column.real().pipe(Column.nullable),
  failing_since: Column.real().pipe(Column.nullable),
  failure: Column.text().pipe(Column.nullable),
  watched: Column.json(Schema.Array(KeptPlace)).pipe(Column.nullable),
});

export const comments = Table.make('comments', {
  key: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  source: Column.text(),
  found: oneOf(Schema.Literals(['queued', 'before', 'agent', 'settled'])),
  kind: oneOf(EventKind),
  post: Column.text(),
  target_key: Column.text(),
  target: Column.json(Target),
  ref: Column.text(),
  url: Column.text(),
  opening: Column.text().pipe(Column.nullable),
  acknowledgement_line: Column.text().pipe(Column.nullable),
  found_at: Column.real(),
  delivery: Column.text().pipe(Column.nullable),
});

export const deliveries = Table.make('comment_deliveries', {
  id: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  target_key: Column.text(),
  target: Column.json(Target),
  prepared_at: Column.real(),
  told_at: Column.real().pipe(Column.nullable),
});

export const withdrawals = pipe(Table.make('comment_withdrawals', {
  delivery: Column.text(),
  key: Column.text(),
  whole: Column.boolean(),
  withdrawn_at: Column.real(),
}), (t) => PrimaryKey.make(t, [t.delivery, t.key]));

export const posts = Table.make('comment_posts', {
  id: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  key: Column.text(),
  // 'edit': a "Done in" from before 0.15.0, which edited the acknowledgement.
  purpose: oneOf(Schema.Literals(['reply', 'acknowledgement', 'progress', 'delay', 'settled', 'edit'])),
  added_at: Column.real(),
  posting_at: Column.real().pipe(Column.nullable),
  there_before: Column.json(Strings).pipe(Column.nullable),
  posted_at: Column.real().pipe(Column.nullable),
  posted_post: Column.text().pipe(Column.nullable),
  posted_url: Column.text().pipe(Column.nullable),
  refused: Column.text().pipe(Column.nullable),
});

/** What Check style decided of each reply; `delivery`, for one sent back, is the delivery that told its drafting thread. */
export const styles = Table.make('comment_post_styles', {
  id: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  verdict: oneOf(Schema.Literals(['passes', 'sent back', 'not posted'])),
  reasons: Column.json(Strings),
  checked_at: Column.real(),
  delivery: Column.text().pipe(Column.nullable),
});

/**
 * The model an agent's words named in their last line, which their footer shows; null where they named none, and Check style
 * sends them back. Words handed over before 0.51.0 have no row: they are not asked for one, and their footer has no Model line.
 */
export const postModels = Table.make('comment_post_models', {
  post_id: Column.text().pipe(Column.primaryKey),
  model: Column.text().pipe(Column.nullable),
});

/** A message gets one reply of each kind. A reply kept before 0.31.3 has no kind and limits none. */
export const replyKinds = Table.make('comment_reply_kinds', {
  id: Column.text().pipe(Column.primaryKey),
  kind: oneOf(Schema.Literals(['answer', 'plan', 'addendum'])),
});

/** The link to the plan pending when a comment was found. An addendum can still name it after the request file is gone. */
export const pendingPlans = Table.make('comment_pending_plans', { key: Column.text().pipe(Column.primaryKey), plan_url: Column.text() });

export const receiptAttempts = pipe(Table.make('comment_receipt_attempts', {
  source: Column.text(), thread: Column.text(), retry_at: Column.real(),
}), (t) => PrimaryKey.make(t, [t.source, t.thread]));

export const notices = Table.make('comment_notices', { id: Column.text().pipe(Column.primaryKey), processed: Column.real() });

export const discovery = Table.make('comment_discovery', {
  key: Column.text().pipe(Column.primaryKey), platform: Column.text(), fallback: Column.boolean(),
});

const read = { key: Column.text().pipe(Column.primaryKey), message_at: Column.real(), eyes_at: Column.real() };
export const earlyReads = Table.make('comment_early_reads', read);
export const reads = Table.make('comment_reads', read);

export const dispatches = Table.make('comment_dispatches', {
  delivery: Column.text().pipe(Column.primaryKey), rowid: rowid(), dispatched_at: Column.real(),
});

export const replyTimes = Table.make('comment_reply_times', {
  id: Column.text().pipe(Column.primaryKey), delivery: Column.text(), read_key: Column.text().pipe(Column.nullable), sending_at: Column.real(),
});

/** The parts of a reply's time, in seconds. A null assignment identifies a four-line footer already frozen by 0.31.10–0.31.21. */
export const replyDurations = Table.make('comment_reply_durations', {
  id: Column.text().pipe(Column.primaryKey),
  read: Column.real().pipe(Column.nullable),
  waiting: Column.real(),
  agentic: Column.real(),
  posting: Column.real(),
  total: Column.real(),
  assignment: oneOf(Assignment).pipe(Column.nullable),
});

export const replyParts = pipe(Table.make('comment_reply_parts', {
  id: Column.text(), part: Column.int(), post: Column.text(), url: Column.text(),
}), (t) => PrimaryKey.make(t, [t.id, t.part]));

/** Each worker a parent reported for an approved plan, on Discord and Slack alike. */
export const attempts = pipe(Table.make('discord_attempts', {
  key: Column.text(),
  attempt: Column.int(),
  owner: Column.text(),
  task: Column.text().pipe(Column.unique),
  node: Column.text(),
  provider: Column.text(),
  thread: Column.text(),
  run: Column.text().pipe(Column.unique),
  state: oneOf(WorkerState),
  claimed_at: Column.real().pipe(Column.nullable),
  reported_at: Column.real(),
  commit_url: Column.text().pipe(Column.nullable),
  evidence: Column.text().pipe(Column.nullable),
  verified_post: Column.text().pipe(Column.nullable),
}), (t) => PrimaryKey.make(t, [t.key, t.attempt]));

/** What each update on an approved plan's work covers: the check-in request of its hour, or the worker run a Blocked post ended. */
export const updates = Table.make('comment_updates', {
  id: Column.text().pipe(Column.primaryKey),
  kind: oneOf(Schema.Literals(['check-in', 'no update', 'blocked'])),
  covers: Column.text(),
});

export const repairs = Table.make('comment_thread_repairs', {
  key: Column.text().pipe(Column.primaryKey), original: Column.text(), observed_at: Column.real(),
});

export const reminders = Table.make('comment_reminders', {
  delivery: Column.text().pipe(Column.primaryKey),
  key: Column.text(),
  sequence: Column.int(),
  since: Column.real(),
  cancelled_at: Column.real().pipe(Column.nullable),
});

export const conversations = Table.make('comment_conversations', {
  conversation: Column.text().pipe(Column.primaryKey),
  assignment: oneOf(Assignment),
  session: Column.text().pipe(Column.unique),
});

export const routes = Table.make('comment_routes', { key: Column.text().pipe(Column.primaryKey), conversation: Column.text() });

export const runs = pipe(Table.make('comment_runs', {
  delivery: Column.text(),
  key: Column.text(),
  answered: Column.real().pipe(Column.nullable),
  stalled: Column.real().pipe(Column.nullable),
  measured: Column.real().pipe(Column.nullable),
  finished_measurement: Column.real().pipe(Column.nullable),
}), (t) => PrimaryKey.make(t, [t.delivery, t.key]));

export const draftRefusals = Table.make('comment_draft_refusals', {
  delivery: Column.text().pipe(Column.primaryKey), rowid: rowid(), key: Column.text(), reason: Column.text(),
});

/** An old router webhook with no receipt, which may still have executed. */
export const ambiguousHandoffs = Table.make('comment_ambiguous_handoffs', {
  delivery: Column.text().pipe(Column.primaryKey), dispatched_at: Column.real(),
});

export const signals = Table.make('comment_settle_signals', {
  key: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  source: Column.text(),
  discussion: Column.text(),
  conversation: Column.text(),
  ref: Column.text(),
  target: Column.json(Target),
  url: Column.text(),
  said: Column.text(),
  found_at: Column.real(),
  finished_at: Column.real().pipe(Column.nullable),
  outcome: Column.text().pipe(Column.nullable),
  settled: Column.boolean().pipe(Column.default(Query.literal(false))),
  resume_at: Column.real().pipe(Column.nullable),
  /** The key of the request that opened its discussion again. */
  reopened_by: Column.text().pipe(Column.nullable),
});

export const settlementNotices = pipe(Table.make('comment_settle_notices', {
  signal: Column.text(),
  notice: oneOf(Schema.Literals(['resolving', 'missing permission'])),
  there_before: Column.json(Strings).pipe(Column.nullable),
  tried_at: Column.real().pipe(Column.nullable),
  post: Column.text().pipe(Column.nullable),
  url: Column.text().pipe(Column.nullable),
  refused: Column.text().pipe(Column.nullable),
}), (t) => PrimaryKey.make(t, [t.signal, t.notice]));

/** The conversation each event is in. Events found before 0.31.10 have none here. */
export const eventConversations = Table.make('comment_event_conversations', {
  key: Column.text().pipe(Column.primaryKey), source: Column.text(), conversation: Column.text(),
});

/** Each request for an approved plan's hourly check-in, and how it was closed. */
export const progressRequests = Table.make('comment_progress_requests', {
  id: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  key: Column.text(),
  attempt: Column.int(),
  asked_at: Column.real(),
  delivery: Column.text().pipe(Column.nullable),
  closed_at: Column.real().pipe(Column.nullable),
  outcome: oneOf(Schema.Literals(['reported', 'fallback', 'work ended', 'not watched'])).pipe(Column.nullable),
  post: Column.text().pipe(Column.nullable),
});

/** The reports that already said running when check-ins began: their turn may have ended long before. */
export const inheritedReports = Table.make('comment_progress_inherited', {
  key: Column.text(), attempt: Column.int(), reported_at: Column.real(),
});

export const recoveries = pipe(Table.make('comment_approval_recoveries', {
  key: Column.text(), attempt: Column.int(), delivery: Column.text().pipe(Column.unique),
}), (t) => PrimaryKey.make(t, [t.key, t.attempt]));

export const titleOverflows = Table.make('comment_title_overflows', { post_id: Column.text().pipe(Column.primaryKey), words: Column.int() });

/** The conversation an event was found in, with a fingerprint of the title it had then. */
export const conversationTitles = Table.make('comment_conversation_titles', {
  key: Column.text().pipe(Column.primaryKey), conversation: Column.text(), title_key: Column.text(),
});

export const titleSuggestions = pipe(Table.make('comment_title_suggestions', {
  id: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  post_id: Column.text(),
  attempt: Column.int(),
  suggestion: Column.text(),
  finished_at: Column.real().pipe(Column.nullable),
  outcome: Column.text().pipe(Column.nullable),
}), (t) => Unique.make(t, [t.post_id, t.attempt]));

/** The last title the watch gave each conversation, the only one it may replace. */
export const titlesGiven = pipe(Table.make('comment_titles_given', {
  source: Column.text(), conversation: Column.text(), title_key: Column.text(),
}), (t) => PrimaryKey.make(t, [t.source, t.conversation]));

export const images = Table.make('comment_images', {
  id: Column.text().pipe(Column.primaryKey), folder: Column.text(), pending: Column.json(Schema.Array(HeldImage)).pipe(Column.nullable),
});

export const uploads = pipe(Table.make('comment_uploads', {
  id: Column.text(), slot: Column.int(), remote: Column.text(), name: Column.text(), digest: Column.text(),
}), (t) => PrimaryKey.make(t, [t.id, t.slot]));

/** `lesson`: for a plan refinement, whether Find lesson found one. `item`: the intake item it was handed over as. */
export const feedback = Table.make('comment_feedback', {
  key: Column.text().pipe(Column.primaryKey),
  rowid: rowid(),
  kind: oneOf(Schema.Literals(['explicit', 'plan refinement'])),
  found_at: Column.real(),
  lesson: oneOf(Schema.Literals(['found', 'none'])).pipe(Column.nullable),
  item: Column.text().pipe(Column.nullable),
  finished_at: Column.real().pipe(Column.nullable),
  outcome: Column.text().pipe(Column.nullable),
});

/** The comment, and the post, a shared condition is about. */
export const c = Table.alias(comments, 'c');
export const p = Table.alias(posts, 'p');
