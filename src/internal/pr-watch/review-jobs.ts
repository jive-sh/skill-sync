/**
 * What PR Watch keeps itself: how far each rule's scan has read, the intake links still to look up, one job for each pull
 * request and destination, and the reviews an approval selected.
 */
import { Array as EffectArray, Data, Effect, Option, pipe, Schema } from 'effect';
import { Column, PrimaryKey, Query, Table, Type } from 'effect-qb';
import { databaseFailure, openDatabase, type Database } from '../database';
import type { Ref } from './github';
import { reviewJobsMigrations } from './review-jobs-migrations';

export class ReviewJobsError extends Data.TaggedError('ReviewJobsError')<{ readonly reason: string }> {
  override get message(): string { return this.reason; }
}

const Outcome = Schema.Literals(['conflict', 'revoked', 'changed']);

/** A Slack link to a pull request, and the channel it was read in. */
export type Intake = Ref & { readonly channel: string };

/** One selected review, with the thread its job has opened. */
export interface Selection {
  readonly job: string;
  readonly owner: string;
  readonly outcome: Option.Option<typeof Outcome.Type>;
  readonly thread: Option.Option<string>;
  readonly task: Option.Option<string>;
}

const scans = Table.make('scans', {
  scope: Column.text().pipe(Column.primaryKey),
  login: Column.text(),
  // Each channel with the last message read in it.
  cursors: Column.json(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
});
const intake = pipe(Table.make('intake', {
  scope: Column.text(), channel: Column.text(), repository: Column.text(), number: Column.int(),
}), (t) => PrimaryKey.make(t, [t.scope, t.channel, t.repository, t.number]));
const jobs = Table.make('jobs', {
  id: Column.text().pipe(Column.primaryKey),
  thread: Column.text().pipe(Column.nullable),
  revision: Column.text().pipe(Column.nullable),
  brief: Column.text().pipe(Column.nullable),
  done: Column.boolean(),
  review_owner: Column.text().pipe(Column.nullable),
  publish_owner: Column.text().pipe(Column.nullable),
});
const selections = pipe(Table.make('review_selections', {
  approval: Column.text(),
  position: Column.int(),
  job: Column.text(),
  owner: Column.text(),
  outcome: Column.custom(Outcome, Type.text()).pipe(Column.nullable),
  task: Column.text().pipe(Column.nullable),
}), (t) => PrimaryKey.make(t, [t.approval, t.position]));

const attempt = <A, E, R>(what: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, ReviewJobsError, R> =>
  Effect.mapError(work, (e) => (e instanceof ReviewJobsError ? e : new ReviewJobsError({ reason: `${what}: ${databaseFailure(e)}` })));

export const openReviewJobs = (filename: string) => attempt('the review jobs could not be opened', Effect.map(
  openDatabase({ filename, migrations: reviewJobsMigrations, migrationsTable: 'review_jobs_migrations' }), makeReviewJobs,
));

const makeReviewJobs = ({ execute, transaction }: Database) => {
  const sqlNull = Option.getOrNull(Option.none<string>());
  const reviewedFor = (owner: Option.Option<string>) => Option.match(owner, {
    onNone: () => Query.isNull(jobs.review_owner),
    onSome: (value) => Query.eq(jobs.review_owner, value),
  });
  const sameIntake = (scope: string, { channel, repository, number }: Intake) => Query.and(
    Query.eq(intake.scope, scope), Query.eq(intake.channel, channel), Query.eq(intake.repository, repository), Query.eq(intake.number, number),
  );

  return {
    transaction: <A, E, R>(work: Effect.Effect<A, E, R>) => attempt('the review jobs could not be changed', transaction(work)),

    scanned: (scope: string) => attempt('the last scan could not be read', Effect.map(
      execute(pipe(Query.select({ login: scans.login, cursors: scans.cursors }), Query.from(scans), Query.where(Query.eq(scans.scope, scope)))),
      (rows) => EffectArray.head(rows),
    )),
    recordScan: ({ scope, login, cursors }: { readonly scope: string; readonly login: string; readonly cursors: ReadonlyMap<string, string> }) =>
      attempt('the scan could not be recorded', execute(pipe(
        Query.insert(scans, { scope, login, cursors: [...cursors] }),
        Query.onConflict('scope', { update: { login: Query.excluded(scans.login), cursors: Query.excluded(scans.cursors) } }),
      ))),

    /** The links read in a channel whose pull requests are still to be looked up. */
    pending: ({ scope, channel }: { readonly scope: string; readonly channel: string }) => attempt('the intake links could not be read', execute(pipe(
      Query.select({ repository: intake.repository, number: intake.number }), Query.from(intake),
      Query.where(Query.and(Query.eq(intake.scope, scope), Query.eq(intake.channel, channel))),
    ))),
    remember: (scope: string, { channel, repository, number }: Intake) => attempt('an intake link could not be kept', execute(pipe(
      Query.insert(intake, { scope, channel, repository, number }), Query.onConflict(['scope', 'channel', 'repository', 'number'], {}),
    ))),
    forget: (scope: string, link: Intake) => attempt('an intake link could not be cleared', execute(pipe(Query.delete(intake), Query.where(sameIntake(scope, link))))),

    progress: (job: string): Effect.Effect<Option.Option<Progress>, ReviewJobsError> => attempt('a review job could not be read', Effect.map(
      execute(pipe(
        Query.select({
          thread: jobs.thread, revision: jobs.revision, brief: jobs.brief, done: jobs.done,
          reviewOwner: jobs.review_owner, publishOwner: jobs.publish_owner,
        }),
        Query.from(jobs), Query.where(Query.eq(jobs.id, job)),
      )),
      (rows) => Option.map(EffectArray.head(rows), (row): Progress => ({
        thread: Option.fromNullOr(row.thread),
        revision: Option.fromNullOr(row.revision),
        brief: Option.fromNullOr(row.brief),
        done: row.done,
        reviewOwner: Option.fromNullOr(row.reviewOwner),
        publishOwner: Option.fromNullOr(row.publishOwner),
      })),
    )),
    register: ({ job, done }: { readonly job: string; readonly done: boolean }) => attempt('a review job could not be added', execute(pipe(
      Query.insert(jobs, { id: job, done }), Query.onConflict('id', {}),
    ))),
    /**
     * Claims a silent baseline or pending automatic job once. It keeps the root, but an automatic draft has no proven rule
     * owner. It never reopens a published job.
     */
    enqueue: ({ job, owner }: { readonly job: string; readonly owner: string }) => attempt('a review job could not be queued', transaction(Effect.gen(function* () {
      yield* execute(pipe(Query.insert(jobs, { id: job, done: false, review_owner: owner }), Query.onConflict('id', {})));
      yield* execute(pipe(
        Query.update(jobs, { done: false, review_owner: owner, brief: sqlNull, revision: sqlNull }),
        Query.where(Query.and(Query.eq(jobs.id, job), Query.isNull(jobs.publish_owner), Query.or(
          Query.and(Query.eq(jobs.done, false), Query.isNull(jobs.review_owner)),
          Query.and(Query.eq(jobs.done, true), Query.isNull(jobs.thread)),
        ))),
      ));
    }))),
    recordThread: ({ job, thread }: { readonly job: string; readonly thread: string }) => attempt('a review thread could not be recorded', execute(pipe(
      Query.update(jobs, { thread }), Query.where(Query.eq(jobs.id, job)),
    ))),
    recordDraft: ({ job, brief, revision }: { readonly job: string; readonly brief: string; readonly revision: string }) =>
      attempt('a brief could not be recorded', execute(pipe(Query.update(jobs, { brief, revision }), Query.where(Query.eq(jobs.id, job))))),
    /** Whether `owner` may publish the draft. An interrupted send may have arrived, so only its original publisher can reconcile it. */
    claimPublication: ({ job, owner, reviewOwner, revision }: Publication) => attempt('a brief could not be claimed', Effect.map(
      execute(pipe(
        Query.update(jobs, { publish_owner: owner }),
        Query.where(Query.and(
          Query.eq(jobs.id, job), Query.eq(jobs.done, false), reviewedFor(reviewOwner), Query.eq(jobs.revision, revision),
          Query.or(Query.isNull(jobs.publish_owner), Query.eq(jobs.publish_owner, owner)),
        )),
        Query.returning({ id: jobs.id }),
      )),
      (claimed) => claimed.length > 0,
    )),
    recordPublication: ({ job, owner, reviewOwner, revision }: Publication) => attempt('a published brief could not be recorded', Effect.map(
      execute(pipe(
        Query.update(jobs, { done: true, brief: sqlNull }),
        Query.where(Query.and(Query.eq(jobs.id, job), Query.eq(jobs.publish_owner, owner), reviewedFor(reviewOwner), Query.eq(jobs.revision, revision))),
        Query.returning({ id: jobs.id }),
      )),
      (published) => published.length > 0,
    )),
    /** Keeps a root found in Slack whose creation was never confirmed. */
    recordFoundThread: ({ job, thread, owner }: { readonly job: string; readonly thread: string; readonly owner: string }) =>
      attempt('a found review thread could not be recorded', execute(pipe(
        Query.update(jobs, { thread }),
        Query.where(Query.and(Query.eq(jobs.id, job), Query.isNull(jobs.thread), Query.eq(jobs.review_owner, owner), Query.eq(jobs.done, false))),
      ))),

    /** What an approval selected, in its order. */
    selected: (approval: string): Effect.Effect<ReadonlyArray<Selection>, ReviewJobsError> => attempt('a selection could not be read', Effect.map(
      execute(pipe(
        Query.select({ job: selections.job, owner: selections.owner, outcome: selections.outcome, task: selections.task, thread: jobs.thread }),
        Query.from(selections), Query.leftJoin(jobs, Query.eq(jobs.id, selections.job)),
        Query.where(Query.eq(selections.approval, approval)), Query.orderBy(selections.position),
      )),
      (rows) => rows.map((row): Selection => ({
        job: row.job,
        owner: row.owner,
        outcome: Option.fromNullishOr(row.outcome),
        task: Option.fromNullishOr(row.task),
        thread: Option.fromNullishOr(row.thread),
      })),
    )),
    recordSelection: ({ approval, position, selection, task }: {
      readonly approval: string; readonly position: number; readonly selection: Selection; readonly task: Option.Option<string>;
    }) => attempt('a selection could not be recorded', execute(Query.insert(selections, {
      approval,
      position,
      job: selection.job,
      owner: selection.owner,
      outcome: Option.getOrNull(selection.outcome),
      task: Option.getOrNull(task),
    }))),
    /** Names the run of a selection recorded before the platform ran it. */
    recordTask: ({ approval, task }: { readonly approval: string; readonly task: string }) => attempt('a selection\'s run could not be recorded', execute(pipe(
      Query.update(selections, { task }), Query.where(Query.and(Query.eq(selections.approval, approval), Query.isNull(selections.task))),
    ))),
    markChanged: ({ approval, position }: { readonly approval: string; readonly position: number }) => attempt('a selection could not be closed', execute(pipe(
      Query.update(selections, { outcome: 'changed' as const }), Query.where(Query.and(Query.eq(selections.approval, approval), Query.eq(selections.position, position))),
    ))),
    /** Closes a job no thread was opened for, and every selection of it, once its review request is withdrawn. */
    revoke: ({ job, owner }: { readonly job: string; readonly owner: string }) => attempt('a withdrawn review could not be closed', transaction(Effect.gen(function* () {
      yield* execute(pipe(
        Query.update(jobs, { done: true }), Query.where(Query.and(Query.eq(jobs.id, job), Query.eq(jobs.review_owner, owner), Query.isNull(jobs.thread))),
      ));
      yield* execute(pipe(
        Query.update(selections, { outcome: 'revoked' as const }),
        Query.where(Query.and(Query.eq(selections.job, job), Query.eq(selections.owner, owner), Query.isNull(selections.outcome))),
      ));
    }))),
  };
};

/** How far a job has got. */
export interface Progress {
  readonly thread: Option.Option<string>;
  readonly revision: Option.Option<string>;
  readonly brief: Option.Option<string>;
  readonly done: boolean;
  /** The rule a person selected the review through, if one did. */
  readonly reviewOwner: Option.Option<string>;
  /** The rule whose brief is being sent, or was. */
  readonly publishOwner: Option.Option<string>;
}

/** One rule's publication of a job's draft: `reviewOwner` is the rule a person selected the review through, if one did. */
interface Publication {
  readonly job: string;
  readonly owner: string;
  readonly reviewOwner: Option.Option<string>;
  readonly revision: string;
}
