import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { Query, Table } from 'effect-qb';
import { randomUUID } from 'node:crypto';
import type { Database } from '../../database';
import { STALL_SECONDS, type Observation } from '../dispatch/metrics';
import { conversationKey } from '../dispatch/conversation';
import { T3_VARIANT, type Assignment, type IDispatchExperiment } from '../dispatch/experiment';
import { keyOf } from '../key';
import { isOrderKind, type Listing, type SourceEvent } from '../source/interface';
import { WatchStoreError } from './interface';
import {
  ambiguousHandoffs, attempts, comments, conversations, deliveries, dispatches, draftRefusals, posts, reminders, routes, runs, styles, withdrawals,
} from './tables';

export interface Run {
  readonly assignment: Assignment;
  /** A target queue can batch T3 deliveries. A conversation queue claims a single turn. */
  readonly queue: string;
  readonly session: string;
  readonly key: string;
  readonly dispatched: number | null;
  readonly answered: number | null;
  readonly resume: boolean;
  readonly reminder: boolean;
}

const conversationQueue = (conversation: string) => keyOf({ of: 'conversation', id: conversation });

const checked = <A, E, R>(reason: string, work: Effect.Effect<A, E, R>) => Effect.mapError(work, () => new WatchStoreError({ reason }));

const c = Table.alias(comments, 'c');
const d = Table.alias(deliveries, 'd');
const r = Table.alias(routes, 'r');
const conv = Table.alias(conversations, 'conv');
const run = Table.alias(runs, 'run');
const sent = Table.alias(dispatches, 'sent');
const m = Table.alias(reminders, 'm');
const p = Table.alias(posts, 'p');
const s = Table.alias(styles, 's');
const w = Table.alias(withdrawals, 'w');
const a = Table.alias(attempts, 'a');
const previous = Table.alias(runs, 'previous');
const previousRoute = Table.alias(routes, 'previous_route');
const named = Table.alias(conversations, 'named');

const ROUTED = Query.exists(pipe(Query.select({ value: r.key }), Query.from(r), Query.where(Query.eq(r.key, c.key))));

/** Every method that returns no named error runs inside a transaction of the caller's. */
export class SqliteDispatch {
  constructor(private readonly database: Database, private readonly experiment: IDispatchExperiment) {}

  /**
   * Gives each comment kept by a release without conversations its own. Any conversation already seen by a pre-experiment
   * daemon stays on T3, even if its webhook is still in flight. Returns the deliveries that are not to be sent any more.
   */
  *adoptOlderComments(now: number) {
    const older = yield* this.database.execute(pipe(
      Query.select({ key: c.key, source: c.source, ref: c.ref, target: c.target }), Query.from(c),
      Query.where(Query.and(Query.eq(c.found, 'queued'), Query.notIn(c.kind, 'plan approved', 'plan rejected'), Query.not(ROUTED))),
    ));
    for (const { key, source, ref, target } of older) {
      const conversation = conversationKey(source, { target, ref });
      yield* this.bind(conversation, T3_VARIANT);
      yield* this.attach(source, { key, target, ref });
    }
    return yield* this.recoverDecisions(now);
  }

