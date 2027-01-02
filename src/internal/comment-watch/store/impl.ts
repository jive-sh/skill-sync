import { Array as EffectArray, Effect, Option, pipe, Schema } from 'effect';
import { Function, Query, Table } from 'effect-qb';
import type { Database } from '../../database';
import { harnessReportReminder } from '../approval-reminders';
import { T3_VARIANT, type Assignment, type IDispatchExperiment } from '../dispatch/experiment';
import { DispatchMetrics } from '../dispatch/metrics';
import { heldFolderOption, type IHeld } from '../held';
import { keyOf, replyId, targetKey } from '../key';
import { reminderMessage } from '../message';
import { blocked, checkIn, checkInHours, checkInWithoutUpdate, PROGRESS_REPORT_WITHIN_SECONDS } from '../progress';
import { ACKNOWLEDGEMENT, asAgents, DELAY_NOTICE, isPlan, SETTLED_REPLY, withoutTag } from '../protocol';
import { updatesPlan } from '../source/discord-channel/approval';
import { isOrderKind, SourceEvent, type ICommentSource } from '../source/interface';
import { titleLengthFailure } from '../style';
import type { Delivery } from '../t3';
import { overlongTitle } from '../title';
import { afterFailure, afterRead, asSet, type KeptPlace } from '../watching';
import { AT_WORK, confirmsAssignment, isWorkerSource, progressRequestMessage, recoveryMessage, runOrdinal, type Worker, type WorkerReport } from '../worker';
import { replyDurations, threeLinesOf, type ReplyTimeline } from '../workflow/reply-timing';
import { attempt, onDisk } from './attempt';
import { decidedPlan } from './decided-plan';
import { SqliteDispatch } from './dispatch';
import { SqliteFeedback } from './feedback';
import { SqliteImages } from './images';
import {
  ReplyKindTaken, THREAD_SHOWS_A_POST_AFTER_SECONDS, type CommentRead, type ICommentStore, type KnownEvent, type PartReceipt, type Post, type Purpose,
  type ReminderSources, type ReplyTiming, type SentBack, type Style, type ThreadRequest, type UpdateKind, type WatchStoreError,
} from './interface';
import { ACTIVE_POST, post } from './posts';
import { SqliteProgress, type ProgressOutcome, type ProgressRequest } from './progress';
import { CURRENT_REDRAFT } from './redrafts';
import { cancelObsolete, DELAYED, dueAt, LEGACY_COMMENT, reminderDue, waiting } from './reminders';
import { SqliteSettlements } from './settlements';
import {
  ambiguousHandoffs, attempts, c, comments, conversations, deliveries, discovery, dispatches, earlyReads, eventConversations, notices, p, pendingPlans, postModels, posts,
  progressRequests, reads, receiptAttempts, reminders, repairs, replyDurations as keptDurations, replyKinds, replyParts, replyTimes, routes, runs, sources, styles,
  titleOverflows, updates, withdrawals,
} from './tables';
import { SqliteThreadTitles } from './titles';

/** What a reply to a comment is, each with how a refusal names one. An addendum adds to the comment's pending plan. */
const REPLY_KINDS = { answer: 'an answer', plan: 'a plan', addendum: 'an addendum' } as const;
type ReplyKind = keyof typeof REPLY_KINDS;

/** Why different words are not posted where the comment already has a reply of their kind (`Option.none()`: any reply), naming that reply. */
const alreadyHas = (input: { readonly kind: Option.Option<ReplyKind>; readonly url: Option.Option<string> }): string =>
  `this comment already has ${Option.match(input.kind, { onNone: () => 'a reply', onSome: (kind) => REPLY_KINDS[kind] })} ${Option.match(input.url, { onNone: () => 'waiting to be posted', onSome: (url) => `at ${url}` })}`;

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SourceEvent));

const d = Table.alias(deliveries, 'd');
const w = Table.alias(withdrawals, 'w');
const s = Table.alias(styles, 's');
const u = Table.alias(updates, 'u');
const a = Table.alias(attempts, 'a');
const latest = Table.alias(attempts, 'latest');
const q = Table.alias(progressRequests, 'q');
const m = Table.alias(reminders, 'm');
const h = Table.alias(ambiguousHandoffs, 'h');
const sent = Table.alias(dispatches, 'sent');
const run = Table.alias(runs, 'run');
const route = Table.alias(routes, 'route');
const conv = Table.alias(conversations, 'conv');
const e = Table.alias(eventConversations, 'e');
const k = Table.alias(replyKinds, 'k');
const t = Table.alias(replyTimes, 't');
const stated = Table.alias(postModels, 'stated');
const r = Table.alias(reads, 'r');
const found = Table.alias(discovery, 'found');
const part = Table.alias(replyParts, 'part');
const overflow = Table.alias(titleOverflows, 'overflow');
const other = Table.alias(posts, 'other');
const otherWithdrawal = Table.alias(withdrawals, 'other_withdrawal');
const newest = Table.alias(comments, 'newest');

/** The comment `c` as `KnownEvent` has it. */
const EVENT = {
  key: c.key, source: c.source, kind: c.kind, post: c.post, target: c.target, ref: c.ref, url: c.url, opening: c.opening, acknowledgementLine: c.acknowledgement_line,
};

/** An approval whose acknowledgement was refused is never delivered: the agent could not say it is working on it. */
const DELIVERABLE = Query.not(Query.exists(pipe(
  Query.select({ value: other.id }), Query.from(other),
  Query.where(Query.and(Query.eq(other.key, c.key), Query.eq(other.purpose, 'acknowledgement'), Query.isNotNull(other.refused))),
)));
/** Whether a reply to the comment `c` was posted: an agent's, or a "Done in" from before 0.15.0. An acknowledgement or an update answers none. */
const ANSWERED = Query.exists(pipe(
  Query.select({ value: other.id }), Query.from(other),
  Query.where(Query.and(Query.eq(other.key, c.key), Query.in(other.purpose, 'reply', 'edit'), Query.isNotNull(other.posted_post))),
));
/** Whether the comment `c` was withdrawn from any delivery. */
const WITHDRAWN = Query.exists(pipe(Query.select({ value: w.key }), Query.from(w), Query.where(Query.eq(w.key, c.key))));

/**
 * Whether delivery `d` is still to be told: not told, not withdrawn whole, and not a request for a check-in that was
 * closed before it was told, which no report could answer any more.
 */
const UNTOLD = Query.and(
  Query.isNull(d.told_at),
  Query.not(Query.exists(pipe(Query.select({ value: h.delivery }), Query.from(h), Query.where(Query.eq(h.delivery, d.id))))),
  Query.not(Query.exists(pipe(Query.select({ value: w.key }), Query.from(w), Query.where(Query.and(Query.eq(w.delivery, d.id), Query.eq(w.whole, true)))))),
  Query.not(Query.exists(pipe(Query.select({ value: q.id }), Query.from(q), Query.where(Query.and(Query.eq(q.delivery, d.id), Query.isNotNull(q.closed_at)))))),
  Query.not(Query.exists(pipe(Query.select({ value: m.delivery }), Query.from(m), Query.where(Query.and(Query.eq(m.delivery, d.id), Query.isNotNull(m.cancelled_at)))))),
);

/** Failed drafts, including the originals in a prepared delivery. A retry must see the same inputs under its delivery ID. */
const SENT_BACK = pipe(
  Query.select({ id: s.id, event: EVENT, targetKey: c.target_key, reasons: s.reasons, checkedAt: s.checked_at, update: u.kind }),
  Query.from(s), Query.innerJoin(p, Query.eq(p.id, s.id)), Query.innerJoin(c, Query.eq(c.key, p.key)), Query.leftJoin(u, Query.eq(u.id, p.id)),
  Query.where(Query.eq(s.verdict, 'sent back')),
);
const PENDING_REDRAFTS = pipe(SENT_BACK, Query.where(Query.and(Query.isNull(s.delivery), CURRENT_REDRAFT)));
const OBSOLETE_DRAFTS = pipe(SENT_BACK, Query.where(Query.and(Query.isNull(s.delivery), Query.not(CURRENT_REDRAFT))));

/** Whether the dispatch `sent` is a request for the comment: its delivery, a reminder of it, or a draft of a reply to it sent back to be redrafted. */
const requestFor = (key: string) => Query.or(
  Query.exists(pipe(Query.select({ value: c.key }), Query.from(c), Query.where(Query.and(Query.eq(c.key, key), Query.eq(c.delivery, sent.delivery))))),
  Query.exists(pipe(Query.select({ value: m.delivery }), Query.from(m), Query.where(Query.and(Query.eq(m.key, key), Query.isNull(m.cancelled_at), Query.eq(m.delivery, sent.delivery))))),
  Query.exists(pipe(
    Query.select({ value: s.id }), Query.from(s), Query.innerJoin(p, Query.eq(p.id, s.id)),
    Query.where(Query.and(Query.eq(p.key, key), Query.eq(s.verdict, 'sent back'), Query.eq(s.delivery, sent.delivery))),
  )),
);

const WAITING_POSTS = pipe(
  Query.select({ id: p.id }), Query.from(p),
  Query.where(Query.and(
    Query.isNull(p.posted_at), Query.isNull(p.refused),
    // A start message is posted once its worker runs, or once the approval is told where no reply came first.
    Query.or(
      Query.neq(p.purpose, 'acknowledgement'),
      Query.exists(pipe(
        Query.select({ value: a.key }), Query.from(a), Query.where(Query.and(Query.eq(a.key, p.key), Query.isNotNull(a.claimed_at), Query.in(a.state, 'running', 'completed'))),
      )),
      Query.and(
        Query.exists(pipe(
          Query.select({ value: c.key }), Query.from(c), Query.innerJoin(d, Query.eq(d.id, c.delivery)), Query.where(Query.and(Query.eq(c.key, p.key), Query.isNotNull(d.told_at))),
        )),
        Query.not(Query.exists(pipe(Query.select({ value: other.id }), Query.from(other), Query.where(Query.and(Query.eq(other.key, p.key), Query.eq(other.purpose, 'reply')))))),
      ),
    ),
    // A worker's updates and its result follow the start message, except those of a turn that ended with no Claim.
    Query.or(
      Query.and(
        Query.neq(p.purpose, 'progress'),
        Query.not(Query.exists(pipe(Query.select({ value: a.key }), Query.from(a), Query.where(Query.eq(a.verified_post, p.id))))),
      ),
      Query.exists(pipe(
        Query.select({ value: a.key }), Query.from(a),
        Query.where(Query.and(Query.eq(a.key, p.key), Query.eq(a.state, 'completed'), Query.isNull(a.claimed_at), Query.or(
          Query.eq(a.verified_post, p.id),
          Query.exists(pipe(Query.select({ value: u.id }), Query.from(u), Query.where(Query.and(Query.eq(u.id, p.id), Query.eq(u.kind, 'blocked'), Query.eq(u.covers, a.run))))),
        ))),
      )),
      Query.exists(pipe(
        Query.select({ value: other.id }), Query.from(other),
        Query.where(Query.and(Query.eq(other.key, p.key), Query.eq(other.purpose, 'acknowledgement'), Query.isNotNull(other.posted_post))),
      )),
    ),
    Query.not(Query.exists(pipe(Query.select({ value: s.id }), Query.from(s), Query.where(Query.and(Query.eq(s.id, p.id), Query.neq(s.verdict, 'passes')))))),
  )),
  Query.orderBy(p.added_at), Query.orderBy(p.rowid),
);

/** What a post is, and for an update on an approved plan's work, which one. */
interface PostSort {
  readonly purpose: Purpose | 'edit';
  readonly update: Option.Option<UpdateKind>;
}

/**
 * What a post is where its words are the watch's own: the start message, or a check-in for a parent that gave no update.
 * Check style never judges them and no timing footer follows them. None where its words are an agent's.
 */
const fixedPost = ({ purpose, update }: PostSort): Option.Option<string> => {
  if (purpose === 'acknowledgement') return Option.some('fixed start message');
  if (purpose === 'delay') return Option.some('missing reply notice');
  if (purpose === 'settled') return Option.some('fixed reply in a settled discussion');
  return Option.contains(update, 'no update') ? Option.some('fixed check-in for a parent that gave no update') : Option.none();
};
/** Whether a post is an agent's words, which carry the timing footer as any reply does: a reply, or an update its parent reported. */
const isTimed = (sort: PostSort): boolean => sort.purpose === 'reply' || (sort.purpose === 'progress' && Option.isNone(fixedPost(sort)));

/** What an update is kept as: the same words for what it covers, the hour's request or the ended run, are the same post. */
const updateId = (input: { readonly covers: string; readonly text: string }) => keyOf({ of: input.covers, id: `update\n${input.text}` });

/**
 * What an update's words, as posted, answer, as the post `id`: a check-in the hour's request (`request`), and a Blocked post
 * the worker run that ended; the same words given already, their post; or nothing, and why.
 */
type UpdateAnswer =
  | { readonly kind: 'answers'; readonly update: UpdateKind; readonly covers: string; readonly request: Option.Option<ProgressRequest>; readonly id: string; readonly text: string }
  | { readonly kind: 'answered'; readonly id: string }
  | { readonly kind: 'refused'; readonly why: string };
const recoveryId = (key: string, failed: string) => keyOf({ of: key, id: failed });

const heldEvent = (key: string) => `event-${key}.json`;
const heldMessage = (id: string) => `delivery-${id}.md`;
const heldPost = (id: string) => `post-${id}.md`;

