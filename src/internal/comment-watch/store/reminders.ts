import { pipe } from 'effect';
import { Function, Query, Table } from 'effect-qb';
import { APPROVAL_REMINDERS, NAMED_SLACK } from '../approval-reminders';
import { ACTIVE_POST, post } from './posts';
import { CURRENT_REDRAFT, REPORT_ALLOWED } from './redrafts';
import { IN_SETTLED_DISCUSSION } from './settlements';
import {
  ambiguousHandoffs, c, comments, deliveries, dispatches, draftRefusals, p, reminders, repairs, replyKinds, runs, styles,
} from './tables';

/** A receipt starts a wait. Only a new report, a delivered correction or another delivered reminder resets it. */
export const REMINDER_INTERVAL_SECONDS = 10 * 60;

const d = Table.alias(deliveries, 'd');
const h = Table.alias(ambiguousHandoffs, 'h');
const sent = Table.alias(dispatches, 'sent');
const f = Table.alias(draftRefusals, 'f');
const style = Table.alias(styles, 'style');
const kind = Table.alias(replyKinds, 'kind');
const repair = Table.alias(repairs, 'repair');
const run = Table.alias(runs, 'run');
const m = Table.alias(reminders, 'm');
const later = Table.alias(deliveries, 'later');
const n = Table.alias(comments, 'n');

/** A later reminder has its own dispatch. Only the original delivery tells us whether the watch tracked the comment `c`. */
export const LEGACY_COMMENT = Query.and(
  Query.eq(c.kind, 'comment'),
  Query.not(Query.exists(pipe(Query.select({ value: sent.delivery }), Query.from(sent), Query.where(Query.eq(sent.delivery, c.delivery))))),
  Query.not(Query.exists(pipe(Query.select({ value: f.delivery }), Query.from(f), Query.where(Query.eq(f.key, c.key))))),
  Query.not(Query.exists(pipe(
    Query.select({ value: p.id }), Query.from(p), Query.innerJoin(style, Query.eq(style.id, p.id)),
    Query.where(Query.and(Query.eq(p.key, c.key), Query.neq(style.verdict, 'passes'))),
  ))),
);

/** A comment's draft that failed Check style and still needs a correction. */
const TO_CORRECT = Query.and(Query.eq(p.key, c.key), Query.neq(style.verdict, 'passes'), CURRENT_REDRAFT);

// After migration a legacy approval can have a named route but no corresponding
// run. Wait for Find to verify the vote and missing reply before asking for a report.
const UNANSWERED = pipe(
  Query.select({ key: c.key, since: Function.coalesce(d.told_at, h.dispatched_at) }),
  Query.from(c), Query.innerJoin(d, Query.eq(d.id, c.delivery)), Query.leftJoin(h, Query.eq(h.delivery, d.id)),
  Query.where(Query.and(
    Query.eq(c.found, 'queued'), Query.isNotNull(Function.coalesce(d.told_at, h.dispatched_at)), Query.neq(c.kind, 'plan rejected'),
    Query.or(Query.neq(c.kind, 'plan approved'), Query.notIn(c.source, 'discord', 'slack'), NAMED_SLACK),
    Query.or(
      Query.neq(c.source, 'slack'), Query.neq(c.kind, 'plan approved'), Query.isNull(d.told_at),
      Query.exists(pipe(Query.select({ value: run.key }), Query.from(run), Query.where(Query.eq(run.key, c.key)))),
      Query.exists(pipe(Query.select({ value: repair.key }), Query.from(repair), Query.where(Query.eq(repair.key, c.key)))),
    ),
    Query.or(
      Query.exists(pipe(Query.select({ value: p.id }), Query.from(p), Query.innerJoin(style, Query.eq(style.id, p.id)), Query.where(TO_CORRECT))),
      Query.not(Query.exists(pipe(
        Query.select({ value: post.id }), Query.from(post),
        Query.where(Query.and(
          Query.eq(post.key, c.key), Query.in(post.purpose, 'reply', 'edit'),
          Query.or(
            Query.isNotNull(post.posted_post), ACTIVE_POST,
            Query.and(Query.isNotNull(post.refused), Query.not(Query.exists(pipe(
              Query.select({ value: style.id }), Query.from(style), Query.where(Query.and(Query.eq(style.id, post.id), Query.eq(style.verdict, 'not posted'))),
            )))),
          ),
        )),
      ))),
    ),
  )),
);

const unanswered = Query.as(UNANSWERED, 'silent');
const approved = Query.as(APPROVAL_REMINDERS, 'silent');
const request = Query.as(Query.unionAll(
  pipe(Query.select({ key: unanswered.key, since: unanswered.since }), Query.from(unanswered)),
  pipe(Query.select({ key: approved.key, since: approved.since }), Query.from(approved)),
), 'request');
const toldAt = Function.coalesce(d.told_at, 0);