  /** Old decisions bypassed the saved route. A worker already bound to a task must keep that ownership. */
  private *recoverDecisions(now: number) {
    const { database } = this;
    const retired = new Set<string>();
    const decisions = yield* database.execute(pipe(
      Query.select({ key: c.key, source: c.source, ref: c.ref, target: c.target, delivery: c.delivery, told: d.told_at, dispatched: sent.dispatched_at }),
      Query.from(c), Query.leftJoin(d, Query.eq(d.id, c.delivery)), Query.leftJoin(sent, Query.eq(sent.delivery, c.delivery)),
      Query.where(Query.and(
        Query.eq(c.found, 'queued'), Query.in(c.kind, 'plan approved', 'plan rejected'), Query.in(c.source, 'slack', 'discord'), Query.not(ROUTED),
        Query.not(Query.exists(pipe(Query.select({ value: a.key }), Query.from(a), Query.where(Query.eq(a.key, c.key))))),
        Query.not(Query.exists(pipe(Query.select({ value: w.key }), Query.from(w), Query.where(Query.eq(w.key, c.key))))),
        Query.not(Query.exists(pipe(
          Query.select({ value: p.id }), Query.from(p),
          Query.where(Query.and(Query.eq(p.key, c.key), Query.in(p.purpose, 'reply', 'edit'), Query.isNotNull(p.posted_post))),
        ))),
        Query.exists(pipe(Query.select({ value: named.conversation }), Query.from(named), Query.where(Query.like(named.assignment, 'slack:_%')))),
      )),
    ));
    for (const { key, source, ref, target, delivery, told, dispatched } of decisions) {
      const conversation = conversationKey(source, { target, ref });
      if (!Option.exists(yield* this.routeOf(conversation), (route) => route.assignment.startsWith('slack:'))) continue;
      const queue = conversationQueue(conversation);
      yield* this.attach(source, { key, target, ref });
      yield* database.execute(pipe(Query.update(comments, { target_key: queue }), Query.where(Query.eq(comments.key, key))));
      // A pending request still contains worker instructions. The next check builds a report-only reminder.
      const cancelled = yield* database.execute(pipe(
        Query.update(reminders, { cancelled_at: now }),
        Query.where(Query.and(Query.eq(reminders.key, key), Query.isNull(reminders.cancelled_at), Query.exists(pipe(
          Query.select({ value: d.id }), Query.from(d), Query.where(Query.and(Query.eq(d.id, reminders.delivery), Query.isNull(d.told_at))),
        )))),
        Query.returning({ delivery: reminders.delivery }),
      ));
      for (const reminder of cancelled) retired.add(reminder.delivery);
      const maybeDelivery = Option.fromNullOr(delivery);
      if (Option.isNone(maybeDelivery) || Option.isSome(Option.fromNullOr(told)) || retired.has(maybeDelivery.value)) continue;
      const deliveryId = maybeDelivery.value;
      const maybeDispatched = Option.fromNullOr(dispatched);
      if (Option.isSome(maybeDispatched)) {
        yield* database.execute(Query.insert(ambiguousHandoffs, { delivery: deliveryId, dispatched_at: maybeDispatched.value }));
      } else if (yield* this.carriesOnly({ delivery: deliveryId, key })) {
        yield* database.execute(pipe(Query.update(deliveries, { target_key: queue }), Query.where(Query.eq(deliveries.id, deliveryId))));
        yield* this.claim(deliveryId);
        continue;
      } else {
        // Only split a batch that never left the watch. Preserve withdrawals and reprepare its other items.
        yield* database.execute(pipe(Query.update(comments, { delivery: Option.getOrNull(Option.none<string>()) }), Query.where(Query.and(
          Query.eq(comments.delivery, deliveryId),
          Query.not(Query.exists(pipe(Query.select({ value: w.key }), Query.from(w), Query.where(Query.and(Query.eq(w.delivery, deliveryId), Query.eq(w.key, comments.key)))))),
        ))));
        yield* database.execute(pipe(Query.update(styles, { delivery: Option.getOrNull(Option.none<string>()) }), Query.where(Query.eq(styles.delivery, deliveryId))));
        yield* database.execute(pipe(Query.delete(runs), Query.where(Query.eq(runs.delivery, deliveryId))));
        const withheld = yield* database.execute(pipe(
          Query.update(withdrawals, { whole: true }), Query.where(Query.eq(withdrawals.delivery, deliveryId)), Query.returning({ key: withdrawals.key }),
        ));
        if (withheld.length === 0) yield* database.execute(pipe(Query.delete(deliveries), Query.where(Query.eq(deliveries.id, deliveryId))));
      }
      retired.add(deliveryId);
    }
    return retired;
  }

  /** Whether a delivery that exists tells its thread of this one comment, and of no reply sent back. */
  private *carriesOnly({ delivery, key }: { readonly delivery: string; readonly key: string }) {
    const found = yield* this.database.execute(pipe(
      Query.select({ id: d.id }), Query.from(d),
      Query.where(Query.and(
        Query.eq(d.id, delivery),
        Query.not(Query.exists(pipe(Query.select({ value: c.key }), Query.from(c), Query.where(Query.and(Query.eq(c.delivery, d.id), Query.neq(c.key, key)))))),
        Query.not(Query.exists(pipe(Query.select({ value: s.id }), Query.from(s), Query.where(Query.eq(s.delivery, d.id))))),
      )),
    ));
    return found.length > 0;
  }

  /** What answers a conversation, with the queue of a comment in it; none where nothing is assigned. */
  private *routeOf(conversation: string) {
    const rows = yield* this.database.execute(pipe(
      Query.select({
        assignment: conv.assignment,
        queue: Query.scalar(pipe(
          Query.select({ value: c.target_key }), Query.from(c), Query.innerJoin(r, Query.eq(r.key, c.key)), Query.where(Query.eq(r.conversation, conv.conversation)), Query.limit(1),
        )),
      }),
      Query.from(conv), Query.where(Query.eq(conv.conversation, conversation)),
    ));
    return EffectArray.head(rows);
  }

