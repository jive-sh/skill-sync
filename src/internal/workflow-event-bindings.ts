/** Which submission each request ID was first used for, kept beside the platform's records. */
import { Array as EffectArray, Data, Effect, Option, pipe } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import { databaseFailure, openDatabase } from './database';
import { workflowEventBindingsMigrations } from './workflow-event-bindings-migrations';

export class EventNotBound extends Data.TaggedError('EventNotBound')<{ readonly reason: string }> {
  override get message(): string { return this.reason; }
}

export interface EventBinding {
  readonly request: string;
  readonly fingerprint: string;
}

const bindings = Table.make('workflow_event_bindings', {
  request: Column.text().pipe(Column.primaryKey),
  fingerprint: Column.text(),
  arrived: Column.int(),
});

/**
 * When a submission first arrived; none where its request ID is already bound to a different one. A retry
 * can recover the same run, but may never replace its input.
 */
export const bindEvent = (records: string, { request, fingerprint }: EventBinding): Effect.Effect<Option.Option<number>, EventNotBound> => pipe(
  openDatabase({ filename: records, migrations: workflowEventBindingsMigrations, migrationsTable: 'workflow_event_bindings_migrations' }),
  Effect.flatMap(({ execute, transaction }) => transaction(Effect.gen(function* () {
    const rows = yield* execute(pipe(
      Query.select({ fingerprint: bindings.fingerprint, arrived: bindings.arrived }), Query.from(bindings), Query.where(Query.eq(bindings.request, request)),
    ));
    const maybeBound = EffectArray.head(rows);
    if (Option.isNone(maybeBound)) {
      const arrived = Date.now();
      yield* execute(Query.insert(bindings, { request, fingerprint, arrived }));
      return Option.some(arrived);
    }
    return maybeBound.value.fingerprint === fingerprint ? Option.some(maybeBound.value.arrived) : Option.none();
  }))),
  Effect.scoped,
  Effect.mapError((e) => new EventNotBound({ reason: `the event could not be bound to its request: ${databaseFailure(e)}` })),
);
