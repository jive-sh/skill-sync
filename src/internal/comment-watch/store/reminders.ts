import { APPROVAL_REMINDERS, NAMED_SLACK } from '../approval-reminders';
import { ACTIVE_POST } from './posts';
import { CURRENT_REDRAFT, REPORT_ALLOWED } from './redrafts';
import { inSettledDiscussion } from './settlements';

/** A receipt starts a wait. Only a new report, a delivered correction or another delivered reminder resets it. */
export const REMINDER_INTERVAL_SECONDS = 10 * 60;
export const REMINDER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS comment_thread_repairs (
    key TEXT PRIMARY KEY REFERENCES comments(key), original TEXT NOT NULL REFERENCES comment_deliveries(id), observed_at REAL NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS comment_reminders (
    delivery TEXT PRIMARY KEY REFERENCES comment_deliveries(id), key TEXT NOT NULL REFERENCES comments(key),
    sequence INTEGER NOT NULL, since REAL NOT NULL, cancelled_at REAL, UNIQUE(key, sequence))`,
  'CREATE INDEX IF NOT EXISTS comment_withdrawals_key ON comment_withdrawals(key)',
  'CREATE INDEX IF NOT EXISTS comments_latest_in_thread ON comments(source, ref, found)',
];

/** A later reminder has its own dispatch. Only the original delivery tells us whether the watch tracked this comment. */
export const LEGACY_COMMENT = `c.kind = 'comment'
  AND NOT EXISTS (SELECT 1 FROM comment_dispatches d WHERE d.delivery = c.delivery)
  AND NOT EXISTS (SELECT 1 FROM comment_draft_refusals f WHERE f.key = c.key)
  AND NOT EXISTS (SELECT 1 FROM comment_posts p JOIN comment_post_styles s ON s.id = p.id
    WHERE p.key = c.key AND s.verdict <> 'passes')`;

// After migration a legacy approval can have a named route but no corresponding
// run. Wait for Find to verify the vote and missing reply before asking for a report.
const UNANSWERED = `SELECT c.key, COALESCE(d.told_at, h.dispatched_at) AS since
  FROM comments c JOIN comment_deliveries d ON d.id = c.delivery
  LEFT JOIN comment_ambiguous_handoffs h ON h.delivery = d.id
  WHERE c.found = 'queued' AND COALESCE(d.told_at, h.dispatched_at) IS NOT NULL AND c.kind <> 'plan rejected'
    AND (c.kind <> 'plan approved' OR c.source NOT IN ('discord','slack') OR ${NAMED_SLACK})
    AND (c.source <> 'slack' OR c.kind <> 'plan approved' OR d.told_at IS NULL
      OR EXISTS (SELECT 1 FROM comment_runs r WHERE r.key = c.key)
      OR EXISTS (SELECT 1 FROM comment_thread_repairs repair WHERE repair.key = c.key))
    AND (EXISTS (SELECT 1 FROM comment_posts p JOIN comment_post_styles s ON s.id = p.id
      WHERE p.key = c.key AND s.verdict <> 'passes' AND ${CURRENT_REDRAFT})
      OR NOT EXISTS (SELECT 1 FROM comment_posts post WHERE post.key = c.key AND post.purpose IN ('reply','edit')
      AND (post.posted_post IS NOT NULL OR (${ACTIVE_POST}) OR (post.refused IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM comment_post_styles style WHERE style.id = post.id AND style.verdict = 'not posted')))))`;

/**
 * The same query drives discovery, the transactional enqueue and the check immediately before Tell. An active draft
 * belongs to Post reply. A rejected one belongs to Deliver until it tells the agent. After that, silence is retryable
 * even on older databases where no draft file or experiment run survives. Nothing in a settled discussion waits: no reply
 * of an agent's is posted there.
 */
export const WAITING = `WITH candidates AS (${UNANSWERED} UNION ALL ${APPROVAL_REMINDERS})
  SELECT c.key, c.source, c.target_key, c.delivery AS original, request.since AS reported,
    MAX(request.since,
      COALESCE((SELECT MAX(MAX(s.checked_at, COALESCE(d.told_at,0))) FROM comment_posts p
        JOIN comment_post_styles s ON s.id = p.id LEFT JOIN comment_deliveries d ON d.id = s.delivery
        WHERE p.key = c.key AND s.verdict <> 'passes'),0),
      COALESCE((SELECT MAX(d.told_at) FROM comment_reminders r JOIN comment_deliveries d ON d.id = r.delivery
        WHERE r.key = c.key AND r.cancelled_at IS NULL),0)) AS since
  FROM candidates request JOIN comments c ON c.key = request.key
  WHERE ${REPORT_ALLOWED} AND NOT ${inSettledDiscussion('c.key')}
    AND (SELECT n.kind FROM comments n WHERE n.source = c.source AND n.ref = c.ref AND n.found = 'queued'
      ORDER BY n.rowid DESC LIMIT 1) <> 'plan rejected'
    AND NOT EXISTS (SELECT 1 FROM comment_posts p JOIN comment_post_styles s ON s.id = p.id
      LEFT JOIN comment_deliveries d ON d.id = s.delivery
      WHERE p.key = c.key AND s.verdict = 'sent back' AND d.told_at IS NULL AND ${CURRENT_REDRAFT})`;

// A refusal is a confirmed response. Ask for a correction as soon as Tell commits it.
// A later delivered reminder consumes the refusal even if the clock has not advanced.
const REFUSED = `EXISTS (SELECT 1 FROM comment_draft_refusals f JOIN comment_deliveries d ON d.id = f.delivery
  WHERE f.key = waiting.key AND d.told_at = waiting.since
    AND NOT EXISTS (SELECT 1 FROM comment_reminders r JOIN comment_deliveries later ON later.id = r.delivery
      WHERE r.key = f.key AND r.cancelled_at IS NULL AND later.told_at IS NOT NULL AND later.rowid > d.rowid))`;

/** No second request while Deliver is retrying a lost receipt for the first. */
export const DUE_REMINDERS = `SELECT * FROM (${WAITING}) waiting
  WHERE (since + ${REMINDER_INTERVAL_SECONDS} <= ?1 OR ${REFUSED} OR EXISTS (
    SELECT 1 FROM comment_thread_repairs repair WHERE repair.key = waiting.key AND repair.original = waiting.original
      AND NOT EXISTS (SELECT 1 FROM comment_reminders m WHERE m.key = waiting.key AND m.cancelled_at IS NULL)
  )) AND NOT EXISTS (
    SELECT 1 FROM comment_reminders r JOIN comment_deliveries d ON d.id = r.delivery
    WHERE r.key = waiting.key AND r.cancelled_at IS NULL AND d.told_at IS NULL)`;

export const OBSOLETE_REMINDER = `UPDATE comment_reminders AS r SET cancelled_at = ?2
  WHERE delivery = ?1 AND cancelled_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM (${WAITING}) waiting WHERE waiting.key = r.key AND waiting.since = r.since)
    AND NOT EXISTS (SELECT 1 FROM comment_deliveries d WHERE d.id = r.delivery AND d.told_at IS NOT NULL)
  RETURNING key`;

/** Three reminders actually delivered since the last response. Cancelled deliveries and older worker turns do not count. */
export const DELAYED = `SELECT waiting.key FROM (${WAITING}) waiting WHERE waiting.key = ?1
  AND NOT EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = waiting.key AND p.purpose IN ('reply','edit') AND p.posted_post IS NOT NULL)
  AND (SELECT COUNT(*) FROM comment_reminders r JOIN comment_deliveries d ON d.id = r.delivery
    WHERE r.key = waiting.key AND r.cancelled_at IS NULL AND d.told_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM comment_draft_refusals f WHERE f.delivery = r.delivery)
      AND r.since >= waiting.reported AND NOT EXISTS (SELECT 1 FROM comment_post_styles s JOIN comment_posts p ON p.id = s.id
        WHERE p.key = waiting.key AND s.checked_at > r.since)) >= 3`;

export const REMINDER_DETAIL = `SELECT due.*,
    (SELECT COALESCE(MAX(r.sequence),0) + 1 FROM comment_reminders r WHERE r.key = due.key) AS sequence,
    (SELECT k.kind FROM comment_posts p JOIN comment_post_styles s ON s.id = p.id JOIN comment_reply_kinds k ON k.id = p.id
      WHERE p.key = c.key AND s.verdict <> 'passes' AND ${CURRENT_REDRAFT} ORDER BY s.rowid DESC LIMIT 1) AS correction,
    (SELECT s.reasons FROM comment_posts p JOIN comment_post_styles s ON s.id = p.id
      WHERE p.key = c.key AND s.verdict <> 'passes' AND ${CURRENT_REDRAFT} ORDER BY s.rowid DESC LIMIT 1) AS reasons,
    (SELECT reason FROM comment_draft_refusals f WHERE f.key = c.key ORDER BY f.rowid DESC LIMIT 1) AS refusal
  FROM (${DUE_REMINDERS}) due JOIN comments c ON c.key = due.key WHERE due.key = ?2`;

export interface Reminder {
  readonly key: string; readonly original: string; readonly target_key: string; readonly since: number;
  readonly sequence: number; readonly correction: string | null; readonly reasons: string | null; readonly refusal: string | null;
}