/** Each request that waits, with when it was reported and the last time a draft for it was sent back or a reminder of it reached its agent. */
const heard = Query.as(pipe(
  Query.select({
    key: c.key, source: c.source, target_key: c.target_key, original: c.delivery, reported: Function.coalesce(request.since, 0),
    judged: Function.coalesce(Query.scalar(pipe(
      Query.select({ at: Function.max(Query.case().when(Query.gt(style.checked_at, toldAt), style.checked_at).else(toldAt)) }),
      Query.from(style), Query.innerJoin(p, Query.eq(p.id, style.id)), Query.leftJoin(d, Query.eq(d.id, style.delivery)),
      Query.where(Query.and(Query.eq(p.key, c.key), Query.neq(style.verdict, 'passes'))),
    )), 0),
    reminded: Function.coalesce(Query.scalar(pipe(
      Query.select({ at: Function.max(d.told_at) }), Query.from(d), Query.innerJoin(m, Query.eq(m.delivery, d.id)),
      Query.where(Query.and(Query.eq(m.key, c.key), Query.isNull(m.cancelled_at))),
    )), 0),
  }),
  Query.from(request), Query.innerJoin(c, Query.eq(c.key, request.key)),
  Query.where(Query.and(
    REPORT_ALLOWED, Query.not(IN_SETTLED_DISCUSSION),
    Query.neq(Query.scalar(pipe(
      Query.select({ kind: n.kind }), Query.from(n), Query.where(Query.and(Query.eq(n.source, c.source), Query.eq(n.ref, c.ref), Query.eq(n.found, 'queued'))),
      Query.orderBy(n.rowid, 'desc'), Query.limit(1),
    )), 'plan rejected'),
    // An untracked comment can be answered outside `skill-sync reply`. A newer request told later in its conversation carried it along.
    Query.not(Query.and(LEGACY_COMMENT, Query.exists(pipe(
      Query.select({ value: n.key }), Query.from(n), Query.innerJoin(later, Query.eq(later.id, n.delivery)),
      Query.where(Query.and(
        Query.eq(n.source, c.source), Query.eq(n.ref, c.ref), Query.gt(n.rowid, c.rowid), Query.neq(later.id, c.delivery), Query.isNotNull(later.told_at),
      )),
    )))),
    Query.not(Query.exists(pipe(
      Query.select({ value: p.id }), Query.from(p), Query.innerJoin(style, Query.eq(style.id, p.id)), Query.leftJoin(d, Query.eq(d.id, style.delivery)),
      Query.where(Query.and(TO_CORRECT, Query.eq(style.verdict, 'sent back'), Query.isNull(d.told_at))),
    ))),
  )),
), 'heard');

/**
 * The same query drives discovery, the transactional enqueue and the check immediately before Tell. An active draft
 * belongs to Post reply. A rejected one belongs to Deliver until it tells the agent. After that, silence is retryable
 * even on older databases where no draft file or experiment run survives. Nothing in a settled discussion waits: no reply
 * of an agent's is posted there.
 */
export const waiting = Query.as(pipe(
  Query.select({
    key: heard.key, source: heard.source, target_key: heard.target_key, original: heard.original, reported: heard.reported,
    since: Query.case()
      .when(Query.and(Query.gte(heard.reported, heard.judged), Query.gte(heard.reported, heard.reminded)), heard.reported)
      .when(Query.gte(heard.judged, heard.reminded), heard.judged)
      .else(heard.reminded),
  }),
  Query.from(heard),
), 'waiting');

// A refusal is a confirmed response. Ask for a correction as soon as Tell commits it.
// A later delivered reminder consumes the refusal even if the clock has not advanced.
const REFUSED = Query.exists(pipe(
  Query.select({ value: f.delivery }), Query.from(f), Query.innerJoin(d, Query.eq(d.id, f.delivery)),
  Query.where(Query.and(
    Query.eq(f.key, waiting.key), Query.eq(d.told_at, waiting.since),
    Query.not(Query.exists(pipe(
      Query.select({ value: m.delivery }), Query.from(m), Query.innerJoin(later, Query.eq(later.id, m.delivery)),
      Query.where(Query.and(Query.eq(m.key, f.key), Query.isNull(m.cancelled_at), Query.isNotNull(later.told_at), Query.gt(later.rowid, d.rowid))),
    ))),
  )),
));

