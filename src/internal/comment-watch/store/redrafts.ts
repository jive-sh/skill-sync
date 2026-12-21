import { NAMED_SLACK } from '../approval-reminders';
import { AT_WORK } from '../worker';

/** Only the original misrouted delivery remains withdrawn after Find requests
 * a report. A later withdrawal still stops reminders and draft corrections. */
export const REPORT_ALLOWED = `NOT EXISTS (SELECT 1 FROM comment_withdrawals w WHERE w.key = c.key
  AND NOT EXISTS (SELECT 1 FROM comment_thread_repairs repair WHERE repair.key = c.key AND repair.original = w.delivery))`;

/**
 * A correction replaces one kind of reply. An answer and a plan can both be due on the same comment. A reaction or
 * approval gets just one reply, as did comments from releases that did not record kinds. Row order breaks ties between
 * drafts handed over in the same second. Even a correction still waiting for Check style owns its next turn.
 */
const LATEST_REPLY = `NOT EXISTS (
  SELECT 1 FROM comment_posts newer
  LEFT JOIN comment_reply_kinds original ON original.id = p.id
  LEFT JOIN comment_reply_kinds correction ON correction.id = newer.id
  WHERE newer.key = p.key AND newer.rowid > p.rowid AND newer.purpose = 'reply'
    AND (c.kind IN ('reaction', 'plan approved') OR original.kind IS NULL OR correction.kind = original.kind))`;

/**
 * A check-in can only correct the latest request, while its worker is still working. A Blocked report belongs to the
 * run that ended, and a verified result supersedes it. Reopening the worker starts a new turn.
 */
const CURRENT_UPDATE = `EXISTS (
  SELECT 1 FROM comment_updates u JOIN discord_attempts a ON a.key = p.key
  WHERE u.id = p.id AND a.attempt = (SELECT MAX(b.attempt) FROM discord_attempts b WHERE b.key = p.key)
    AND NOT EXISTS (SELECT 1 FROM comment_updates other JOIN comment_posts newer ON newer.id = other.id
      WHERE other.covers = u.covers AND newer.key = p.key AND newer.rowid > p.rowid)
    AND a.verified_post IS NULL AND (
      (u.kind = 'check-in' AND a.state IN (${AT_WORK.map((state) => `'${state}'`).join(', ')})
        AND u.covers = (SELECT q.id FROM comment_progress_requests q WHERE q.key = p.key
          ORDER BY q.asked_at DESC, q.rowid DESC LIMIT 1))
      OR (u.kind = 'blocked' AND a.state = 'completed' AND u.covers = a.run)))`;

/**
 * Whether a failed draft still needs a correction. The caller chooses the verdict and delivery state. Earlier releases
 * stored a final style failure as a refusal, so a reminder can still carry its reasons. Aliases: comments c, comment_posts p.
 */
export const CURRENT_REDRAFT = `(p.posted_at IS NULL AND c.kind <> 'plan rejected'
  AND (p.refused IS NULL OR EXISTS (SELECT 1 FROM comment_post_styles legacy WHERE legacy.id = p.id AND legacy.verdict = 'not posted'))
  AND ${REPORT_ALLOWED}
  AND ((p.purpose = 'reply' AND ${LATEST_REPLY}
      AND (c.kind <> 'plan approved' OR c.source NOT IN ('discord', 'slack')
        OR ${NAMED_SLACK}
        OR p.id IS (SELECT a.verified_post FROM discord_attempts a WHERE a.key = p.key ORDER BY a.attempt DESC LIMIT 1)))
    OR (p.purpose = 'progress' AND ${CURRENT_UPDATE})))`;