/** A post kept for a comment: one an agent hands over (`addPost`), or the watch's fixed reply in a settled discussion. */
type KeptPost = Omit<Parameters<ICommentStore['addPost']>[0], 'purpose'> & { readonly purpose: Parameters<ICommentStore['addPost']>[0]['purpose'] | 'settled' };

/** Whether a harness turn drafts the answer, so a turn that ended without one leaves nothing running. A T3 worker owns every other. */
const draftedByHarness = ({ event, assignment }: Pick<ThreadRequest, 'event' | 'assignment'>): boolean =>
  assignment.startsWith('slack:') || (assignment !== T3_VARIANT && isOrderKind(event.kind));

const afterWithdrawal = (at: Option.Option<number>, withdrawn: number): boolean =>
  Option.match(at, { onNone: () => true, onSome: (time) => time > withdrawn });

/** What became of a request's delivery; none where it still waits to be sent, or its withdrawal leaves nothing to ask for. */
const handedOver = ({ kind, toldAt, sentAt, withdrawnAt, whole, routed }: {
  readonly kind: KnownEvent['kind']; readonly toldAt: Option.Option<number>; readonly sentAt: Option.Option<number>;
  readonly withdrawnAt: Option.Option<number>; readonly whole: Option.Option<boolean>; readonly routed: boolean;
}): Option.Option<ThreadRequest['handedOver']> => {
  if (Option.isNone(withdrawnAt)) return Option.isNone(toldAt) ? Option.none() : Option.some('told');
  const withdrawn = withdrawnAt.value;
  // No agent has seen it.
  if (afterWithdrawal(toldAt, withdrawn) && afterWithdrawal(sentAt, withdrawn)) return Option.some('never sent');
  return kind === 'plan approved' && Option.contains(whole, true) && Option.exists(toldAt, (at) => withdrawn > at) && !routed
    ? Option.some('withdrawn') : Option.none();
};

interface ReminderEvent { readonly event: KnownEvent; readonly legacy: boolean }
const REMINDER_EVENTS = pipe(Query.select({ event: EVENT, legacy: LEGACY_COMMENT }), Query.from(c));
const acceptsReminder = (watched: ReminderSources, { event, legacy }: ReminderEvent) =>
  Option.exists(EffectArray.findFirst(watched, (one) => one.id === event.source), (source) =>
    Option.match(Option.fromUndefinedOr(source.acceptsReminder), {
      onNone: () => true,
      onSome: (check) => check.call(source, { ...event, legacyComment: legacy }) !== false,
    }));

/** The watch's tables in one SQLite database, and the words of what waits in files. Opened by `openCommentStore`. */
export class SqliteCommentStore implements ICommentStore {
  readonly images: SqliteImages;
  readonly metrics = new DispatchMetrics();
  readonly dispatch: SqliteDispatch;
  readonly titles: SqliteThreadTitles;
  readonly settlements: SqliteSettlements;
  readonly feedback: SqliteFeedback;
  readonly progress: SqliteProgress;

  constructor(private readonly database: Database, private readonly held: IHeld, experiment: IDispatchExperiment) {
    this.images = new SqliteImages(database, heldFolderOption(held));
    this.dispatch = new SqliteDispatch(database, experiment);
    this.settlements = new SqliteSettlements(database);
    this.titles = new SqliteThreadTitles(database);
    this.feedback = new SqliteFeedback(database, held);
    this.progress = new SqliteProgress(database);
  }

  /** Brings what an older release or a run that was cut off left behind up to date. */
  *recover(now: number): Effect.fn.Return<void, WatchStoreError> {
    yield* this.images.cleanup();
    const retired = yield* attempt('adopt the comments of an older release', this.database.transaction(Effect.gen({ self: this }, function* () {
      yield* this.progress.linkRecoveries();
      return yield* this.dispatch.adoptOlderComments(now);
    })));
    yield* attempt('release superseded drafts', Effect.gen({ self: this }, function* () {
      for (const delivery of retired) yield* onDisk(() => this.held.remove(heldMessage(delivery)));
      yield* this.forgetSuperseded(Option.none());
    }));
  }

  /** Only after commit: a rollback can leave the old draft current. Startup covers a crash between commit and removal. */
  private *forgetSuperseded(maybeKey: Option.Option<string>) {
    const obsolete = Option.isNone(maybeKey)
      ? yield* this.database.execute(OBSOLETE_DRAFTS)
      : yield* this.database.execute(pipe(OBSOLETE_DRAFTS, Query.where(Query.eq(p.key, maybeKey.value))));
    for (const { id } of obsolete) yield* onDisk(() => this.held.remove(heldPost(id)));
  }