  private *bind(conversation: string, assignment: Assignment) {
    yield* this.database.execute(pipe(Query.insert(conversations, { conversation, assignment, session: randomUUID() }), Query.onConflict('conversation', {})));
  }

  *assignmentForOption(key: string): Effect.fn.Return<Option.Option<Assignment>, WatchStoreError> {
    const rows = yield* checked('could not read conversation assignments', this.database.execute(pipe(
      Query.select({ assignment: conv.assignment }), Query.from(conv), Query.innerJoin(r, Query.eq(r.conversation, conv.conversation)), Query.where(Query.eq(r.key, key)),
    )));
    return Option.map(EffectArray.head(rows), (route) => route.assignment);
  }

  *assignmentFor(key: string): Effect.fn.Return<Assignment | undefined, WatchStoreError> {
    return Option.getOrUndefined(yield* this.assignmentForOption(key));
  }

  *existingOwner(source: string, event: Pick<SourceEvent, 'ref' | 'target'>) {
    const conversation = conversationKey(source, event);
    return Option.map(yield* this.routeOf(conversation), (route) => ({ assignment: route.assignment, queue: conversationQueue(conversation) }));
  }

  /** Evaluated before the write lock. Only the winning transaction can bind the conversation. */
  *choices(source: string, listing: Listing): Effect.fn.Return<ReadonlyMap<string, Assignment>, WatchStoreError> {
    const choices = new Map<string, Assignment>();
    const { experiment } = this;
    const pending = yield* checked('could not read conversation assignments', Effect.gen(() => this.unassigned(source, listing)));
    yield* Effect.forEach(pending, (conversation) => Effect.gen(function* () {
      const choice = yield* experiment.assignmentOf(conversation);
      choices.set(conversation, choice);
    }), { concurrency: 8 });
    return choices;
  }

  /** The conversations of a listing's new events that nothing answers yet. */
  private *unassigned(source: string, listing: Listing) {
    const missing = new Set<string>();
    for (const { event, before } of listing.events) {
      if (before) continue;
      const known = yield* this.database.execute(pipe(Query.select({ key: c.key }), Query.from(c), Query.where(Query.eq(c.key, event.key))));
      if (known.length > 0) continue;
      const conversation = conversationKey(source, event);
      if (Option.isNone(yield* this.routeOf(conversation))) missing.add(conversation);
    }
    return missing;
  }

  /** Called inside take's immediate transaction, before the event, route and source cursor commit together. */
  *assign(source: string, event: SourceEvent, choices: ReadonlyMap<string, Assignment>, fallback: string) {
    const conversation = conversationKey(source, event);
    const maybeChoice = Option.fromUndefinedOr(choices.get(conversation));
    const order = isOrderKind(event.kind);
    // Only an explicit harness can own a decision. The experiment's drafting variants still use T3 workers.
    if (Option.isSome(maybeChoice) && (order || maybeChoice.value.startsWith('slack:'))) yield* this.bind(conversation, maybeChoice.value);
    const maybeRoute = yield* this.routeOf(conversation);
    if (!order && !Option.exists(maybeRoute, (route) => route.assignment.startsWith('slack:'))) return Option.none<string>();
    if (Option.isNone(maybeRoute)) return yield* Effect.fail(new Error('missing conversation assignment'));
    // Preserve dedicated T3 turns from older releases. Batched deliveries always use this event's own target.
    const dedicated = conversationQueue(conversation);
    return Option.some(maybeRoute.value.assignment === T3_VARIANT && !Option.contains(Option.fromNullOr(maybeRoute.value.queue), dedicated) ? fallback : dedicated);
  }

  *attach(source: string, event: Pick<SourceEvent, 'key' | 'target' | 'ref'>) {
    yield* this.database.execute(Query.insert(routes, { key: event.key, conversation: conversationKey(source, event) }));
  }

  /** Records which comments a delivery's turn answers: those it carries, those whose reply it sends back, and those it reminds of. */
  *claim(delivery: string) {
    const carried = yield* this.database.execute(pipe(
      Query.select({ key: c.key }), Query.from(c), Query.innerJoin(r, Query.eq(r.key, c.key)),
      Query.where(Query.or(
        Query.eq(c.delivery, delivery),
        Query.exists(pipe(Query.select({ value: p.id }), Query.from(p), Query.innerJoin(s, Query.eq(s.id, p.id)), Query.where(Query.and(Query.eq(s.delivery, delivery), Query.eq(p.key, c.key))))),
        Query.exists(pipe(
          Query.select({ value: m.delivery }), Query.from(m), Query.where(Query.and(Query.eq(m.delivery, delivery), Query.isNull(m.cancelled_at), Query.eq(m.key, c.key))),
        )),
      )),
    ));
    for (const { key } of carried) yield* this.database.execute(Query.insert(runs, { delivery, key }));
  }

