/**
 * Each workflow's limits (`workflow_budgets`): how many runs it keeps going and how many agents it may use at once. The
 * platform reads the table from its records file and leaves making and writing it to the project.
 */
import { Data, Effect, Option, pipe } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import { databaseFailure, openDatabase, type Database } from './database';
import type { LimitChange } from './wire';
import { workflowLimitsMigrations } from './workflow-limits-migrations';

export class WorkflowLimitsError extends Data.TaggedError('WorkflowLimitsError')<{ readonly reason: string }> {
  override get message(): string { return this.reason; }
}

const limits = Table.make('workflow_budgets', {
  workflow: Column.text().pipe(Column.primaryKey),
  budget: Column.int(),
  runs: Column.int().pipe(Column.nullable),
  changed_at: Column.real(),
});

const withLimits = <E>(records: string, what: string, work: (database: Database) => Effect.Effect<unknown, E>): Effect.Effect<void, WorkflowLimitsError> => pipe(
  openDatabase({ filename: records, migrations: workflowLimitsMigrations, migrationsTable: 'workflow_budgets_migrations' }),
  Effect.flatMap(work),
  Effect.scoped,
  Effect.asVoid,
  Effect.mapError((e) => new WorkflowLimitsError({ reason: `${what}: ${databaseFailure(e)}` })),
);

/** Gives each workflow with no limits yet one run and its number of agents. The owner changes them from then on. */
export const startLimits = (records: string, workflows: ReadonlyArray<{ readonly workflow: string; readonly agents: number }>) =>
  withLimits(records, 'the workflows\' limits could not be set', ({ execute, transaction }) => transaction(Effect.forEach(
    workflows,
    ({ workflow, agents }) => execute(pipe(
      Query.insert(limits, { workflow, budget: agents, runs: 1, changed_at: Date.now() / 1000 }), Query.onConflict('workflow', {}),
    )),
    { discard: true },
  )));

/** Sets one limit of a workflow. No number, for its runs only, is the platform's default. */
export const setWorkflowLimit = (records: string, { workflow, limit, value }: LimitChange): Effect.Effect<void, WorkflowLimitsError> => {
  const changed_at = Date.now() / 1000;
  if (limit === 'runs') {
    return withLimits(records, `${workflow}'s run limit could not be set`, ({ execute }) => execute(pipe(
      Query.insert(limits, { workflow, budget: 0, runs: value, changed_at }),
      Query.onConflict('workflow', { update: { runs: value, changed_at } }),
    )));
  }
  const maybeValue = Option.fromNullOr(value);
  if (Option.isNone(maybeValue)) return Effect.fail(new WorkflowLimitsError({ reason: 'the agents\' limit needs a number' }));
  return withLimits(records, `${workflow}'s agent limit could not be set`, ({ execute }) => execute(pipe(
    Query.insert(limits, { workflow, budget: maybeValue.value, changed_at }),
    Query.onConflict('workflow', { update: { budget: maybeValue.value, changed_at } }),
  )));
};