/** Whether what `waiting` waits for is to be asked for now. No second request while Deliver is retrying a lost receipt for the first. */
export const dueAt = (now: number) => Query.and(
  Query.or(
    Query.lte(waiting.since, now - REMINDER_INTERVAL_SECONDS), REFUSED,
    Query.exists(pipe(
      Query.select({ value: repair.key }), Query.from(repair),
      Query.where(Query.and(
        Query.eq(repair.key, waiting.key), Query.eq(repair.original, waiting.original),
        Query.not(Query.exists(pipe(Query.select({ value: m.delivery }), Query.from(m), Query.where(Query.and(Query.eq(m.key, waiting.key), Query.isNull(m.cancelled_at)))))),
      )),
    )),
  ),
  Query.not(Query.exists(pipe(
    Query.select({ value: m.delivery }), Query.from(m), Query.innerJoin(d, Query.eq(d.id, m.delivery)),
    Query.where(Query.and(Query.eq(m.key, waiting.key), Query.isNull(m.cancelled_at), Query.isNull(d.told_at))),
  ))),
);

/** Cancels a reminder that has not reached its agent, where what it reminds of no longer waits since the same time. */
export const cancelObsolete = ({ id, now }: { readonly id: string; readonly now: number }) => pipe(
  Query.update(reminders, { cancelled_at: now }),
  Query.where(Query.and(
    Query.eq(reminders.delivery, id), Query.isNull(reminders.cancelled_at),
    Query.not(Query.exists(pipe(
      Query.select({ value: waiting.key }), Query.from(waiting), Query.where(Query.and(Query.eq(waiting.key, reminders.key), Query.eq(waiting.since, reminders.since))),
    ))),
    Query.not(Query.exists(pipe(
      Query.select({ value: d.id }), Query.from(d), Query.where(Query.and(Query.eq(d.id, reminders.delivery), Query.isNotNull(d.told_at))),
    ))),
  )),
  Query.returning({ key: reminders.key }),
);

/** Three reminders actually delivered since the last response. Cancelled deliveries and older worker turns do not count. */
export const DELAYED = Query.and(
  Query.not(Query.exists(pipe(
    Query.select({ value: p.id }), Query.from(p), Query.where(Query.and(Query.eq(p.key, waiting.key), Query.in(p.purpose, 'reply', 'edit'), Query.isNotNull(p.posted_post))),
  ))),
  Query.exists(pipe(
    Query.select({ value: m.delivery }), Query.from(m), Query.innerJoin(d, Query.eq(d.id, m.delivery)),
    Query.where(Query.and(
      Query.eq(m.key, waiting.key), Query.isNull(m.cancelled_at), Query.isNotNull(d.told_at), Query.gte(m.since, waiting.reported),
      Query.not(Query.exists(pipe(Query.select({ value: f.delivery }), Query.from(f), Query.where(Query.eq(f.delivery, m.delivery))))),
      Query.not(Query.exists(pipe(
        Query.select({ value: style.id }), Query.from(style), Query.innerJoin(p, Query.eq(p.id, style.id)),
        Query.where(Query.and(Query.eq(p.key, waiting.key), Query.gt(style.checked_at, m.since))),
      ))),
    )),
    Query.limit(1), Query.offset(2),
  )),
);

/** A reminder due now, with what its message says: how many came before it, and the reply to correct with why it failed. */
export const reminderDue = ({ key, now }: { readonly key: string; readonly now: number }) => pipe(
  Query.select({
    key: waiting.key, original: waiting.original, target_key: waiting.target_key, since: waiting.since,
    last: Query.scalar(pipe(Query.select({ value: Function.max(m.sequence) }), Query.from(m), Query.where(Query.eq(m.key, c.key)))),
    correction: Query.scalar(pipe(
      Query.select({ kind: kind.kind }), Query.from(kind), Query.innerJoin(p, Query.eq(p.id, kind.id)), Query.innerJoin(style, Query.eq(style.id, p.id)),
      Query.where(TO_CORRECT), Query.orderBy(style.rowid, 'desc'), Query.limit(1),
    )),
    reasons: Query.scalar(pipe(
      Query.select({ reasons: style.reasons }), Query.from(style), Query.innerJoin(p, Query.eq(p.id, style.id)),
      Query.where(TO_CORRECT), Query.orderBy(style.rowid, 'desc'), Query.limit(1),
    )),
    refusal: Query.scalar(pipe(
      Query.select({ reason: f.reason }), Query.from(f), Query.where(Query.eq(f.key, c.key)), Query.orderBy(f.rowid, 'desc'), Query.limit(1),
    )),
  }),
  Query.from(waiting), Query.innerJoin(c, Query.eq(c.key, waiting.key)), Query.where(Query.and(Query.eq(waiting.key, key), dueAt(now))),
);