  /** A valid receipt ends this drafting turn even when its words cannot be submitted. The comment still needs a reply. */
  *refuseDraft({ delivery, key, reason, at }: { readonly delivery: string; readonly key: string; readonly reason: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    const { database } = this;
    yield* checked('could not record a refused drafting turn', database.transaction(Effect.gen(function* () {
      yield* database.execute(pipe(Query.insert(draftRefusals, { delivery, key, reason }), Query.onConflict('delivery', {})));
      yield* database.execute(pipe(
        Query.update(runs, { answered: at }), Query.where(Query.and(Query.eq(runs.delivery, delivery), Query.eq(runs.key, key), Query.isNull(runs.answered))),
      ));
    })));
  }

  /** Read unfinished turns too. A late draft can cross the threshold between two samples. */
  *sample(at: number): Effect.fn.Return<ReadonlyArray<Observation>, WatchStoreError> {
    const { database } = this;
    return yield* checked('could not measure outstanding comment runs', database.transaction(Effect.gen(function* () {
      const unmeasured = yield* database.execute(pipe(
        Query.select({
          delivery: run.delivery, key: run.key, assignment: conv.assignment, dispatched: sent.dispatched_at, measured: run.measured, stalledAt: run.stalled, answered: run.answered,
        }),
        Query.from(run), Query.innerJoin(sent, Query.eq(sent.delivery, run.delivery)),
        Query.innerJoin(r, Query.eq(r.key, run.key)), Query.innerJoin(conv, Query.eq(conv.conversation, r.conversation)),
        Query.where(Query.and(Query.isNull(run.finished_measurement), Query.not(Query.exists(pipe(
          Query.select({ value: w.key }), Query.from(w), Query.where(Query.and(Query.eq(w.key, run.key), Query.eq(w.delivery, run.delivery))),
        ))))),
      ));
      const observed: Observation[] = [];
      for (const { delivery, key, assignment, dispatched, measured, stalledAt, answered } of unmeasured) {
        const maybeMeasured = Option.fromNullOr(measured);
        const maybeStalledAt = Option.fromNullOr(stalledAt);
        const maybeAnswered = Option.fromNullOr(answered);
        const elapsed = Math.max(0, Option.getOrElse(maybeAnswered, () => at) - dispatched);
        const started = Option.isNone(maybeMeasured);
        const stalled = Option.isNone(maybeStalledAt) && elapsed >= STALL_SECONDS;
        const finished = Option.isSome(maybeAnswered);
        if (started || stalled || finished) {
          yield* database.execute(pipe(
            Query.update(runs, {
              measured: Option.getOrElse(maybeMeasured, () => at),
              stalled: stalled ? dispatched + STALL_SECONDS : Option.getOrNull(maybeStalledAt),
              finished_measurement: Option.getOrNull(finished ? Option.some(at) : Option.none<number>()),
            }),
            Query.where(Query.and(Query.eq(runs.delivery, delivery), Query.eq(runs.key, key))),
          ));
        }
        observed.push({ assignment, started, stalled, finished, elapsed });
      }
      return observed;
    })));
  }

  *original(delivery: string): Effect.fn.Return<Option.Option<Run>, WatchStoreError> {
    const rows = yield* checked('could not check the original delivery', this.database.execute(pipe(
      Query.select({
        assignment: conv.assignment, session: conv.session, key: run.key, queue: d.target_key, dispatched: sent.dispatched_at, answered: run.answered,
        reminder: Query.exists(pipe(Query.select({ value: m.delivery }), Query.from(m), Query.where(Query.eq(m.delivery, run.delivery)))),
        resume: Query.exists(pipe(
          Query.select({ value: previous.key }), Query.from(previous), Query.innerJoin(previousRoute, Query.eq(previousRoute.key, previous.key)),
          Query.where(Query.and(Query.eq(previousRoute.conversation, conv.conversation), Query.isNotNull(previous.answered), Query.neq(previous.delivery, run.delivery))),
        )),
      }),
      Query.from(run), Query.innerJoin(r, Query.eq(r.key, run.key)), Query.innerJoin(conv, Query.eq(conv.conversation, r.conversation)),
      Query.innerJoin(d, Query.eq(d.id, run.delivery)), Query.leftJoin(sent, Query.eq(sent.delivery, run.delivery)),
      Query.where(Query.eq(run.delivery, delivery)),
    )));
    return EffectArray.head(rows);
  }
}
