/** Which submission each request ID and approval was first used for, kept beside the platform's records. */
import { Data, Effect, Option, pipe } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import { databaseFailure, openDatabase } from './database';
import { workflowEventBindingsMigrations } from './workflow-event-bindings-migrations';

export class EventNotBound extends Data.TaggedError('EventNotBound')<{ readonly reason: string }> {
  override get message(): string { return this.reason; }
}

export interface EventBinding {
  readonly request: string;
  /** None for an event submitted directly. */
  readonly approval: string | null;
  readonly fingerprint: string;
}

const bindings = Table.make('workflow_event_bindings', {
  request: Column.text().pipe(Column.primaryKey),
  approval: Column.text().pipe(Column.nullable, Column.unique),
  fingerprint: Column.text(),
  arrived: Column.int(),
});

/**
 * When a submission first arrived; none where its request ID or its approval is already bound to a different one. A retry
 * can recover the same run, but may never replace the input of an approved event.
 */
export const bindEvent = (records: string, { request, approval, fingerprint }: EventBinding): Effect.Effect<Option.Option<number>, EventNotBound> => pipe(
  openDatabase({ filename: records, migrations: workflowEventBindingsMigrations, migrationsTable: 'workflow_event_bindings_migrations' }),
  Effect.flatMap(({ execute, transaction }) => transaction(Effect.gen(function* () {
    const sameRequest = Query.eq(bindings.request, request);
    const bound = yield* execute(pipe(
      Query.select({ request: bindings.request, approval: bindings.approval, fingerprint: bindings.fingerprint, arrived: bindings.arrived }),
      Query.from(bindings),
      Query.where(approval === null ? sameRequest : Query.or(sameRequest, Query.eq(bindings.approval, approval))),
    ));
    if (bound.length === 0) {
      const arrived = Date.now();
      yield* execute(Query.insert(bindings, { request, approval, fingerprint, arrived }));
      return Option.some(arrived);
    }
    const same = bound.find((b) => b.request === request && b.approval === approval && b.fingerprint === fingerprint);
    return Option.map(Option.fromNullishOr(same), (b) => b.arrived);
  }))),
  Effect.scoped,
  Effect.mapError((e) => new EventNotBound({ reason: `the event could not be bound to its request: ${databaseFailure(e)}` })),
);