  *cursorOf(source: string): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    const rows = yield* attempt('read a cursor', this.database.execute(pipe(Query.select({ cursor: sources.cursor }), Query.from(sources), Query.where(Query.eq(sources.source, source)))));
    return Option.flatMap(EffectArray.head(rows), (row) => Option.fromNullOr(row.cursor));
  }

  *known(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const rows = yield* attempt('look for an event', this.database.execute(pipe(Query.select({ key: c.key }), Query.from(c), Query.where(Query.eq(c.key, key)))));
    return rows.length > 0;
  }

  *claimReceipt({ source, thread, at, windowMs }: Parameters<ICommentStore['claimReceipt']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    // A Docs eyes reply can succeed before the daemon sees the response. Wait out the same visibility
    // window across a restart, then check the current thread again before a second attempt.
    return yield* attempt('claim a receipt', this.database.transaction(Effect.gen({ self: this }, function* () {
      const tried = yield* this.database.execute(pipe(
        Query.select({ retryAt: receiptAttempts.retry_at }), Query.from(receiptAttempts),
        Query.where(Query.and(Query.eq(receiptAttempts.source, source), Query.eq(receiptAttempts.thread, thread))),
      ));
      if (Option.exists(EffectArray.head(tried), (row) => row.retryAt > at)) return false;
      const retry_at = at + windowMs / 1000;
      yield* this.database.execute(pipe(Query.insert(receiptAttempts, { source, thread, retry_at }), Query.onConflict(['source', 'thread'], { update: { retry_at } })));
      return true;
    })));
  }

  *releaseReceipt(source: string, thread: string): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('release a receipt', this.database.execute(pipe(
      Query.delete(receiptAttempts), Query.where(Query.and(Query.eq(receiptAttempts.source, source), Query.eq(receiptAttempts.thread, thread))),
    )));
  }

  *processed(id: string): Effect.fn.Return<boolean, WatchStoreError> {
    const rows = yield* attempt('look for a notice', this.database.execute(pipe(Query.select({ id: notices.id }), Query.from(notices), Query.where(Query.eq(notices.id, id)))));
    return rows.length > 0;
  }

  *earlyRead({ key, messageAt, eyesAt }: CommentRead): Effect.fn.Return<void, WatchStoreError> {
    if (!Number.isFinite(messageAt) || !Number.isFinite(eyesAt) || messageAt > eyesAt) return;
    yield* attempt('record when the comment was read', this.database.execute(pipe(
      Query.insert(earlyReads, { key, message_at: messageAt, eyes_at: eyesAt }), Query.onConflict('key', {}),
    )));
  }

  *take(input: Parameters<ICommentStore['take']>[0]): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const { source, listing, classify, tag, at, pickup } = input;
    const maybePickup = Option.fromUndefinedOr(pickup);
    const maybeTag = Option.fromUndefinedOr(tag);
    const choices = yield* this.dispatch.choices(source, listing);
    const receipts = new Map<string, CommentRead>();
    const result = yield* attempt('take a listing', this.database.transaction(Effect.gen({ self: this }, function* () {
      const taken: string[] = [];
      // Taken first: a comment read in the same listing as a COMPLETE is in a settled discussion.
      for (const signal of listing.settles) yield* this.settlements.capture({ source, signal, at });
      for (const { event, ...listed } of listing.events) {
        if (yield* this.known(event.key)) continue;
        // Approval and rejection have distinct event keys. Inside this transaction the first
        // queued verdict settles the plan, even if the polling cursor still contains it after a push.
        if (!isOrderKind(event.kind) && (yield* this.isDecided({ source, ref: event.ref }))) continue;
        const kept = yield* classify({ event, ...listed });
        // Written before its row is committed: a row without its words could not be delivered.
        if (kept === 'queued') yield* onDisk(() => this.held.write({ name: heldEvent(event.key), text: JSON.stringify(event) }));
        const fallback = targetKey(event.target);
        const maybeQueue = kept === 'queued' ? yield* this.dispatch.assign(source, event, choices, fallback) : Option.none<string>();
        yield* this.database.execute(Query.insert(comments, {
          key: event.key, source, found: kept, kind: event.kind, post: event.post, target_key: Option.getOrElse(maybeQueue, () => fallback), target: event.target, ref: event.ref, url: event.url,
          opening: event.opening, acknowledgement_line: event.acknowledgementLine, found_at: at,
        }));
        if (kept === 'queued') {
          if (Option.isSome(maybeQueue)) yield* this.dispatch.attach(source, event);
          taken.push(event.key);
          if (Option.isSome(maybePickup) && isOrderKind(event.kind) && event.kind !== 'reaction') {
            const foundPickup = maybePickup.value;
            yield* this.database.execute(pipe(
              Query.insert(discovery, {
                key: event.key, platform: foundPickup.platform,
                fallback: foundPickup.fallback || !Option.contains(Option.fromUndefinedOr(foundPickup.key), event.key),
              }),
              Query.onConflict('key', {}),
            ));
            const maybeEarly = EffectArray.head(yield* this.database.execute(pipe(
              Query.select({ messageAt: earlyReads.message_at, eyesAt: earlyReads.eyes_at }), Query.from(earlyReads), Query.where(Query.eq(earlyReads.key, event.key)),
            )));
            if (Option.isSome(maybeEarly)) {
              const receipt = { key: event.key, ...maybeEarly.value };
              yield* this.keepRead(receipt);
              receipts.set(event.key, receipt);
            }
          }
          const maybeConversationTitle = Option.fromUndefinedOr(event.conversationTitle);
          if (Option.isSome(maybeConversationTitle)) yield* this.titles.capture({ key: event.key, source, title: maybeConversationTitle.value });
          const maybeDiscordPlan = Option.fromUndefinedOr(event.discordPlan);
          if (Option.isSome(maybeDiscordPlan)) yield* this.database.execute(Query.insert(pendingPlans, { key: event.key, plan_url: maybeDiscordPlan.value }));
          yield* this.settlements.place({ key: event.key, source, conversation: listed.conversation });
          yield* this.feedback.capture({ event, at });
        }
        if (kept === 'settled') {
          // The watch answers it itself, and where that reply opens its discussion again, the next listing shows it open and it is settled again.
          // Explicit feedback still reaches skill refinement; there is no plan left to refine.
          yield* this.settlements.place({ key: event.key, source, conversation: listed.conversation });
          yield* this.keepSettledReply({ event, tag: Option.getOrElse(maybeTag, () => ''), at });
          yield* this.feedback.capture({ event, at, explicitOnly: true });
        }
      }
      const maybePickupId = Option.filter(Option.flatMap(maybePickup, (one) => Option.fromUndefinedOr(one.id)), (id) => id.length > 0);
      if (Option.isSome(maybePickupId)) {
        // A focused read can observe a later post while its neighbours are still hidden. Only a
        // complete scheduled listing owns the polling cursor, including sweep and reaction state.
        yield* this.database.execute(pipe(Query.insert(notices, { id: maybePickupId.value, processed: at }), Query.onConflict('id', {})));
      } else {
        const { places } = yield* this.kept(source);
        const watched = listing.watched.map((read) => afterRead({ kept: Option.getOrNull(EffectArray.findFirst(places, (one) => one.id === read.id)), read, at }));
        const moved = { cursor: listing.cursor, read_at: at, watched };
        yield* this.database.execute(pipe(
          Query.insert(sources, { source, ...moved }),
          Query.onConflict('source', {
            update: { ...moved, failing_since: Option.getOrNull(Option.none<number>()), failure: Option.getOrNull(Option.none<string>()) },
          }),
        ));
      }
      return taken;
    })));
    yield* attempt('measure when the comments were read', Effect.gen({ self: this }, function* () {
      for (const key of result) {
        const maybeOrigin = yield* this.originOf(key);
        if (Option.isSome(maybeOrigin) && maybeOrigin.value.fallback) yield* this.metrics.observeFallback(maybeOrigin.value.platform);
        const maybeReceipt = Option.fromUndefinedOr(receipts.get(key));
        if (Option.isSome(maybeReceipt)) yield* this.observeRead(maybeReceipt.value);
      }
    }));
    return result;
  }

  /** Whether a verdict on the plan a new one decides is queued already. */
  private *isDecided({ source, ref }: { readonly source: string; readonly ref: string }) {
    const maybePlan = decidedPlan({ source, ref });
    if (Option.isNone(maybePlan)) return false;
    const verdicts = yield* this.database.execute(pipe(
      Query.select({ ref: c.ref }), Query.from(c),
      Query.where(Query.and(Query.eq(c.source, source), Query.eq(c.found, 'queued'), Query.in(c.kind, 'plan approved', 'plan rejected'))),
    ));
    return verdicts.some((verdict) => Option.contains(decidedPlan({ source, ref: verdict.ref }), maybePlan.value));
  }

  *recordRead(read: CommentRead): Effect.fn.Return<void, WatchStoreError> {
    const { messageAt, eyesAt } = read;
    if (!Number.isFinite(messageAt) || !Number.isFinite(eyesAt) || messageAt > eyesAt) return;
    yield* attempt('record when the comment was read', Effect.gen({ self: this }, function* () {
      if (yield* this.database.transaction(Effect.gen(() => this.keepRead(read)))) yield* this.observeRead(read);
    }));
  }

  /** Keeps when a comment was read, once. Whether it was kept now. */
  private *keepRead({ key, messageAt, eyesAt }: CommentRead) {
    const first = yield* this.database.execute(pipe(
      Query.insert(reads, { key, message_at: messageAt, eyes_at: eyesAt }), Query.onConflict('key', {}), Query.returning({ key: reads.key }),
    ));
    if (first.length === 0) return false;
    yield* this.database.execute(pipe(Query.delete(earlyReads), Query.where(Query.eq(earlyReads.key, key))));
    return true;
  }

  private *observeRead({ key, messageAt, eyesAt }: CommentRead) {
    const maybeOrigin = yield* this.originOf(key);
    if (Option.isNone(maybeOrigin)) return;
    const origin = maybeOrigin.value;
    const readings = yield* this.database.execute(pipe(
      Query.select({ messageAt: r.message_at, eyesAt: r.eyes_at }), Query.from(r), Query.innerJoin(found, Query.eq(found.key, r.key)), Query.where(Query.eq(found.platform, origin.platform)),
    ));
    const seconds = readings.map((read) => read.eyesAt - read.messageAt).toSorted((one, another) => one - another);
    const maybeStats = Option.all({
      low: EffectArray.get(seconds, Math.floor((seconds.length - 1) / 2)),
      high: EffectArray.get(seconds, Math.floor(seconds.length / 2)),
      slowest: EffectArray.last(seconds),
    });
    if (Option.isNone(maybeStats)) return;
    const { low, high, slowest } = maybeStats.value;
    yield* this.metrics.observeRead({ ...origin, seconds: eyesAt - messageAt, median: (low + high) / 2, slowest });
  }

  /** How a comment was found, and what answers its conversation; none where it was not measured. */
  private *originOf(key: string) {
    const rows = yield* this.database.execute(pipe(
      Query.select({ platform: found.platform, fallback: found.fallback, assignment: conv.assignment }),
      Query.from(found), Query.leftJoin(route, Query.eq(route.key, found.key)), Query.leftJoin(conv, Query.eq(conv.conversation, route.conversation)),
      Query.where(Query.eq(found.key, key)),
    ));
    return Option.map(EffectArray.head(rows), (origin) => {
      const assignment: Assignment = Option.getOrElse(Option.fromNullOr(origin.assignment), () => T3_VARIANT);
      return { ...origin, assignment };
    });
  }

  *recordDispatch({ id, at, exclusive }: Parameters<ICommentStore['recordDispatch']>[0]): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('claim the delivery', Effect.gen({ self: this }, function* () {
      const claimed = yield* this.database.execute(pipe(
        Query.insert(dispatches, { delivery: id, dispatched_at: at }), Query.onConflict('delivery', {}), Query.returning({ delivery: dispatches.delivery }),
      ));
      if (exclusive && claimed.length === 0) return yield* Effect.fail(new Error('already dispatched, reconcile the original run'));
    }));
  }

  *confirmedParts(id: string): Effect.fn.Return<ReadonlyArray<PartReceipt>, WatchStoreError> {
    return yield* attempt('read confirmed reply parts', this.database.execute(pipe(
      Query.select({ post: part.post, url: part.url }), Query.from(part), Query.where(Query.eq(part.id, id)), Query.orderBy(part.part),
    )));
  }

  *recordPart({ id, part: number, receipt }: { readonly id: string; readonly part: number; readonly receipt: PartReceipt }): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('record a confirmed reply part', this.database.execute(Query.insert(replyParts, { id, part: number, post: receipt.post, url: receipt.url })));
  }

  *replyTiming({ id, at }: { readonly id: string; readonly at: number }): Effect.fn.Return<Option.Option<ReplyTiming>, WatchStoreError> {
    const { frozen, timing } = yield* attempt('record reply timing', this.database.transaction(Effect.gen({ self: this }, function* () {
      const frozen = yield* this.freezeTiming({ id, at });
      return { frozen, timing: yield* this.frozenTiming(id) };
    })));
    // The dispatch experiment measures replies: an update on a plan's work shows its footer, and is no sample.
    if (Option.isSome(frozen) && frozen.value.reply) {
      yield* this.metrics.observeReply(
        frozen.value.assignment,
        frozen.value.measured ? { ...frozen.value.durations, maybeRead: Option.none() } : frozen.value.durations,
      );
    }
    return timing;
  }

  /**
   * Freezes a post's times as it is first sent, from the last dispatch for its comment before the draft arrived, which may be a
   * request to redraft. None where they are frozen already, or the post shows no times. A post already tried by an older daemon
   * must still match its original, untimed words.
   */
  private *freezeTiming({ id, at }: { readonly id: string; readonly at: number }) {
    const { database } = this;
    const maybeReply = EffectArray.head(yield* database.execute(pipe(
      Query.select({
        key: c.key, kind: c.kind, delivery: c.delivery, foundAt: c.found_at, purpose: p.purpose, update: u.kind, addedAt: p.added_at, thereBefore: p.there_before,
        frozen: t.id, readKey: r.key, messageAt: r.message_at, eyesAt: r.eyes_at, assignment: conv.assignment,
      }),
      Query.from(p), Query.innerJoin(c, Query.eq(c.key, p.key)), Query.leftJoin(u, Query.eq(u.id, p.id)), Query.leftJoin(t, Query.eq(t.id, p.id)),
      Query.leftJoin(r, Query.eq(r.key, c.key)), Query.leftJoin(route, Query.eq(route.key, c.key)), Query.leftJoin(conv, Query.eq(conv.conversation, route.conversation)),
      Query.where(Query.eq(p.id, id)),
    )));
    if (Option.isNone(maybeReply)) return Option.none();
    const reply = maybeReply.value;
    if (Option.isSome(Option.fromNullOr(reply.frozen)) || Option.isSome(Option.fromNullOr(reply.thereBefore)) || !isTimed({ purpose: reply.purpose, update: Option.fromNullOr(reply.update) })) return Option.none();
    const requests = yield* database.execute(pipe(
      Query.select({ delivery: sent.delivery, at: sent.dispatched_at, order: sent.rowid }), Query.from(sent),
      Query.where(Query.and(requestFor(reply.key), Query.lte(sent.dispatched_at, reply.addedAt))), Query.orderBy(sent.dispatched_at),
    ));
    const maybeLast = EffectArray.head(requests.toSorted((one, another) => another.order - one.order));
    if (Option.isNone(maybeLast)) return Option.none();
    yield* database.execute(Query.insert(replyTimes, { id, delivery: maybeLast.value.delivery, read_key: reply.readKey, sending_at: at }));
    // Each draft an agent handed over for the event: its replies, and the check-ins on its plan's work.
    const handedIn = yield* database.execute(pipe(
      Query.select({ purpose: p.purpose, update: u.kind, at: p.added_at }), Query.from(p), Query.leftJoin(u, Query.eq(u.id, p.id)),
      Query.where(Query.and(Query.eq(p.key, reply.key), Query.lte(p.added_at, reply.addedAt))), Query.orderBy(p.added_at), Query.orderBy(p.rowid),
    ));
    const durations = replyDurations({
      ...(yield* this.startOf({
        kind: reply.kind, delivery: Option.fromNullOr(reply.delivery), foundAt: reply.foundAt,
        messageAt: Option.fromNullOr(reply.messageAt), eyesAt: Option.fromNullOr(reply.eyesAt),
      })),
      requests: requests.map((request) => request.at),
      drafts: handedIn.filter((draft) => isTimed({ purpose: draft.purpose, update: Option.fromNullOr(draft.update) })).map((draft) => draft.at),
      sendingAt: at,
    });
    const assignment: Assignment = Option.getOrElse(Option.fromNullOr(reply.assignment), () => T3_VARIANT);
    const { maybeRead, waiting: waited, agentic, posting, total } = durations;
    yield* database.execute(Query.insert(keptDurations, { id, read: Option.getOrNull(maybeRead), waiting: waited, agentic, posting, total, assignment }));
    return Option.some({ assignment, measured: Option.isSome(yield* this.originOf(reply.key)), reply: reply.purpose === 'reply', durations });
  }

  /** Discord gives no reaction timestamp. Reactions and approvals use detection through the first dispatch for Read. */
  private *startOf({ kind, delivery, foundAt, messageAt, eyesAt }: {
    readonly kind: KnownEvent['kind']; readonly delivery: Option.Option<string>; readonly foundAt: number; readonly messageAt: Option.Option<number>; readonly eyesAt: Option.Option<number>;
  }) {
    if (kind === 'plan approved' || kind === 'reaction') {
      const rows = Option.isNone(delivery) ? [] : yield* this.database.execute(pipe(
        Query.select({ at: sent.dispatched_at }), Query.from(sent), Query.where(Query.eq(sent.delivery, delivery.value)),
      ));
      return { startedAt: foundAt, maybeReadEnd: Option.map(EffectArray.head(rows), (first) => first.at) } satisfies Partial<ReplyTimeline>;
    }
    return Option.match(Option.all({ messageAt, eyesAt }), {
      onNone: () => ({ startedAt: foundAt, maybeReadEnd: Option.none<number>() } satisfies Partial<ReplyTimeline>),
      onSome: ({ messageAt: start, eyesAt: end }) => ({ startedAt: start, maybeReadEnd: Option.some(end) } satisfies Partial<ReplyTimeline>),
    });
  }

  /** A reply's frozen times: the parts, or for one first tried before 0.31.10, the three lines it was tried with; none untimed. */
  private *frozenTiming(id: string) {
    const maybeKept = EffectArray.head(yield* this.database.execute(pipe(
      Query.select({
        read: keptDurations.read, waiting: keptDurations.waiting, agentic: keptDurations.agentic, posting: keptDurations.posting, total: keptDurations.total,
        assignment: keptDurations.assignment, model: stated.model,
      }),
      Query.from(keptDurations), Query.leftJoin(stated, Query.eq(stated.post_id, keptDurations.id)), Query.where(Query.eq(keptDurations.id, id)),
    )));
    if (Option.isSome(maybeKept)) {
      const { read, assignment, model, ...durations } = maybeKept.value;
      return Option.some<ReplyTiming>({
        maybeAssignment: Option.fromNullOr(assignment), maybeModel: Option.fromNullOr(model), durations: { maybeRead: Option.fromNullOr(read), ...durations },
      });
    }
    const maybeLines = EffectArray.head(yield* this.database.execute(pipe(
      Query.select({
        key: c.key, messageAt: r.message_at, eyesAt: r.eyes_at, dispatchedAt: sent.dispatched_at, repliedAt: p.added_at, receivedAt: c.found_at, sendingAt: t.sending_at,
      }),
      Query.from(t), Query.innerJoin(p, Query.eq(p.id, t.id)), Query.innerJoin(c, Query.eq(c.key, p.key)),
      Query.innerJoin(sent, Query.eq(sent.delivery, t.delivery)), Query.leftJoin(r, Query.eq(r.key, t.read_key)), Query.where(Query.eq(t.id, id)),
    )));
    if (Option.isNone(maybeLines)) return Option.none<ReplyTiming>();
    const { key, messageAt, eyesAt, ...times } = maybeLines.value;
    return Option.some(threeLinesOf({
      ...times,
      maybeRead: Option.map(Option.all({ messageAt: Option.fromNullOr(messageAt), eyesAt: Option.fromNullOr(eyesAt) }), (read) => ({ key, ...read })),
    }));
  }

  *listingFailed({ source, why, plain, at }: { readonly source: Pick<ICommentSource, 'id' | 'settings'>; readonly why: string; readonly plain: string; readonly at: number }): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* attempt('record a failed listing', this.database.transaction(Effect.gen({ self: this }, function* () {
      const { places, failingSince } = yield* this.kept(source.id);
      const failed = {
        failing_since: Option.getOrElse(failingSince, () => at), failure: why,
        watched: source.settings.map((settings) => afterFailure({ kept: Option.getOrNull(EffectArray.findFirst(places, (one) => one.id === settings.id)), settings, at, reason: plain })),
      };
      yield* this.database.execute(pipe(Query.insert(sources, { source: source.id, ...failed }), Query.onConflict('source', { update: failed })));
      return Option.isNone(failingSince);
    })));
  }

  *watched(source: Pick<ICommentSource, 'id' | 'settings'>): Effect.fn.Return<ReadonlyArray<KeptPlace>, WatchStoreError> {
    const { places } = yield* attempt('read what is watched', Effect.gen(() => this.kept(source.id)));
    return source.settings.map((settings) => asSet({ kept: Option.getOrNull(EffectArray.findFirst(places, (one) => one.id === settings.id)), settings }));
  }

  /** A source's places as the last read left them, none before the first, and since when its reads fail. */
  private *kept(source: string) {
    const maybeRow = EffectArray.head(yield* this.database.execute(pipe(
      Query.select({ watched: sources.watched, failingSince: sources.failing_since }), Query.from(sources), Query.where(Query.eq(sources.source, source)),
    )));
    return {
      places: Option.getOrElse(Option.flatMap(maybeRow, (row) => Option.fromNullOr(row.watched)), () => []),
      failingSince: Option.flatMap(maybeRow, (row) => Option.fromNullOr(row.failingSince)),
    };
  }

  *event(key: string): Effect.fn.Return<Option.Option<KnownEvent>, WatchStoreError> {
    return yield* attempt('read an event', Effect.gen(() => this.queuedEvent(key)));
  }

  private *queuedEvent(key: string) {
    const rows = yield* this.database.execute(pipe(Query.select({ event: EVENT }), Query.from(c), Query.where(Query.and(Query.eq(c.key, key), Query.eq(c.found, 'queued')))));
    return Option.map(EffectArray.head(rows), (row) => row.event);
  }

  *toDeliver(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const { database } = this;
    const waits = yield* attempt('read what to deliver', Effect.gen(function* () {
      const unprepared = yield* database.execute(pipe(
        Query.select({ targetKey: c.target_key, at: c.found_at }), Query.from(c), Query.where(Query.and(Query.eq(c.found, 'queued'), Query.isNull(c.delivery), DELIVERABLE)),
      ));
      const prepared = yield* database.execute(pipe(Query.select({ targetKey: d.target_key, at: d.prepared_at }), Query.from(d), Query.where(UNTOLD)));
      const redrafts = yield* database.execute(PENDING_REDRAFTS);
      return [...unprepared, ...prepared, ...redrafts.map((draft) => ({ targetKey: draft.targetKey, at: draft.checkedAt }))];
    }));
    return [...new Set(waits.toSorted((one, another) => one.at - another.at).map((wait) => wait.targetKey))];
  }

  *undelivered(target: string, delivery?: string): Effect.fn.Return<ReadonlyArray<{ readonly source: string; readonly event: SourceEvent }>, WatchStoreError> {
    return yield* attempt('read what to deliver', Effect.gen({ self: this }, function* () {
      const maybeDelivery = Option.fromUndefinedOr(delivery);
      const rows = yield* this.database.execute(pipe(
        Query.select({ key: c.key, source: c.source }), Query.from(c),
        Query.where(Query.and(
          Query.eq(c.target_key, target), Query.eq(c.found, 'queued'),
          Option.isNone(maybeDelivery) ? Query.isNull(c.delivery) : Query.eq(c.delivery, maybeDelivery.value), DELIVERABLE,
        )),
        Query.orderBy(c.found_at), Query.orderBy(c.rowid),
      ));
      return yield* onDisk(() => rows.map(({ key, source }) => ({ source, event: decodeEvent(this.held.read(heldEvent(key))) })));
    }));
  }

  *answerSettled({ event, delivery, tag, at }: Parameters<ICommentStore['answerSettled']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* attempt('answer a comment in a settled discussion', this.database.transaction(Effect.gen({ self: this }, function* () {
      const maybeDelivery = Option.fromNullOr(delivery);
      const answered = yield* this.database.execute(pipe(
        Query.update(comments, { found: 'settled' as const }),
        Query.where(Query.and(
          Query.eq(comments.key, event.key), Query.eq(comments.found, 'queued'),
          Option.isNone(maybeDelivery) ? Query.isNull(comments.delivery) : Query.eq(comments.delivery, maybeDelivery.value),
        )),
        Query.returning({ key: comments.key }),
      ));
      if (answered.length === 0) return false;
      yield* this.keepSettledReply({ event, tag, at });
      return true;
    })));
  }

  *sentBack(target: string, delivery?: string): Effect.fn.Return<ReadonlyArray<SentBack>, WatchStoreError> {
    return yield* attempt('read the drafts sent back', Effect.gen({ self: this }, function* () {
      const maybeDelivery = Option.fromUndefinedOr(delivery);
      const plan = pipe(SENT_BACK, Query.where(Query.eq(c.target_key, target)), Query.orderBy(s.checked_at), Query.orderBy(s.rowid));
      const drafts = Option.isNone(maybeDelivery)
        ? yield* this.database.execute(pipe(plan, Query.where(Query.and(Query.isNull(s.delivery), CURRENT_REDRAFT))))
        : yield* this.database.execute(pipe(plan, Query.where(Query.eq(s.delivery, maybeDelivery.value))));
      const sentBack: SentBack[] = [];
      for (const { id, event, reasons, update } of drafts) {
        const maybeOwner = isWorkerSource(event.source) && event.kind === 'plan approved'
          ? Option.map(yield* this.worker(event.key), (worker) => worker.owner) : Option.none<string>();
        const maybeUpdate = Option.filter(Option.fromNullOr(update), (kind): kind is Exclude<UpdateKind, 'no update'> => kind !== 'no update');
        sentBack.push(yield* onDisk(() => ({
          ...(this.held.has(heldEvent(event.key)) ? { original: decodeEvent(this.held.read(heldEvent(event.key))).text } : {}),
          post: id, event, draft: this.held.read(heldPost(id)), reasons,
          // The watch's own check-in for a parent that gave no update is never judged, so never sent back.
          ...(Option.isSome(maybeUpdate) ? { update: maybeUpdate.value } : {}),
          ...(Option.isSome(maybeOwner) ? { owner: maybeOwner.value } : {}),
        })));
      }
      return sentBack;
    }));
  }

  *prepare(input: Parameters<ICommentStore['prepare']>[0]): Effect.fn.Return<Delivery, WatchStoreError> {
    const { target, events, sentBack, message, at } = input;
    const maybeQueue = Option.fromUndefinedOr(input.queue);
    const { database } = this;
    const id = keyOf({ of: targetKey(target), id: [...events, ...sentBack].sort().join('\n') });
    return yield* attempt('prepare a delivery', pipe(
      database.transaction(Effect.gen({ self: this }, function* () {
        if (Option.exists(maybeQueue, (queue) => queue.length > 0 && queue !== targetKey(target))
          && (events.length + sentBack.length !== 1 || Option.isSome(yield* this.untoldFor(Option.getOrElse(maybeQueue, () => ''))))) {
          return yield* Effect.fail(new Error('each experiment delivery claims one turn in an idle conversation'));
        }
        for (const key of events) {
          const claimed = yield* database.execute(pipe(
            Query.update(comments, { delivery: id }), Query.where(Query.and(Query.eq(comments.key, key), Query.eq(comments.found, 'queued'), Query.isNull(comments.delivery))),
            Query.returning({ key: comments.key }),
          ));
          if (claimed.length === 0) return yield* Effect.fail(new Error(`${key} is in a delivery already`));
        }
        for (const draft of sentBack) {
          const pending = yield* database.execute(pipe(PENDING_REDRAFTS, Query.where(Query.eq(s.id, draft))));
          if (pending.length === 0) return yield* Effect.fail(new Error(`the draft ${draft} is in a delivery already`));
          yield* database.execute(pipe(Query.update(styles, { delivery: id }), Query.where(Query.eq(styles.id, draft))));
        }
        yield* database.execute(Query.insert(deliveries, { id, target_key: Option.getOrElse(maybeQueue, () => targetKey(target)), target, prepared_at: at }));
        yield* this.dispatch.claim(id);
        yield* onDisk(() => this.held.write({ name: heldMessage(id), text: message }));
        return { id, target, message };
      })),
      // It lost to another prepare: its words are no delivery's, unless that one is the same and waits to be told.
      Effect.tapError(() => Effect.gen({ self: this }, function* () {
        if (!(yield* this.isUntold(id))) yield* onDisk(() => this.held.remove(heldMessage(id)));
      })),
    ));
  }

  private *isUntold(id: string) {
    const rows = yield* this.database.execute(pipe(Query.select({ id: d.id }), Query.from(d), Query.where(Query.and(Query.eq(d.id, id), Query.isNull(d.told_at)))));
    return rows.length > 0;
  }

  private *untoldFor(target: string) {
    const rows = yield* this.database.execute(pipe(
      Query.select({ id: d.id, target: d.target }), Query.from(d), Query.where(Query.and(Query.eq(d.target_key, target), UNTOLD)), Query.orderBy(d.prepared_at), Query.limit(1),
    ));
    return EffectArray.head(rows);
  }

  *untold(target: string): Effect.fn.Return<Option.Option<Delivery>, WatchStoreError> {
    return yield* attempt('read a delivery', Effect.gen({ self: this }, function* () {
      const maybeDelivery = yield* this.untoldFor(target);
      if (Option.isNone(maybeDelivery)) return Option.none();
      const delivery = maybeDelivery.value;
      return Option.some({ ...delivery, message: yield* onDisk(() => this.held.read(heldMessage(delivery.id))) });
    }));
  }

  *deliveryEvents(id: string): Effect.fn.Return<ReadonlyArray<KnownEvent & { withdrawn: boolean }>, WatchStoreError> {
    const { database } = this;
    return yield* attempt('read the events in a delivery', Effect.gen(function* () {
      const carried = yield* database.execute(pipe(
        Query.select({ event: EVENT }), Query.from(c),
        Query.where(Query.or(
          Query.eq(c.delivery, id),
          Query.exists(pipe(Query.select({ value: m.key }), Query.from(m), Query.where(Query.and(Query.eq(m.key, c.key), Query.eq(m.delivery, id))))),
          Query.exists(pipe(
            Query.select({ value: s.id }), Query.from(s), Query.innerJoin(p, Query.eq(p.id, s.id)),
            Query.where(Query.and(Query.eq(p.key, c.key), Query.eq(s.verdict, 'sent back'), Query.eq(s.delivery, id))),
          )),
        )),
        Query.orderBy(c.key),
      ));
      // Recovery is a standalone delivery keyed by the failed run, not the approval's initial delivery.
      const failures = carried.length > 0 ? [] : yield* database.execute(pipe(
        Query.select({ event: EVENT, run: a.run }), Query.from(c), Query.innerJoin(a, Query.eq(a.key, c.key)), Query.innerJoin(d, Query.eq(d.target_key, c.target_key)),
        Query.where(Query.and(Query.eq(d.id, id), Query.eq(a.state, 'failed'), Query.eq(c.source, 'slack'))),
      ));
      const recovered = failures.filter((failure) => recoveryId(failure.event.key, failure.run) === id).slice(0, 1);
      const withdrawals = yield* database.execute(pipe(Query.select({ key: w.key }), Query.from(w), Query.where(Query.eq(w.delivery, id))));
      const withdrawn = new Set(withdrawals.map(({ key }) => key));
      return [...carried, ...recovered].map(({ event }) => ({ ...event, withdrawn: withdrawn.has(event.key) }));
    }));
  }

  *withdraw({ id, keys, whole, at }: { id: string; keys: ReadonlyArray<string>; whole: boolean; at: number }): Effect.fn.Return<void, WatchStoreError> {
    const { database } = this;
    yield* attempt('withdraw stale work', Effect.gen({ self: this }, function* () {
      yield* database.transaction(Effect.gen(function* () {
        for (const key of keys) {
          yield* database.execute(pipe(Query.insert(withdrawals, { delivery: id, key, whole, withdrawn_at: at }), Query.onConflict(['delivery', 'key'], { update: { whole } })));
        }
      }));
      if (!whole) return;
      yield* onDisk(() => { for (const key of keys) this.held.remove(heldEvent(key)); });
      yield* this.releaseDelivery(id);
    }));
  }

  private *releaseDelivery(id: string) {
    const released = yield* this.database.execute(pipe(
      Query.select({ key: c.key }), Query.from(c), Query.where(Query.and(Query.eq(c.delivery, id), Query.or(Query.eq(c.kind, 'plan rejected'), ANSWERED, WITHDRAWN))),
    ));
    const drafts = yield* this.database.execute(pipe(Query.select({ id: s.id }), Query.from(s), Query.where(Query.eq(s.delivery, id))));
    yield* onDisk(() => {
      for (const { key } of released) this.held.remove(heldEvent(key));
      for (const draft of drafts) this.held.remove(heldPost(draft.id));
      this.held.remove(heldMessage(id));
    });
  }

  *recordTold({ id, at }: { readonly id: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('record a delivery', Effect.gen({ self: this }, function* () {
      yield* this.database.execute(pipe(Query.update(deliveries, { told_at: at }), Query.where(Query.and(Query.eq(deliveries.id, id), Query.isNull(deliveries.told_at)))));
      // Discard the batch and any returned drafts. Each unanswered request stays available for its own reminders.
      yield* this.releaseDelivery(id);
    }));
  }

  /** The last worker reported for an approved plan, with when its turn started, its Claim or the report of the later turn that reopened it. */
  private *worker(key: string) {
    const rows = yield* this.database.execute(pipe(
      Query.select({
        attempt: a.attempt, owner: a.owner, task: a.task, node: a.node, provider: a.provider, thread: a.thread, run: a.run, state: a.state,
        claimedAt: a.claimed_at, verifiedPost: a.verified_post,
      }),
      Query.from(a), Query.where(Query.eq(a.key, key)), Query.orderBy(a.attempt, 'desc'), Query.limit(1),
    ));
    return EffectArray.head(rows);
  }

  /** Whether an approval is one a worker can be reported for. */
  private *isAssigned(key: string) {
    const rows = yield* this.database.execute(pipe(
      Query.select({ key: c.key }), Query.from(c),
      Query.where(Query.and(
        Query.eq(c.key, key), Query.eq(c.kind, 'plan approved'), Query.isNotNull(c.delivery),
        Query.or(Query.neq(c.source, 'slack'), Query.and(
          Query.exists(pipe(Query.select({ value: sent.delivery }), Query.from(sent), Query.where(Query.eq(sent.delivery, c.delivery)))), Query.not(WITHDRAWN),
        )),
      )),
    ));
    return rows.length > 0;
  }

  *reportWorker({ key, report, tag, at }: { readonly key: string; readonly report: WorkerReport; readonly tag: string; readonly at: number }):
    Effect.fn.Return<{ readonly id: string } | { readonly refused: string } | { readonly waiting: string }, WatchStoreError> {
    const { database } = this;
    const kept = yield* attempt('record the worker', database.transaction(Effect.gen({ self: this }, function* () {
      const { worker, verified, progress, blocked: blockedWords } = report;
      const maybeEvent = yield* this.queuedEvent(key);
      if (Option.isNone(maybeEvent)) return { refused: 'this approval has no delivery' };
      const event = maybeEvent.value;
      if (!isWorkerSource(event.source) || !(yield* this.isAssigned(key))) return { refused: 'this approval has no delivery' };
      if (Option.exists(yield* this.dispatch.assignmentForOption(key), (assignment) => assignment.startsWith('slack:'))) {
        return { refused: 'only the assigned Slack harness can report this approval' };
      }
      const maybePrevious = yield* this.worker(key);
      const maybeSame = Option.filter(maybePrevious, (previous) => previous.attempt === worker.attempt);
      // A later turn in the same child, after a turn that ended with no Done, such as one a Blocked post ended, reopens the
      // attempt: the person's answer, or another follow-up, started it. So does one after a turn cut off, once its owner goes on with it.
      const reopens = Option.exists(maybeSame, (previous) =>
        ['completed', 'cancelled', 'interrupted'].includes(previous.state) && Option.isNone(Option.fromNullOr(previous.verifiedPost)) && AT_WORK.includes(worker.state)
        && worker.run !== previous.run && worker.run !== report.firstRun);
      if (Option.isSome(maybeSame)) {
        const previous = maybeSame.value;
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
        const failedBeforeClaim = previous.state === 'completed' && Option.isNone(Option.fromNullOr(previous.verifiedPost)) && worker.state === 'failed' && newer;
        if (['failed', 'cancelled', 'interrupted', 'completed'].includes(previous.state) && previous.state !== worker.state && !reopens && !failedBeforeClaim) {
          return { refused: 'this attempt already ended' };
        }
        if (previous.state === 'failed') return { waiting: 'recovery was already requested' };
      } else {
        const next = Option.match(maybePrevious, {
          onNone: () => worker.attempt === 1,
          onSome: (previous) => previous.state === 'failed' && previous.attempt + 1 === worker.attempt && previous.owner === worker.owner && previous.thread === worker.thread,
        });
        const bound = yield* database.execute(pipe(
          Query.select({ key: a.key }), Query.from(a),
          Query.where(Query.or(Query.and(Query.eq(a.thread, worker.thread), Query.neq(a.key, key)), Query.eq(a.task, worker.task), Query.eq(a.run, worker.run))), Query.limit(1),
        ));
        if (!next || bound.length > 0) return { refused: 'stale or conflicting work assignment' };
      }
      const maybeTurnStartedAt = Option.flatMap(maybeSame, (previous) => Option.fromNullOr(previous.claimedAt));
      const maybeRecovery = worker.attempt > 1 ? yield* this.progress.recoveryFor({ key, attempt: worker.attempt - 1 }) : Option.none<string>();
      const missingClaim = Option.isNone(maybeTurnStartedAt) && !confirmsAssignment({
        source: event.source, key, report, recovery: Option.getOrNull(maybeRecovery),
      });
      const maybeVerified = Option.fromUndefinedOr(verified);
      const maybeProgress = Option.fromUndefinedOr(progress);
      const maybeBlockedWords = Option.fromUndefinedOr(blockedWords);
      const maybeStatedModel = Option.fromUndefinedOr(report.statedModel);
      const maybeThreadTitle = Option.fromUndefinedOr(report.threadTitle);
      if (Option.isSome(maybeVerified) && missingClaim) return { refused: 'report the running worker before completion' };
      if (Option.isSome(maybeBlockedWords) && missingClaim) return { refused: 'report the running worker before its Blocked post' };
      if (Option.isSome(maybeBlockedWords) && Option.exists(maybeSame, (previous) => Option.isSome(Option.fromNullOr(previous.verifiedPost)))) {
        return { refused: 'this plan has its Done already' };
      }
      const maybeFound: Option.Option<UpdateAnswer> = Option.isSome(maybeProgress)
        ? Option.some(yield* this.progressAnswer({ key, attempt: worker.attempt, turnStartedAt: maybeTurnStartedAt, words: maybeProgress.value, tag }))
        : Option.isSome(maybeBlockedWords)
          ? Option.some(yield* this.blockedAnswer({ run: worker.run, words: maybeBlockedWords.value, tag }))
          : Option.none();
      // Words that name no model are sent back: they get a post of their own, so the same words naming one are not that post.
      const maybeAnswer = Option.map(maybeFound, (found) => (
        found.kind === 'answers' && Option.isSome(maybeStatedModel) && Option.isNone(maybeStatedModel.value)
          ? { ...found, id: keyOf({ of: found.id, id: 'no model' }) } : found
      ));
      if (Option.isSome(maybeAnswer) && maybeAnswer.value.kind === 'answered') return { id: maybeAnswer.value.id };
      if (Option.isSome(maybeAnswer) && maybeAnswer.value.kind === 'refused') return { refused: maybeAnswer.value.why };
      const firstClaim = worker.state === 'running' && Option.isNone(maybeTurnStartedAt);
      if (firstClaim && Option.isSome(maybeThreadTitle)) {
        const maybeCount = overlongTitle(maybeThreadTitle.value);
        if (Option.isSome(maybeCount)) return { refused: `${titleLengthFailure(maybeCount.value)} Use the same worker and attempt.` };
      }
      const maybeClaimedNow = worker.state === 'running' ? Option.some(at) : Option.none<number>();
      if (Option.isSome(maybeSame)) {
        const previous = maybeSame.value;
        yield* database.execute(pipe(
          Query.update(attempts, {
            // Once an attempt has a verified completion, its run changes only with new verified evidence.
            run: Option.isNone(Option.fromNullOr(previous.verifiedPost)) ? worker.run : previous.run, state: worker.state, reported_at: at,
            // The reopened turn's check-ins count from its start.
            claimed_at: reopens ? at : Option.getOrNull(Option.orElse(Option.fromNullOr(previous.claimedAt), () => maybeClaimedNow)),
          }),
          Query.where(Query.and(Query.eq(attempts.key, key), Query.eq(attempts.attempt, worker.attempt))),
        ));
      } else {
        yield* database.execute(Query.insert(attempts, {
          key, attempt: worker.attempt, owner: worker.owner, task: worker.task, node: worker.node, provider: worker.provider, thread: worker.thread, run: worker.run,
          state: worker.state, claimed_at: Option.getOrNull(maybeClaimedNow), reported_at: at,
        }));
      }
      if (!AT_WORK.includes(worker.state)) yield* this.endProgress({ key, at });
      if (Option.isSome(maybeAnswer) && maybeAnswer.value.kind === 'answers') {
        const answer = maybeAnswer.value;
        yield* this.keepUpdate({
          id: answer.id, key, text: answer.text, update: answer.update, covers: answer.covers, at,
          ...(Option.isSome(maybeStatedModel) ? { statedModel: maybeStatedModel.value } : {}),
        });
        // A redraft of a check-in Check style sent back stands for its request in place of the draft.
        if (Option.isSome(answer.request)) {
          if (Option.isNone(answer.request.value.closedAt)) yield* this.closeProgress({ request: answer.request.value, outcome: 'reported', post: Option.some(answer.id), at });
          else yield* this.progress.redrafted({ id: answer.request.value.id, post: answer.id });
        }
        return { id: answer.id };
      }
      if (worker.state === 'failed') {
        // A recovery is a new operation, retried under one delivery ID even after a lost webhook response.
        const delivery = recoveryId(key, worker.run);
        const message = recoveryMessage({ key, url: event.url, worker, delivery });
        yield* onDisk(() => this.held.write({ name: heldMessage(delivery), text: message }));
        yield* database.execute(Query.insert(deliveries, { id: delivery, target_key: targetKey(event.target), target: event.target, prepared_at: at }));
        yield* this.progress.trackRecovery({ key, attempt: worker.attempt, delivery });
        return { waiting: 'recovery was queued for the owning thread' };
      }
      if (worker.state === 'running') {
        const text = asAgents({ text: ACKNOWLEDGEMENT, opening: Option.getOrNull(Option.none<string>()), tag });
        const id = yield* this.keepPost({ key, purpose: 'acknowledgement', text, at });
        if (firstClaim && Option.isSome(maybeThreadTitle)) yield* this.titles.suggest({ id, name: maybeThreadTitle.value, attempt: worker.attempt });
        return { id };
      }
      if (Option.isNone(maybeVerified)) return { waiting: `the worker is ${worker.state} without verified completion` };
      const verifiedReport = maybeVerified.value;
      const text = asAgents({ text: verifiedReport.words, opening: Option.getOrNull(Option.none<string>()), tag });
      const maybeVerifiedImages = Option.fromUndefinedOr(verifiedReport.images);
      const draft = {
        key, purpose: 'reply' as const, text,
        ...(Option.isSome(maybeVerifiedImages) ? { images: maybeVerifiedImages.value } : {}),
        ...(Option.isSome(maybeStatedModel) ? { statedModel: maybeStatedModel.value } : {}),
      };
      const maybeExisting = yield* this.activeReply({ key, kind: Option.none() });
      if (Option.isSome(maybeExisting)) {
        const existing = maybeExisting.value;
        return existing.id === (yield* this.postFor(draft)).id
          ? { id: existing.id }
          : { refused: alreadyHas({ kind: Option.none(), url: Option.fromNullOr(existing.url) }) };
      }
      const id = yield* this.keepPost({ ...draft, at });
      yield* database.execute(pipe(
        Query.update(attempts, { run: worker.run, commit_url: verifiedReport.commit, evidence: verifiedReport.evidence, verified_post: id }),
        Query.where(Query.and(Query.eq(attempts.key, key), Query.eq(attempts.attempt, worker.attempt))),
      ));
      return { id };
    })));
    yield* attempt('release superseded drafts', Effect.gen(() => this.forgetSuperseded(Option.some(key))));
    return kept;
  }

  /** The first reply to a comment that still stands, of one kind or (`Option.none()`) of any. */
  private *activeReply({ key, kind }: { readonly key: string; readonly kind: Option.Option<ReplyKind> }) {
    const replies = yield* this.database.execute(pipe(
      Query.select({ id: post.id, url: post.posted_url, kind: k.kind }), Query.from(post), Query.leftJoin(k, Query.eq(k.id, post.id)),
      Query.where(Query.and(Query.eq(post.key, key), Query.eq(post.purpose, 'reply'), ACTIVE_POST)), Query.orderBy(post.rowid),
    ));
    return EffectArray.findFirst(replies, (reply) => Option.isNone(kind) || Option.contains(Option.fromNullOr(reply.kind), kind.value));
  }

  /**
   * What a check-in's words answer, posted under the prefix of their request's hour: the plan's open request for the attempt,
   * or the one whose check-in Check style sent back or refused, with the post they are kept as. Where the watch asked for none,
   * or the request was answered already, a retry of the words that answered it gets their post, and any other words why they
   * make none. `turnStartedAt` is none before the attempt's Claim. Inside `reportWorker`'s transaction.
   */
  private *progressAnswer({ key, attempt: worked, turnStartedAt, words, tag }: {
    readonly key: string; readonly attempt: number; readonly turnStartedAt: Option.Option<number>; readonly words: string; readonly tag: string;
  }) {
    const refused = (why: string): UpdateAnswer => ({ kind: 'refused', why });
    if (Option.isNone(turnStartedAt)) return refused('report the running worker before its check-in');
    const maybeAsked = yield* this.progress.latest(key);
    if (Option.isNone(maybeAsked) || maybeAsked.value.attempt !== worked
      || Option.contains(maybeAsked.value.outcome, 'work ended') || Option.contains(maybeAsked.value.outcome, 'not watched')) {
      return refused('no check-in is asked for now: the watch asks the owning parent for one an hour after a worker turn starts, and an hour after each check-in');
    }
    const asked = maybeAsked.value;
    const text = checkIn({ hours: checkInHours({ turnStartedAt: turnStartedAt.value, askedAt: asked.askedAt }), words, tag });
    const id = updateId({ covers: asked.id, text });
    const answers: UpdateAnswer = { kind: 'answers', update: 'check-in', covers: asked.id, request: Option.some(asked), id, text };
    if (Option.isNone(asked.closedAt)) return answers;
    if (Option.contains(asked.post, id)) return { kind: 'answered', id } satisfies UpdateAnswer;
    const maybeGiven = Option.isNone(asked.post) ? Option.none() : EffectArray.head(yield* this.database.execute(pipe(
      Query.select({ url: post.posted_url, stands: ACTIVE_POST }), Query.from(post), Query.where(Query.eq(post.id, asked.post.value)),
    )));
    if (Option.contains(asked.outcome, 'reported') && Option.isSome(asked.post) && !Option.exists(maybeGiven, (given) => given.stands)) return answers;
    const where = Option.match(Option.flatMap(maybeGiven, (given) => Option.fromNullOr(given.url)), {
      onNone: () => 'waiting to be posted', onSome: (url) => `at ${url}`,
    });
    return refused(Option.contains(asked.outcome, 'fallback')
      ? `this hour's check-in says you gave no update, ${where}, since no report came within ${PROGRESS_REPORT_WITHIN_SECONDS / 60} minutes: report again when the watch next asks`
      : `this hour's check-in is already ${where}`);
  }

  /**
   * What a Blocked report's words answer: the worker run that ended, `run`, with the post they are kept as. The same words
   * again get that post, and other words, while that run's Blocked post stands, why they make none. Inside `reportWorker`'s
   * transaction.
   */
  private *blockedAnswer({ run: ended, words, tag }: { readonly run: string; readonly words: string; readonly tag: string }) {
    const text = blocked({ words, tag });
    const id = updateId({ covers: ended, text });
    if (yield* this.isKept(id)) return { kind: 'answered', id } satisfies UpdateAnswer;
    const maybeStanding = EffectArray.head(yield* this.database.execute(pipe(
      Query.select({ url: post.posted_url }), Query.from(post), Query.innerJoin(u, Query.eq(u.id, post.id)),
      Query.where(Query.and(Query.eq(u.covers, ended), ACTIVE_POST)), Query.orderBy(post.rowid), Query.limit(1),
    )));
    if (Option.isSome(maybeStanding)) {
      const where = Option.match(Option.fromNullOr(maybeStanding.value.url), { onNone: () => 'waiting to be posted', onSome: (url) => `at ${url}` });
      return { kind: 'refused', why: `this turn's Blocked post is already ${where}` } satisfies UpdateAnswer;
    }
    return { kind: 'answers', update: 'blocked', covers: ended, request: Option.none(), id, text } satisfies UpdateAnswer;
  }

  /** Keeps an update's words as the post `id`, once, with what it is and what it covers. */
  private *keepUpdate({ id, key, text, update, covers, at, statedModel }: {
    readonly id: string; readonly key: string; readonly text: string; readonly update: UpdateKind; readonly covers: string; readonly at: number;
    readonly statedModel?: Option.Option<string>;
  }) {
    if (yield* this.isKept(id)) return;
    yield* onDisk(() => this.held.write({ name: heldPost(id), text }));
    yield* this.database.execute(Query.insert(posts, { id, key, purpose: 'progress' as const, added_at: at }));
    yield* this.database.execute(Query.insert(updates, { id, kind: update, covers }));
    const maybeStatedModel = Option.fromUndefinedOr(statedModel);
    if (Option.isSome(maybeStatedModel)) yield* this.keepStatedModel({ id, statedModel: maybeStatedModel.value });
  }

  /** Keeps the model an agent's words named for the post they are kept as, or that they named none. */
  private *keepStatedModel({ id, statedModel }: { readonly id: string; readonly statedModel: Option.Option<string> }) {
    yield* this.database.execute(Query.insert(postModels, { post_id: id, model: Option.getOrNull(statedModel) }));
  }

  /** Closes a request, and lets go of the words of its delivery where that was never told: no report could answer it now. */
  private *closeProgress({ request, outcome, post: update, at }: {
    readonly request: ProgressRequest; readonly outcome: ProgressOutcome; readonly post: Option.Option<string>; readonly at: number;
  }) {
    yield* this.progress.close({ id: request.id, outcome, post: update, at });
    if (Option.isSome(request.delivery) && (yield* this.isUntold(request.delivery.value))) yield* this.removeOnceCommitted(heldMessage(request.delivery.value));
  }

  /** Inside a transaction: a rollback keeps the file its rows still name. */
  private removeOnceCommitted(name: string) {
    return this.database.afterCommit(Effect.sync(() => this.held.remove(name)));
  }

  /**
   * A worker turn ended: the plan's open request is closed, and no check-in of it not posted yet ever is, so none follows the
   * report of that end. A Blocked post is that report, and is posted.
   */
  private *endProgress({ key, at }: { readonly key: string; readonly at: number }) {
    const maybeOpen = yield* this.progress.open(key);
    if (Option.isSome(maybeOpen)) yield* this.closeProgress({ request: maybeOpen.value, outcome: 'work ended', post: Option.none(), at });
    const refused = yield* this.database.execute(pipe(
      Query.update(posts, { refused: 'the worker turn ended before this check-in was posted' }),
      Query.where(Query.and(
        Query.eq(posts.key, key), Query.eq(posts.purpose, 'progress'), Query.isNull(posts.posted_at), Query.isNull(posts.refused),
        Query.exists(pipe(Query.select({ value: u.id }), Query.from(u), Query.where(Query.and(Query.eq(u.id, posts.id), Query.neq(u.kind, 'blocked'))))),
      )),
      Query.returning({ id: posts.id }),
    ));
    for (const { id } of refused) yield* this.removeOnceCommitted(heldPost(id));
  }

  private *requestsIn(source: string, conversation: string) {
    const rows = yield* this.database.execute(pipe(
      Query.select({
        event: EVENT, delivery: d.id, toldAt: d.told_at, sentAt: sent.dispatched_at, withdrawnAt: w.withdrawn_at, whole: w.whole,
        routed: Query.exists(pipe(Query.select({ value: route.key }), Query.from(route), Query.where(Query.eq(route.key, c.key)))),
        replied: Query.exists(pipe(
          Query.select({ value: other.id }), Query.from(other), Query.where(Query.and(Query.eq(other.key, c.key), Query.in(other.purpose, 'reply', 'edit', 'settled'))),
        )),
        startMessageKept: Query.exists(pipe(
          Query.select({ value: other.id }), Query.from(other), Query.where(Query.and(Query.eq(other.key, c.key), Query.eq(other.purpose, 'acknowledgement'))),
        )),
        checkInsStopped: Query.exists(pipe(
          Query.select({ value: q.id }), Query.from(q),
          Query.where(Query.and(
            Query.eq(q.key, c.key), Query.eq(q.outcome, 'not watched'),
            Query.eq(q.attempt, Query.scalar(pipe(Query.select({ value: Function.max(latest.attempt) }), Query.from(latest), Query.where(Query.eq(latest.key, c.key))))),
          )),
        )),
      }),
      Query.from(c), Query.innerJoin(e, Query.eq(e.key, c.key)), Query.innerJoin(d, Query.eq(d.id, c.delivery)),
      Query.leftJoin(sent, Query.eq(sent.delivery, d.id)), Query.leftJoin(w, Query.and(Query.eq(w.key, c.key), Query.eq(w.delivery, d.id))),
      Query.where(Query.and(
        Query.eq(e.source, source), Query.eq(e.conversation, conversation), Query.eq(c.found, 'queued'), Query.notIn(c.kind, 'plan rejected', 'reaction'),
        Query.not(Query.exists(pipe(
          Query.select({ value: otherWithdrawal.key }), Query.from(otherWithdrawal),
          Query.where(Query.and(Query.eq(otherWithdrawal.key, c.key), Query.neq(otherWithdrawal.delivery, d.id))),
        ))),
      )),
    ));
    const requests: ThreadRequest[] = [];
    for (const { event, delivery, replied, startMessageKept, checkInsStopped, toldAt, sentAt, withdrawnAt, whole, routed } of rows) {
      const maybeBecame = handedOver({
        kind: event.kind, toldAt: Option.fromNullOr(toldAt), sentAt: Option.fromNullOr(sentAt),
        withdrawnAt: Option.fromNullOr(withdrawnAt), whole: Option.fromNullOr(whole), routed,
      });
      if (Option.isNone(maybeBecame)) continue;
      const assignment: Assignment = Option.getOrElse(
        Option.map(yield* this.dispatch.existingOwner(source, event), (owner) => owner.assignment),
        () => T3_VARIANT,
      );
      requests.push({ conversation, event, delivery, assignment, handedOver: maybeBecame.value, replied, startMessageKept, checkInsStopped });
    }
    return requests;
  }

  /** The request as it was read, where nothing has changed for it since: its reply can land while its source is asked. */
  private *stillStands(request: ThreadRequest) {
    return (yield* this.requestsIn(request.event.source, request.conversation)).some((now) => now.event.key === request.event.key && now.delivery === request.delivery
      && now.assignment === request.assignment && now.handedOver === request.handedOver && !now.replied);
  }

  private *nothingGetsReport({ event, assignment, handedOver: became }: ThreadRequest) {
    const { database } = this;
    const { key } = event;
    const asked = yield* database.execute(pipe(Query.select({ key: repairs.key }), Query.from(repairs), Query.where(Query.eq(repairs.key, key))));
    if (asked.length > 0) return false;
    const maybeWorker = yield* this.worker(key);
    if (draftedByHarness({ event, assignment })) {
      if ((became !== 'told' && !assignment.startsWith('slack:')) || Option.isSome(maybeWorker)) return false;
      const reminded = yield* database.execute(pipe(
        Query.select({ key: m.key }), Query.from(m), Query.where(Query.and(Query.eq(m.key, key), Query.isNull(m.cancelled_at))), Query.limit(1),
      ));
      return reminded.length === 0 && !(yield* this.settlements.isInSettledDiscussion(key));
    }
    // A reminder asks for every other report in time, but none asks after a worker turn that was cut off.
    return became === 'told' && Option.exists(maybeWorker, (worker) => worker.state === 'cancelled' || worker.state === 'interrupted');
  }

  *threadRequests(source: string, conversation: string): Effect.fn.Return<ReadonlyArray<ThreadRequest>, WatchStoreError> {
    return yield* attempt('read the requests in a thread', Effect.gen(() => this.requestsIn(source, conversation)));
  }

  *lacksReportRequest(request: ThreadRequest): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* attempt('check for a missing report', Effect.gen(() => this.nothingGetsReport(request)));
  }

  *requestReport(request: ThreadRequest, text: string, at: number): Effect.fn.Return<boolean, WatchStoreError> {
    const { database } = this;
    return yield* attempt('queue the missing report', database.transaction(Effect.gen({ self: this }, function* () {
      const { event, delivery, assignment } = request;
      if (!(yield* this.stillStands(request)) || !(yield* this.nothingGetsReport(request))) return false;
      if (draftedByHarness({ event, assignment })) {
        const maybeOwner = yield* this.dispatch.existingOwner(event.source, event);
        if (Option.isSome(maybeOwner) && Option.isNone(yield* this.dispatch.assignmentForOption(event.key))) {
          yield* this.dispatch.attach(event.source, event);
          yield* database.execute(pipe(Query.update(comments, { target_key: maybeOwner.value.queue }), Query.where(Query.eq(comments.key, event.key))));
        }
        if (!this.held.has(heldEvent(event.key))) yield* this.holdAgain({ event, text });
      }
      yield* database.execute(Query.insert(repairs, { key: event.key, original: delivery, observed_at: at }));
      // Something newer, such as a rejection of the plan, can rule the report out: then nothing is asked, now or later.
      const waits = yield* database.execute(pipe(Query.select({ key: waiting.key }), Query.from(waiting), Query.where(Query.eq(waiting.key, event.key))));
      if (waits.length > 0) return true;
      yield* database.execute(pipe(Query.delete(repairs), Query.where(Query.eq(repairs.key, event.key))));
      return false;
    })));
  }

  *deliverAgain(request: ThreadRequest, text: string): Effect.fn.Return<boolean, WatchStoreError> {
    const { database } = this;
    return yield* attempt('deliver a withdrawn approval', database.transaction(Effect.gen({ self: this }, function* () {
      const { event, delivery } = request;
      if (request.handedOver !== 'never sent' || !(yield* this.stillStands(request))) return false;
      yield* this.holdAgain({ event, text });
      yield* database.execute(pipe(Query.delete(withdrawals), Query.where(Query.and(Query.eq(withdrawals.delivery, delivery), Query.eq(withdrawals.key, event.key)))));
      yield* database.execute(pipe(Query.delete(runs), Query.where(Query.and(Query.eq(runs.delivery, delivery), Query.eq(runs.key, event.key)))));
      yield* database.execute(pipe(Query.update(comments, { delivery: Option.getOrNull(Option.none<string>()) }), Query.where(Query.eq(comments.key, event.key))));
      // Once nothing is in it any more and it was never sent, the same comments again make the same delivery.
      yield* database.execute(pipe(
        Query.delete(deliveries),
        Query.where(Query.and(
          Query.eq(deliveries.id, delivery), Query.isNull(deliveries.told_at),
          Query.not(Query.exists(pipe(Query.select({ value: c.key }), Query.from(c), Query.where(Query.eq(c.delivery, deliveries.id))))),
          Query.not(Query.exists(pipe(Query.select({ value: w.key }), Query.from(w), Query.where(Query.eq(w.delivery, deliveries.id))))),
          Query.not(Query.exists(pipe(Query.select({ value: s.id }), Query.from(s), Query.where(Query.eq(s.delivery, deliveries.id))))),
          Query.not(Query.exists(pipe(Query.select({ value: sent.delivery }), Query.from(sent), Query.where(Query.eq(sent.delivery, deliveries.id))))),
        )),
      ));
      return true;
    })));
  }

  /** Holds a request's words again, from its thread: they were let go once it was handed over or withdrawn. */
  private holdAgain({ event, text }: { readonly event: KnownEvent; readonly text: string }) {
    const restored: SourceEvent = {
      ...event, text, title: '',
      where: Option.getOrNull(Option.none<string>()),
      conversation: Option.getOrNull(Option.none<ReadonlyArray<{ readonly author: string; readonly text: string }>>()),
    };
    return onDisk(() => this.held.write({ name: heldEvent(event.key), text: JSON.stringify(restored) }));
  }

  *remindersDue(now: number, watched: ReminderSources): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const due = yield* attempt('list unanswered deliveries', this.database.execute(pipe(
      Query.select({ event: EVENT, legacy: LEGACY_COMMENT }), Query.from(c), Query.innerJoin(waiting, Query.eq(waiting.key, c.key)),
      Query.where(dueAt(now)), Query.orderBy(waiting.since), Query.orderBy(c.key),
    )));
    return due.filter((request) => acceptsReminder(watched, request)).map(({ event }) => event.key);
  }

  private *reminderEvent(key: string) {
    const rows = yield* this.database.execute(pipe(REMINDER_EVENTS, Query.where(Query.and(Query.eq(c.key, key), Query.eq(c.found, 'queued')))));
    return EffectArray.head(rows);
  }

  /** Whether three reminders of a comment were delivered and nothing came back. */
  private *isDelayed(key: string) {
    const rows = yield* this.database.execute(pipe(Query.select({ key: waiting.key }), Query.from(waiting), Query.where(Query.and(Query.eq(waiting.key, key), DELAYED))));
    return rows.length > 0;
  }

  *remind({ key, now, tag, sources: watched }: Parameters<ICommentStore['remind']>[0]): Effect.fn.Return<Option.Option<{ readonly delivery: string; readonly target: string }>, WatchStoreError> {
    const { database } = this;
    const maybeTag = Option.fromUndefinedOr(tag);
    return yield* attempt('request a missing reply', database.transaction(Effect.gen({ self: this }, function* () {
      const maybeDue = EffectArray.head(yield* database.execute(reminderDue({ key, now })));
      const maybeReminded = yield* this.reminderEvent(key);
      if (Option.isNone(maybeDue) || Option.isNone(maybeReminded)) return Option.none();
      const due = maybeDue.value;
      const reminded = maybeReminded.value;
      const maybeOriginal = Option.fromNullOr(due.original);
      if (Option.isNone(maybeOriginal) || !acceptsReminder(watched, reminded) || Option.isSome(yield* this.untoldFor(due.target_key))) return Option.none();
      const { event } = reminded;
      const sequence = Option.getOrElse(Option.fromNullOr(due.last), () => 0) + 1;
      const delivery = keyOf({ of: key, id: `reminder-${sequence}` });
      // Older releases deleted the request at Tell. Their reminders still have the link and original delivery ID.
      const maybeWords = yield* onDisk(() => (this.held.has(heldEvent(key)) ? Option.some(decodeEvent(this.held.read(heldEvent(key))).text) : Option.none<string>()));
      const request = {
        original: maybeOriginal.value, words: Option.getOrUndefined(maybeWords), refusal: due.refusal,
        reasons: Option.getOrElse(Option.fromNullOr(due.reasons), () => []),
      };
      const maybeReminderWorker: Option.Option<Worker> = event.kind === 'plan approved' ? yield* this.worker(key) : Option.none();
      const text = event.kind === 'plan approved' && Option.exists(yield* this.dispatch.assignmentForOption(key), (assignment) => assignment.startsWith('slack:'))
        ? harnessReportReminder(request)
        : reminderMessage({
          ...request, event, delivery, correction: due.correction,
          worker: Option.getOrNull(maybeReminderWorker),
        });
      // The third confirmed reminder has had its full interval to receive a response. The fourth and later prompts continue.
      // A legacy delivery receipt alone cannot rule out an answer posted outside the tracked reply path.
      if ((!reminded.legacy || Option.isSome(maybeWords)) && (yield* this.isDelayed(key))) {
        const id = keyOf({ of: key, id: 'delay' });
        if (!(yield* this.isKept(id))) {
          yield* onDisk(() => this.held.write({ name: heldPost(id), text: asAgents({ text: DELAY_NOTICE, opening: event.opening, tag: Option.getOrElse(maybeTag, () => '') }) }));
          yield* database.execute(Query.insert(posts, { id, key, purpose: 'delay' as const, added_at: now }));
        }
      }
      yield* database.execute(Query.insert(deliveries, { id: delivery, target_key: due.target_key, target: event.target, prepared_at: now }));
      yield* database.execute(Query.insert(reminders, { delivery, key, sequence, since: due.since }));
      yield* this.dispatch.claim(delivery);
      yield* onDisk(() => this.held.write({
        name: heldMessage(delivery),
        text: Option.match(Option.filter(maybeTag, (value) => value.length > 0), { onNone: () => text, onSome: (value) => withoutTag({ text, tag: value }) }),
      }));
      return Option.some({ target: due.target_key, delivery });
    })));
  }

  *delayNotice(key: string, watched: ReminderSources): Effect.fn.Return<'post' | 'wait' | 'obsolete', WatchStoreError> {
    const maybeReminded = yield* attempt('recheck the missing reply', Effect.gen({ self: this }, function* () {
      return (yield* this.isDelayed(key)) ? yield* this.reminderEvent(key) : Option.none<ReminderEvent>();
    }));
    if (Option.isNone(maybeReminded)) return 'obsolete';
    // After a restart the source may still be waiting for its first successful listing.
    return acceptsReminder(watched, maybeReminded.value) ? 'post' : 'wait';
  }

  *cancelObsoleteReminder({ id, now, sources: watched }: Parameters<ICommentStore['cancelObsoleteReminder']>[0]): Effect.fn.Return<boolean, WatchStoreError> {
    const { database } = this;
    return yield* attempt('check a queued reminder', Effect.gen({ self: this }, function* () {
      const cancelled = yield* database.transaction(Effect.gen(function* () {
        const maybeReminded = EffectArray.head(yield* database.execute(pipe(
          REMINDER_EVENTS, Query.innerJoin(m, Query.eq(m.key, c.key)), Query.where(Query.and(Query.eq(m.delivery, id), Query.isNull(m.cancelled_at))),
        )));
        if (Option.isNone(maybeReminded)) return false;
        const reminded = maybeReminded.value;
        // A turn already sent to the comment's own conversation is reconciled there.
        const exclusive = yield* database.execute(pipe(
          Query.select({ key: run.key }), Query.from(run), Query.innerJoin(sent, Query.eq(sent.delivery, run.delivery)), Query.innerJoin(d, Query.eq(d.id, run.delivery)),
          Query.where(Query.and(Query.eq(run.delivery, id), Query.neq(d.target_key, targetKey(reminded.event.target)))),
        ));
        if (exclusive.length > 0) return false;
        const stopped = acceptsReminder(watched, reminded) ? yield* database.execute(cancelObsolete({ id, now })) : yield* database.execute(pipe(
          Query.update(reminders, { cancelled_at: now }), Query.where(Query.and(Query.eq(reminders.delivery, id), Query.isNull(reminders.cancelled_at))),
          Query.returning({ key: reminders.key }),
        ));
        return stopped.length > 0;
      }));
      if (cancelled) yield* onDisk(() => this.held.remove(heldMessage(id)));
      return cancelled;
    }));
  }

  *askForProgress({ key, now }: { readonly key: string; readonly now: number }): Effect.fn.Return<Option.Option<{ readonly delivery: string; readonly target: string }>, WatchStoreError> {
    const kept = yield* attempt('ask for progress', this.database.transaction(Effect.gen({ self: this }, function* () {
      const maybeDue = yield* this.progress.dueFor({ key, now });
      const maybeEvent = yield* this.queuedEvent(key);
      const maybeWorker = yield* this.worker(key);
      if (Option.isNone(maybeDue) || maybeDue.value.due !== 'ask' || Option.isNone(maybeEvent) || Option.isNone(maybeWorker) || maybeWorker.value.attempt !== maybeDue.value.attempt) {
        return Option.none();
      }
      const event = maybeEvent.value;
      const worker = maybeWorker.value;
      const delivery = yield* this.progress.nextRequest(key);
      const target = targetKey(event.target);
      yield* onDisk(() => this.held.write({ name: heldMessage(delivery), text: progressRequestMessage({ key, url: event.url, worker, delivery }) }));
      yield* this.database.execute(Query.insert(deliveries, { id: delivery, target_key: target, target: event.target, prepared_at: now }));
      yield* this.progress.ask({ id: delivery, key, attempt: worker.attempt, at: now });
      return Option.some({ delivery, target });
    })));
    yield* attempt('release superseded drafts', Effect.gen(() => this.forgetSuperseded(Option.some(key))));
    return kept;
  }

  *fallBackProgress({ key, tag, now }: { readonly key: string; readonly tag: string; readonly now: number }): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return yield* attempt('keep the check-in for a parent that gave no update', this.database.transaction(Effect.gen({ self: this }, function* () {
      const maybeDue = yield* this.progress.dueFor({ key, now });
      const maybeRequest = yield* this.progress.open(key);
      if (Option.isNone(maybeDue) || maybeDue.value.due !== 'fall back' || Option.isNone(maybeRequest)) return Option.none();
      const request = maybeRequest.value;
      const maybeStartedAt = Option.flatMap(EffectArray.head(yield* this.database.execute(pipe(
        Query.select({ startedAt: a.claimed_at }), Query.from(a), Query.where(Query.and(Query.eq(a.key, key), Query.eq(a.attempt, request.attempt))),
      ))), (turn) => Option.fromNullOr(turn.startedAt));
      if (Option.isNone(maybeStartedAt)) return Option.none();
      const text = checkInWithoutUpdate({ hours: checkInHours({ turnStartedAt: maybeStartedAt.value, askedAt: request.askedAt }), tag });
      const id = updateId({ covers: request.id, text });
      yield* this.keepUpdate({ id, key, text, update: 'no update', covers: request.id, at: now });
      yield* this.closeProgress({ request, outcome: 'fallback', post: Option.some(id), at: now });
      return Option.some(id);
    })));
  }

  *addPost(input: Parameters<ICommentStore['addPost']>[0]): Effect.fn.Return<string, WatchStoreError | ReplyKindTaken> {
    const outcome = yield* attempt('keep a post to be made', this.database.transaction(Effect.gen({ self: this }, function* () {
      const maybeEvent = yield* this.queuedEvent(input.key);
      if (Option.isNone(maybeEvent)) return yield* Effect.fail(new Error(`${input.key} is no comment in the queue`));
      if (input.purpose === 'reply') {
        // A like gets one reply. Any other message gets one reply of each kind, from whichever agent hands each over first.
        const maybeKind: Option.Option<ReplyKind> = maybeEvent.value.kind === 'reaction' ? Option.none() : Option.some(yield* this.replyKindOf(input));
        const maybeFirst = yield* this.activeReply({ key: input.key, kind: maybeKind });
        // The same words again are that reply, as a retry is. Other words never get its link: they are refused.
        if (Option.isSome(maybeFirst) && maybeFirst.value.id !== (yield* this.postFor(input)).id) {
          return { kind: 'taken' as const, plain: alreadyHas({ kind: maybeKind, url: Option.fromNullOr(maybeFirst.value.url) }) };
        }
      }
      return { kind: 'kept' as const, id: yield* this.keepPost(input) };
    })));
    yield* attempt('release superseded drafts', Effect.gen(() => this.forgetSuperseded(Option.some(input.key))));
    if (outcome.kind === 'taken') return yield* Effect.fail(new ReplyKindTaken({ plain: outcome.plain }));
    return outcome.id;
  }

  /** A reply's kind: an addendum where its words open with the prefix for the plan pending when its comment was found, else a plan or an answer. */
  private *replyKindOf({ key, text }: { readonly key: string; readonly text: string }) {
    const maybePending = EffectArray.head(yield* this.database.execute(pipe(
      Query.select({ url: pendingPlans.plan_url }), Query.from(pendingPlans), Query.where(Query.eq(pendingPlans.key, key)),
    )));
    const kind: ReplyKind = Option.exists(maybePending, (pending) => updatesPlan({ words: text, plan: pending.url })) ? 'addendum' : isPlan(text) ? 'plan' : 'answer';
    return kind;
  }

  private *isKept(id: string) {
    const rows = yield* this.database.execute(pipe(Query.select({ id: p.id }), Query.from(p), Query.where(Query.eq(p.id, id))));
    return rows.length > 0;
  }

  /**
   * The post words are kept as: the one kept before with the same words, or, with a title too long to suggest or no model
   * named, one of their own, since a draft sent back for either must not reserve the receipt for a corrected one with
   * identical words.
   */
  private *postFor({ key, purpose, text, threadTitle, images, statedModel }: Omit<KeptPost, 'at'>) {
    const maybeImages = Option.fromUndefinedOr(images);
    const id = purpose === 'acknowledgement' || purpose === 'settled'
      ? keyOf({ of: key, id: purpose })
      : Option.isSome(maybeImages) ? keyOf({ of: replyId(key, text), id: JSON.stringify(maybeImages.value) }) : replyId(key, text);
    const maybeThreadTitle = Option.fromUndefinedOr(threadTitle);
    const maybeCount = Option.flatMap(maybeThreadTitle, overlongTitle);
    const maybeStatedModel = Option.fromUndefinedOr(statedModel);
    const missingModel = Option.isSome(maybeStatedModel) && Option.isNone(maybeStatedModel.value);
    if ((Option.isNone(maybeCount) && !missingModel) || (yield* this.isKept(id))) return { id, maybeCount };
    return {
      id: keyOf({
        of: id,
        id: [...(Option.isSome(maybeCount) && Option.isSome(maybeThreadTitle) ? [`title\n${maybeThreadTitle.value}`] : []), ...(missingModel ? ['no model'] : [])].join('\n'),
      }),
      maybeCount,
    };
  }

  /** Keeps the watch's fixed reply to a comment in a settled discussion. */
  private *keepSettledReply({ event, tag, at }: { readonly event: Pick<SourceEvent, 'key' | 'opening'>; readonly tag: string; readonly at: number }) {
    yield* this.keepPost({ key: event.key, purpose: 'settled', text: asAgents({ text: SETTLED_REPLY, opening: event.opening, tag }), at });
  }

  private *keepPost(input: KeptPost) {
    const { key, purpose, text, at, threadTitle } = input;
    const { id, maybeCount } = yield* this.postFor(input);
    if (yield* this.isKept(id)) return id;
    yield* this.database.execute(Query.insert(posts, { id, key, purpose, added_at: at }));
    const maybeImages = Option.fromUndefinedOr(input.images);
    if (Option.isSome(maybeImages)) yield* this.images.reserve(id, key, maybeImages.value);
    yield* onDisk(() => this.held.write({ name: heldPost(id), text }));
    if (purpose === 'reply') yield* this.database.execute(Query.insert(replyKinds, { id, kind: yield* this.replyKindOf({ key, text }) }));
    const maybeStatedModel = Option.fromUndefinedOr(input.statedModel);
    if (Option.isSome(maybeStatedModel)) yield* this.keepStatedModel({ id, statedModel: maybeStatedModel.value });
    const maybeThreadTitle = Option.fromUndefinedOr(threadTitle);
    if (Option.isSome(maybeCount)) yield* this.titles.recordOverflow({ id, words: maybeCount.value });
    else if (Option.isSome(maybeThreadTitle)) yield* this.titles.suggest({ id, name: maybeThreadTitle.value, attempt: 0 });
    return id;
  }

  *post({ id, now }: { readonly id: string; readonly now: number }): Effect.fn.Return<Post, WatchStoreError> {
    return yield* attempt('read a post', Effect.gen({ self: this }, function* () {
      const maybeRow = EffectArray.head(yield* this.database.execute(pipe(
        Query.select({
          event: EVENT, purpose: p.purpose, postingAt: p.posting_at, thereBefore: p.there_before, postedPost: p.posted_post, postedUrl: p.posted_url, refused: p.refused,
          verdict: s.verdict, reasons: s.reasons, overlongTitleWords: overflow.words, update: u.kind, modelOf: stated.post_id, model: stated.model,
        }),
        Query.from(p), Query.innerJoin(c, Query.eq(c.key, p.key)), Query.leftJoin(s, Query.eq(s.id, p.id)), Query.leftJoin(overflow, Query.eq(overflow.post_id, p.id)),
        Query.leftJoin(u, Query.eq(u.id, p.id)), Query.leftJoin(stated, Query.eq(stated.post_id, p.id)), Query.where(Query.eq(p.id, id)),
      )));
      if (Option.isNone(maybeRow)) return yield* Effect.fail(new Error(`there is no post ${id}`));
      const row = maybeRow.value;
      const maybePostedPost = Option.fromNullOr(row.postedPost);
      const maybeRefused = Option.fromNullOr(row.refused);
      const maybeVerdict = Option.fromNullOr(row.verdict);
      const maybeOverlong = Option.fromNullOr(row.overlongTitleWords);
      const maybePostingAt = Option.fromNullOr(row.postingAt);
      const sort: PostSort = { purpose: row.purpose, update: Option.fromNullOr(row.update) };
      // A draft sent back is never posted, and its words are kept only until its thread is told.
      const done = Option.isSome(maybePostedPost) || Option.isSome(maybeRefused) || Option.contains(maybeVerdict, 'sent back');
      return {
        id, event: row.event, purpose: row.purpose as Purpose, text: done ? '' : yield* onDisk(() => this.held.read(heldPost(id))),
        ...(Option.isSome(maybeOverlong) ? { overlongTitleWords: maybeOverlong.value } : {}),
        missingModel: Option.isSome(Option.fromNullOr(row.modelOf)) && Option.isNone(Option.fromNullOr(row.model)),
        mayHaveJustLanded: Option.exists(maybePostingAt, (postingAt) => postingAt > now - THREAD_SHOWS_A_POST_AFTER_SECONDS),
        thereBefore: row.thereBefore,
        posted: Option.map(maybePostedPost, (postedPost) => ({ post: postedPost, url: Option.getOrElse(Option.fromNullOr(row.postedUrl), () => '') })),
        refused: row.refused,
        style: Option.getOrNull(Option.map(maybeVerdict, (verdict) => ({ verdict, reasons: Option.getOrElse(Option.fromNullOr(row.reasons), () => []) }))),
        fixed: Option.getOrNull(fixedPost(sort)), timed: isTimed(sort),
      };
    }));
  }

  *toPost(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const ready = Query.or(Query.isNull(p.posting_at), Query.lte(p.posting_at, now - THREAD_SHOWS_A_POST_AFTER_SECONDS));
    const rows = yield* attempt('read the posts to make', this.database.execute(pipe(WAITING_POSTS, Query.where(ready))));
    return rows.map(({ id }) => id);
  }

  *recordPosting({ id, thereBefore, at }: { readonly id: string; readonly thereBefore: ReadonlyArray<string>; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    const { database } = this;
    yield* attempt('record a post about to be made', database.transaction(Effect.gen(function* () {
      yield* database.execute(pipe(Query.update(posts, { posting_at: at }), Query.where(Query.eq(posts.id, id))));
      yield* database.execute(pipe(Query.update(posts, { there_before: thereBefore }), Query.where(Query.and(Query.eq(posts.id, id), Query.isNull(posts.there_before)))));
    })));
  }

  *recordNotPosted(id: string): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('record a post not made', this.database.execute(pipe(
      Query.update(posts, {
        posting_at: Option.getOrNull(Option.none<number>()), there_before: Option.getOrNull(Option.none<ReadonlyArray<string>>()),
      }),
      Query.where(Query.eq(posts.id, id)),
    )));
  }

  *recordPosted(input: { readonly id: string; readonly post: string; readonly url: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    const { database } = this;
    yield* attempt('record a post', Effect.gen({ self: this }, function* () {
      const maybeAnswered = yield* database.transaction(Effect.gen(function* () {
        yield* database.execute(pipe(
          Query.update(posts, { posted_at: input.at, posted_post: input.post, posted_url: input.url }), Query.where(Query.and(Query.eq(posts.id, input.id), Query.isNull(posts.posted_at))),
        ));
        // A comment answered as settled only after it was found queued (`answerSettled`) has its words held too.
        const maybeReply = EffectArray.head(yield* database.execute(pipe(
          Query.select({ key: p.key }), Query.from(p), Query.where(Query.and(Query.eq(p.id, input.id), Query.in(p.purpose, 'reply', 'edit', 'settled'))),
        )));
        if (Option.isNone(maybeReply)) return Option.none();
        const reply = maybeReply.value;
        const late = yield* database.execute(pipe(
          Query.update(posts, { refused: 'already answered' }),
          Query.where(Query.and(Query.eq(posts.key, reply.key), Query.eq(posts.purpose, 'delay'), Query.isNull(posts.posted_at), Query.isNull(posts.refused))),
          Query.returning({ id: posts.id }),
        ));
        return Option.some({ key: reply.key, late });
      }));
      yield* onDisk(() => {
        if (Option.isNone(maybeAnswered)) return;
        this.held.remove(heldEvent(maybeAnswered.value.key));
        for (const notice of maybeAnswered.value.late) this.held.remove(heldPost(notice.id));
      });
      yield* this.images.cleanup();
      yield* onDisk(() => this.held.remove(heldPost(input.id)));
    }));
  }

  *recordStyle({ id, style, at }: { readonly id: string; readonly style: Style; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('record a style verdict', this.database.transaction(Effect.gen({ self: this }, function* () {
      yield* this.database.execute(pipe(Query.insert(styles, { id, verdict: style.verdict, reasons: style.reasons, checked_at: at }), Query.onConflict('id', {})));
      if (style.verdict !== 'not posted') return;
      yield* this.refuse({ id, why: style.reasons.join('; ') });
      yield* this.removeOnceCommitted(heldPost(id));
    })));
  }

  private *refuse({ id, why }: { readonly id: string; readonly why: string }) {
    yield* this.database.execute(pipe(Query.update(posts, { refused: why }), Query.where(Query.and(Query.eq(posts.id, id), Query.isNull(posts.posted_at)))));
  }

  *sentBackCount(id: string): Effect.fn.Return<number, WatchStoreError> {
    const { database } = this;
    return yield* attempt('count the drafts sent back', Effect.gen(function* () {
      const maybeDraft = EffectArray.head(yield* database.execute(pipe(
        Query.select({ key: p.key, purpose: p.purpose, covers: u.covers }), Query.from(p), Query.leftJoin(u, Query.eq(u.id, p.id)), Query.where(Query.eq(p.id, id)),
      )));
      if (Option.isNone(maybeDraft)) return 0;
      const draft = maybeDraft.value;
      const sentBack = yield* database.execute(pipe(
        Query.select({ id: p.id, covers: u.covers }), Query.from(p), Query.innerJoin(s, Query.eq(s.id, p.id)), Query.leftJoin(u, Query.eq(u.id, p.id)),
        Query.where(Query.and(Query.eq(s.verdict, 'sent back'), Query.eq(p.key, draft.key), Query.eq(p.purpose, draft.purpose))),
      ));
      // A reply covers nothing, so every reply to its event counts.
      const maybeDraftCovers = Option.fromNullOr(draft.covers);
      return sentBack.filter(({ covers }) => {
        const maybeCovers = Option.fromNullOr(covers);
        return Option.isNone(maybeDraftCovers) ? Option.isNone(maybeCovers) : Option.contains(maybeCovers, maybeDraftCovers.value);
      }).length;
    }));
  }

  *recordRefused({ id, why }: { readonly id: string; readonly why: string }): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('record a refusal', Effect.gen({ self: this }, function* () {
      yield* this.refuse({ id, why });
      // A terminal refusal during Prepare has no delivery whose cleanup could release the plan.
      const maybeApproval = EffectArray.head(yield* this.database.execute(pipe(
        Query.select({ key: c.key }), Query.from(c), Query.innerJoin(p, Query.eq(p.key, c.key)),
        Query.where(Query.and(Query.eq(p.id, id), Query.eq(p.purpose, 'acknowledgement'), Query.isNotNull(p.refused), Query.isNull(c.delivery))),
      )));
      yield* onDisk(() => {
        if (Option.isSome(maybeApproval)) this.held.remove(heldEvent(maybeApproval.value.key));
        this.held.remove(heldPost(id));
      });
    }));
  }

  *postedHere({ source, post: posted }: { readonly source: string; readonly post: string }): Effect.fn.Return<boolean, WatchStoreError> {
    const rows = yield* attempt('look for a post', this.database.execute(pipe(
      Query.select({ id: p.id }), Query.from(p), Query.innerJoin(c, Query.eq(c.key, p.key)),
      Query.where(Query.and(Query.eq(c.source, source), Query.or(
        Query.eq(p.posted_post, posted), Query.exists(pipe(Query.select({ value: part.id }), Query.from(part), Query.where(Query.and(Query.eq(part.id, p.id), Query.eq(part.post, posted))))),
      ))),
    )));
    return rows.length > 0;
  }

  *isQueued(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    return Option.isSome(yield* this.event(key));
  }

  *isOnSettledThread(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const rows = yield* attempt('read an event', this.database.execute(pipe(Query.select({ key: c.key }), Query.from(c), Query.where(Query.and(Query.eq(c.key, key), Query.eq(c.found, 'settled'))))));
    return rows.length > 0;
  }

  *isAnswered(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const rows = yield* attempt('look for a reply', this.database.execute(pipe(Query.select({ key: c.key }), Query.from(c), Query.where(Query.and(Query.eq(c.key, key), ANSWERED)))));
    return rows.length > 0;
  }

  *unansweredComments(source: string): Effect.fn.Return<ReadonlyArray<Pick<SourceEvent, 'ref'>>, WatchStoreError> {
    return yield* attempt('read the unanswered comments', this.database.execute(pipe(
      Query.select({ ref: c.ref }), Query.from(c), Query.where(Query.and(Query.eq(c.source, source), Query.eq(c.found, 'queued'), Query.eq(c.kind, 'comment'), Query.not(ANSWERED))),
    )));
  }

  *standsRejected(key: string): Effect.fn.Return<boolean, WatchStoreError> {
    const maybeLast = EffectArray.head(yield* attempt('read the last of a conversation', this.database.execute(pipe(
      Query.select({ kind: newest.kind }), Query.from(newest), Query.innerJoin(c, Query.and(Query.eq(c.source, newest.source), Query.eq(c.ref, newest.ref))),
      Query.where(Query.and(Query.eq(c.key, key), Query.eq(newest.found, 'queued'))), Query.orderBy(newest.rowid, 'desc'), Query.limit(1),
    ))));
    return Option.exists(maybeLast, (last) => last.kind === 'plan rejected');
  }
}

/** The store over an open watch database (`openWatchDatabase`), with what an older release or a run that was cut off left behind brought up to date. */
export const openCommentStore = ({ database, held, experiment, now }: {
  readonly database: Database; readonly held: IHeld; readonly experiment: IDispatchExperiment; readonly now: number;
}): Effect.Effect<SqliteCommentStore, WatchStoreError> => Effect.gen(function* () {
  const store = new SqliteCommentStore(database, held, experiment);
  yield* store.recover(now);
  return store;
});
