import { pipe } from 'effect';
import { Function, Query, Table } from 'effect-qb';
import { NAMED_SLACK } from '../approval-reminders';
import { AT_WORK } from '../worker';
import { attempts, c, p, posts, progressRequests, repairs, replyKinds, styles, updates, withdrawals } from './tables';

const w = Table.alias(withdrawals, 'w');
const repair = Table.alias(repairs, 'repair');

/** Only the original misrouted delivery remains withdrawn after Find requests
 * a report. A later withdrawal still stops reminders and draft corrections. */
export const REPORT_ALLOWED = Query.not(Query.exists(pipe(
  Query.select({ value: w.key }), Query.from(w),
  Query.where(Query.and(Query.eq(w.key, c.key), Query.not(Query.exists(pipe(
    Query.select({ value: repair.key }), Query.from(repair), Query.where(Query.and(Query.eq(repair.key, c.key), Query.eq(repair.original, w.delivery))),
  ))))),
)));

const newer = Table.alias(posts, 'newer');
const original = Table.alias(replyKinds, 'original');
const correction = Table.alias(replyKinds, 'correction');

/**
 * A correction replaces one kind of reply. An answer and a plan can both be due on the same comment. A reaction or
 * approval gets just one reply, as did comments from releases that did not record kinds. Row order breaks ties between
 * drafts handed over in the same second. Even a correction still waiting for Check style owns its next turn.
 */
const LATEST_REPLY = Query.not(Query.exists(pipe(
  Query.select({ value: newer.id }), Query.from(newer),
  Query.leftJoin(original, Query.eq(original.id, p.id)),
  Query.leftJoin(correction, Query.eq(correction.id, newer.id)),
  Query.where(Query.and(
    Query.eq(newer.key, p.key), Query.gt(newer.rowid, p.rowid), Query.eq(newer.purpose, 'reply'),
    Query.or(Query.in(c.kind, 'reaction', 'plan approved'), Query.isNull(original.kind), Query.eq(correction.kind, original.kind)),
  )),
)));

const u = Table.alias(updates, 'u');
const a = Table.alias(attempts, 'a');
const b = Table.alias(attempts, 'b');
const other = Table.alias(updates, 'other');
const q = Table.alias(progressRequests, 'q');

/**
 * A check-in can only correct the latest request, while its worker is still working. A Blocked report belongs to the
 * run that ended, and a verified result supersedes it. Reopening the worker starts a new turn.
 */
const CURRENT_UPDATE = Query.exists(pipe(
  Query.select({ value: u.id }), Query.from(u), Query.innerJoin(a, Query.eq(a.key, p.key)),
  Query.where(Query.and(
    Query.eq(u.id, p.id),
    Query.eq(a.attempt, Query.scalar(pipe(Query.select({ value: Function.max(b.attempt) }), Query.from(b), Query.where(Query.eq(b.key, p.key))))),
    Query.not(Query.exists(pipe(
      Query.select({ value: other.id }), Query.from(other), Query.innerJoin(newer, Query.eq(newer.id, other.id)),
      Query.where(Query.and(Query.eq(other.covers, u.covers), Query.eq(newer.key, p.key), Query.gt(newer.rowid, p.rowid))),
    ))),
    Query.isNull(a.verified_post),
    Query.or(
      Query.and(Query.eq(u.kind, 'check-in'), Query.in(a.state, ...AT_WORK), Query.eq(u.covers, Query.scalar(pipe(
        Query.select({ value: q.id }), Query.from(q), Query.where(Query.eq(q.key, p.key)),
        Query.orderBy(q.asked_at, 'desc'), Query.orderBy(q.rowid, 'desc'), Query.limit(1),
      )))),
      Query.and(Query.eq(u.kind, 'blocked'), Query.eq(a.state, 'completed'), Query.eq(u.covers, a.run)),
    ),
  )),
));

const legacy = Table.alias(styles, 'legacy');
const latest = Table.alias(attempts, 'latest');

/**
 * Whether a failed draft still needs a correction. The caller chooses the verdict and delivery state. Earlier releases
 * stored a final style failure as a refusal, so a reminder can still carry its reasons. It is about the comment `c` and its post `p`.
 */
export const CURRENT_REDRAFT = Query.and(
  Query.isNull(p.posted_at), Query.neq(c.kind, 'plan rejected'),
  Query.or(Query.isNull(p.refused), Query.exists(pipe(
    Query.select({ value: legacy.id }), Query.from(legacy), Query.where(Query.and(Query.eq(legacy.id, p.id), Query.eq(legacy.verdict, 'not posted'))),
  ))),
  REPORT_ALLOWED,
  Query.or(
    Query.and(Query.eq(p.purpose, 'reply'), LATEST_REPLY, Query.or(
      Query.neq(c.kind, 'plan approved'), Query.notIn(c.source, 'discord', 'slack'), NAMED_SLACK,
      Query.isNotDistinctFrom(p.id, Query.scalar(pipe(
        Query.select({ value: latest.verified_post }), Query.from(latest), Query.where(Query.eq(latest.key, p.key)),
        Query.orderBy(latest.attempt, 'desc'), Query.limit(1),
      ))),
    )),
    Query.and(Query.eq(p.purpose, 'progress'), CURRENT_UPDATE),
  ),
);
