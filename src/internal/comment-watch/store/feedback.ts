import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import type { IHeld } from '../held';
import { isOrderKind, type SourceEvent } from '../source/interface';
import { WatchStoreError, type FeedbackGiven, type FeedbackToHandOver, type IFeedback } from './interface';

/** What a comment gave, kept in a held file until it is handed over: its words never sit in the database. */
const Given = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ kind: Schema.Literal('explicit'), feedback: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('plan refinement'), comment: Schema.String, plan: Schema.String }),
]));
const decodeGiven = Schema.decodeUnknownSync(Given);
const encodeGiven = Schema.encodeSync(Given);

const heldGiven = (key: string) => `feedback-${key}.json`;
const heldLesson = (key: string) => `lesson-${key}.txt`;

interface Row { key: string; found_at: number; lesson: 'found' | 'none' | null }

/**
 * ONE HAND-OVER PER SOURCE COMMENT. A comment is kept here once, with the event that found it, by the event's key: so a
 * listing that gives it again, a retried run and a restart all find the same row, and its lesson is looked for once.
 */
export class SqliteFeedback implements IFeedback {
  private readonly sql;

  constructor(db: Database, private readonly held: IHeld) {
    // `lesson`: for a plan refinement, whether Find lesson found one. `item`: the intake item it was handed over as.
    db.run(`CREATE TABLE IF NOT EXISTS comment_feedback (
      key TEXT PRIMARY KEY REFERENCES comments (key), kind TEXT NOT NULL CHECK (kind IN ('explicit', 'plan refinement')),
      found_at REAL NOT NULL, lesson TEXT CHECK (lesson IN ('found', 'none')), item TEXT, finished_at REAL, outcome TEXT
    )`);
    this.sql = {
      capture: db.query<null, [string, string, number]>('INSERT INTO comment_feedback (key, kind, found_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING'),
      pending: db.query<{ key: string }, []>('SELECT key FROM comment_feedback WHERE finished_at IS NULL ORDER BY rowid'),
      get: db.query<Row, [string]>('SELECT key, found_at, lesson FROM comment_feedback WHERE key = ? AND finished_at IS NULL'),
      lesson: db.query<null, ['found' | 'none', string]>('UPDATE comment_feedback SET lesson = ? WHERE key = ? AND lesson IS NULL AND finished_at IS NULL'),
      finish: db.query<null, [string | null, number, string, string]>('UPDATE comment_feedback SET item = ?, finished_at = ?, outcome = ? WHERE key = ? AND finished_at IS NULL'),
    };
  }

  /**
   * In the transaction that takes the event: a comment that gives feedback explicitly is kept as that, whatever else it says;
   * one that answers a pending plan is kept as a plan refinement, for Find lesson, unless only explicit feedback is kept (a
   * comment in a settled discussion). Nothing else is kept.
   */
  capture({ event, at, explicitOnly = false }: { readonly event: SourceEvent; readonly at: number; readonly explicitOnly?: boolean }) {
    if (!isOrderKind(event.kind)) return;
    const given = event.explicitFeedback !== undefined ? { kind: 'explicit' as const, feedback: event.explicitFeedback }
      : event.pendingPlan !== undefined && !explicitOnly ? { kind: 'plan refinement' as const, comment: event.text, plan: event.pendingPlan }
      : null;
    if (given === null) return;
    // Written before its row is committed: a row without its words could not be handed over.
    this.held.write({ name: heldGiven(event.key), text: encodeGiven(given) });
    this.sql.capture.run(event.key, given.kind, at);
  }

  *pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return yield* this.attempt('read the feedback to hand over', () => this.sql.pending.all().map((r) => r.key));
  }

  *get(key: string): Effect.fn.Return<Option.Option<FeedbackToHandOver>, WatchStoreError> {
    return yield* this.attempt('read feedback to hand over', () => Option.map(Option.fromNullishOr(this.sql.get.get(key)), (row): FeedbackToHandOver => {
      const kept = decodeGiven(this.held.read(heldGiven(key)));
      const given: FeedbackGiven = kept.kind === 'explicit' ? kept : {
        ...kept,
        lesson: row.lesson === null ? { state: 'not looked for' } : row.lesson === 'none' ? { state: 'none' } : { state: 'found', text: this.held.read(heldLesson(key)) },
      };
      return { key: row.key, foundAt: row.found_at, given };
    }));
  }

  *recordLesson({ key, lesson }: { readonly key: string; readonly lesson: Option.Option<string> }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record the lesson found', () => {
      // The lesson's words are on disk before the row says one was found; a lesson looked for once is never looked for again.
      if (Option.isSome(lesson)) this.held.write({ name: heldLesson(key), text: lesson.value });
      this.sql.lesson.run(Option.isSome(lesson) ? 'found' : 'none', key);
    });
  }

  *finish({ key, item, outcome, at }: { readonly key: string; readonly item: Option.Option<string>; readonly outcome: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record the feedback handed over', () => {
      this.sql.finish.run(Option.getOrNull(item), at, outcome, key);
      this.held.remove(heldGiven(key));
      this.held.remove(heldLesson(key));
    });
  }

  private attempt<A>(what: string, work: () => A) {
    return Effect.try({ try: work, catch: (e) => new WatchStoreError({ reason: `could not ${what}: ${String(e)}` }) });
  }
}
