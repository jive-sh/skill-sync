import { Array as EffectArray, Effect, Option, pipe, Schema } from 'effect';
import { Query } from 'effect-qb';
import type { Database } from '../../database';
import type { IHeld } from '../held';
import { isOrderKind, type SourceEvent } from '../source/interface';
import { attempt, onDisk } from './attempt';
import type { FeedbackGiven, FeedbackToHandOver, IFeedback, WatchStoreError } from './interface';
import { feedback } from './tables';

/** What a comment gave, kept in a held file until it is handed over: its words never sit in the database. */
const Given = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ kind: Schema.Literal('explicit'), feedback: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('plan refinement'), comment: Schema.String, plan: Schema.String }),
]));
const decodeGiven = Schema.decodeUnknownSync(Given);
const encodeGiven = Schema.encodeSync(Given);

const heldGiven = (key: string) => `feedback-${key}.json`;
const heldLesson = (key: string) => `lesson-${key}.txt`;

/**
 * ONE HAND-OVER PER SOURCE COMMENT. A comment is kept here once, with the event that found it, by the event's key: so a
 * listing that gives it again, a retried run and a restart all find the same row, and its lesson is looked for once.
 */
export class SqliteFeedback implements IFeedback {
  constructor(private readonly database: Database, private readonly held: IHeld) {}

  /**
   * In the transaction that takes the event: a comment that gives feedback explicitly is kept as that, whatever else it says;
   * one that answers a pending plan is kept as a plan refinement, for Find lesson, unless only explicit feedback is kept (a
   * comment in a settled discussion). Nothing else is kept.
   */
  *capture({ event, at, explicitOnly = false }: { readonly event: SourceEvent; readonly at: number; readonly explicitOnly?: boolean }): Effect.fn.Return<void, WatchStoreError> {
    if (!isOrderKind(event.kind)) return;
    const maybeGiven = Option.orElse(
      Option.map(Option.fromUndefinedOr(event.explicitFeedback), (feedbackText) => ({ kind: 'explicit' as const, feedback: feedbackText })),
      () => (explicitOnly
        ? Option.none()
        : Option.map(Option.fromUndefinedOr(event.pendingPlan), (plan) => ({ kind: 'plan refinement' as const, comment: event.text, plan }))),
    );
    if (Option.isNone(maybeGiven)) return;
    const given = maybeGiven.value;
    // Written before its row is committed: a row without its words could not be handed over.
    yield* attempt('keep the feedback found', onDisk(() => this.held.write({ name: heldGiven(event.key), text: encodeGiven(given) })));
    yield* attempt('keep the feedback found', this.database.execute(pipe(
      Query.insert(feedback, { key: event.key, kind: given.kind, found_at: at }), Query.onConflict('key', {}),
    )));
  }

  *pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const rows = yield* attempt('read the feedback to hand over', this.database.execute(pipe(
      Query.select({ key: feedback.key }), Query.from(feedback), Query.where(Query.isNull(feedback.finished_at)), Query.orderBy(feedback.rowid),
    )));
    return rows.map((r) => r.key);
  }

  *get(key: string): Effect.fn.Return<Option.Option<FeedbackToHandOver>, WatchStoreError> {
    const rows = yield* attempt('read feedback to hand over', this.database.execute(pipe(
      Query.select({ foundAt: feedback.found_at, lesson: feedback.lesson }), Query.from(feedback),
      Query.where(Query.and(Query.eq(feedback.key, key), Query.isNull(feedback.finished_at))),
    )));
    const maybeRow = EffectArray.head(rows);
    if (Option.isNone(maybeRow)) return Option.none();
    const row = maybeRow.value;
    const given = yield* attempt('read feedback to hand over', onDisk((): FeedbackGiven => {
      const kept = decodeGiven(this.held.read(heldGiven(key)));
      return kept.kind === 'explicit' ? kept : {
        ...kept,
        lesson: Option.match(Option.fromNullOr(row.lesson), {
          onNone: () => ({ state: 'not looked for' as const }),
          onSome: (state) => (state === 'none' ? { state: 'none' as const } : { state: 'found' as const, text: this.held.read(heldLesson(key)) }),
        }),
      };
    }));
    return Option.some({ key, foundAt: row.foundAt, given });
  }

  *recordLesson({ key, lesson }: { readonly key: string; readonly lesson: Option.Option<string> }): Effect.fn.Return<void, WatchStoreError> {
    // The lesson's words are on disk before the row says one was found; a lesson looked for once is never looked for again.
    if (Option.isSome(lesson)) yield* attempt('record the lesson found', onDisk(() => this.held.write({ name: heldLesson(key), text: lesson.value })));
    const found: 'found' | 'none' = Option.isSome(lesson) ? 'found' : 'none';
    yield* attempt('record the lesson found', this.database.execute(pipe(
      Query.update(feedback, { lesson: found }),
      Query.where(Query.and(Query.eq(feedback.key, key), Query.isNull(feedback.lesson), Query.isNull(feedback.finished_at))),
    )));
  }

  *finish({ key, item, outcome, at }: { readonly key: string; readonly item: Option.Option<string>; readonly outcome: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* attempt('record the feedback handed over', this.database.execute(pipe(
      Query.update(feedback, { item: Option.getOrNull(item), finished_at: at, outcome }), Query.where(Query.and(Query.eq(feedback.key, key), Query.isNull(feedback.finished_at))),
    )));
    yield* attempt('record the feedback handed over', onDisk(() => {
      this.held.remove(heldGiven(key));
      this.held.remove(heldLesson(key));
    }));
  }
}
