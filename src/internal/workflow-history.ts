import { isMadeOfWorkflows, queueOrder, RUN_ENDS, type WorkflowDeclaration, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import {
  finishedActivityRuntime, type ActivityAttempt, type ActivityCompletion, type ActivityHistory, type ActivityRuntime,
  type ActivityWorkflow,
} from 'skill-sync-managed-runtime/activity';
import { openToRead } from './database';
import { workflowActivity, workflowModelsOption } from './workflow-activity';

const steps = Table.make('step_runs', {
  id: Column.int().pipe(Column.primaryKey), workflow: Column.text(), run: Column.text(), step: Column.text(),
  subject: Column.text().pipe(Column.nullable), waiting: Column.text().pipe(Column.nullable),
  started: Column.real(), ended: Column.real().pipe(Column.nullable), cpu_seconds: Column.real().pipe(Column.nullable),
  outcome: Column.text().pipe(Column.nullable), scope: Column.text().pipe(Column.nullable),
});
const tasks = Table.make('tasks', {
  id: Column.int().pipe(Column.primaryKey), workflow: Column.text(), item: Column.text(), created_at: Column.real(),
});
const notes = Table.make('task_notes', {
  id: Column.int().pipe(Column.primaryKey), task: Column.int(), at: Column.real(), kind: Column.text(),
  why: Column.text(),
});

// Match the local platform's ENTERS_THE_QUEUE, including pre-upgrade notes. A lapsed block keeps its place.
const admissionNote = Query.or(
  Query.in(notes.kind, 'queued', 'listed again', 'needs an agent', 'reopened', 'new input', 'resumed', 'released', 'removed'),
  Query.and(Query.eq(notes.kind, 'unblocked'), Query.neq(notes.why, 'something new since its last failed try')),
  Query.and(Query.eq(notes.kind, 'outcome'), Query.neq(notes.why, 'stood down')),
);

interface RecordedStep {
  readonly id: number;
  readonly run: string;
  readonly step: string;
  readonly started: number;
  readonly ended: number | null;
  readonly cpu: number | null;
  readonly task: number | null;
  readonly entered: number | null;
  readonly outcome: string | null;
}

/** Read every step of a retained run, even when it crossed the oldest window boundary. No output, note or model text. */
const recent = Table.alias(steps, 'recent');
const recordsOf = (input: Pick<Source, 'file' | 'declaration' | 'asOf'>) => Effect.scoped(Effect.gen(function* () {
  const { execute } = yield* openToRead(input.file);
  const rows: readonly RecordedStep[] = yield* execute(pipe(
    Query.select({
      id: steps.id, run: steps.run, step: steps.step, started: steps.started, ended: steps.ended, cpu: steps.cpu_seconds,
      task: tasks.id, entered: tasks.created_at, outcome: steps.outcome,
    }),
    Query.from(steps),
    Query.leftJoin(tasks, Query.and(Query.eq(tasks.workflow, steps.workflow),
      Query.eq(tasks.item, Option.isNone(Option.fromNullishOr(input.declaration.item)) ? steps.run : steps.subject))),
    Query.where(Query.and(
      Query.eq(steps.workflow, input.declaration.name),
      Query.or(Query.isNull(steps.scope), Query.notIn(steps.scope, 'nothing', 'none due')),
      Query.or(Query.isNull(steps.waiting), Query.isNotNull(steps.subject)),
      // Materialize the recent run IDs once. A correlated lookup scans the workflow for every step in SQLite.
      Query.inSubquery(steps.run, pipe(Query.select({ value: recent.run }), Query.from(recent), Query.where(Query.and(
        Query.eq(recent.workflow, input.declaration.name),
        Query.or(Query.isNull(recent.ended), Query.gte(recent.ended, input.asOf / 1000 - 7 * 86400)),
      )))),
    )),
    Query.orderBy(steps.started), Query.orderBy(steps.id),
  ));
  // A task made for a run has no earlier run to requeue it. A queue head can have thousands of admissions.
  if (!input.declaration.picksQueueHead || !rows.length) return rows;
  const admissions = yield* execute(pipe(
    Query.select({ id: notes.id, task: tasks.id, at: notes.at }), Query.from(tasks),
    Query.innerJoin(notes, Query.eq(notes.task, tasks.id)),
    Query.where(Query.and(Query.eq(tasks.workflow, input.declaration.name), admissionNote)),
    Query.orderBy(notes.at),
  ));
  // Walk both series once. At each start use the newest note ID already written for that task, even after a clock change.
  const latest = new Map<number, { readonly id: number; readonly at: number }>();
  let next = 0;
  return rows.map(row => {
    for (;;) {
      const maybeNote = EffectArray.get(admissions, next);
      if (Option.isNone(maybeNote) || maybeNote.value.at > row.started) break;
      const note = maybeNote.value;
      next += 1;
      const maybeLatest = Option.fromUndefinedOr(latest.get(note.task));
      if (Option.getOrElse(Option.map(maybeLatest, (prev) => prev.id), () => -1) < note.id) latest.set(note.task, note);
    }
    const maybeEntry = Option.flatMap(Option.fromNullOr(row.task), (taskId) => Option.fromUndefinedOr(latest.get(taskId)));
    return Option.match(maybeEntry, {
      onNone: () => row,
      onSome: (entry) => ({ ...row, entered: entry.at }),
    });
  });
}));

const millis = (seconds: number) => Math.round(seconds * 1000);

function incoming(workflow: ActivityWorkflow, step: string, from: Option.Option<string> = Option.none()): Option.Option<string> {
  const edges = workflow.edges.filter(edge => edge.to === step && Option.match(from, {
    onNone: () => workflow.inputs.some(input => input.id === edge.from),
    onSome: (source) => edge.from === source,
  }));
  return edges.length === 1 ? Option.map(EffectArray.head(edges), (edge) => edge.id) : Option.none();
}

type Running = NonNullable<ActivityHistory['running']>[number] & { readonly runId: string };
type Queued = NonNullable<ActivityHistory['queued']>[number];

export function history(input: {
  readonly workflow: ActivityWorkflow;
  readonly asOf: number;
  readonly records: readonly RecordedStep[];
  readonly unfinished: ReadonlySet<string>;
  readonly queued: readonly Queued[];
}): ActivityHistory {
  const { workflow, records, asOf, unfinished, queued } = input;
  const running: Running[] = [];
  const attempts: ActivityAttempt[] = [];
  const completions: ActivityCompletion[] = [];
  const arrivals: number[] = queued.map(task => task.since);
  const runs = new Map<string, RecordedStep[]>();
  for (const record of records) {
    const maybeGroup = Option.fromUndefinedOr(runs.get(record.run));
    if (Option.isSome(maybeGroup)) maybeGroup.value.push(record);
    else runs.set(record.run, [record]);
  }
  for (const [runId, calls] of runs) {
    const maybeFirst = EffectArray.head(calls);
    if (Option.isNone(maybeFirst)) continue;
    const first = maybeFirst.value;
    let end = -Infinity;
    let open = false;
    const startedAt = millis(first.started);
    const maybeQueuedAt = Option.map(
      Option.filter(Option.fromNullOr(first.entered), (entered) => entered <= first.started),
      millis,
    );
    const admission = Option.match(maybeQueuedAt, {
      onNone: () => ({}),
      onSome: (queuedAt) => ({ queuedAt }),
    });
    const taskId = Option.match(Option.fromNullOr(first.task), {
      onNone: () => 'run-' + first.id,
      onSome: (task) => String(task),
    });
    arrivals.push(Option.getOrElse(maybeQueuedAt, () => startedAt));
    let maybePrevious = Option.none<RecordedStep>();
    const retries = new Map<string, Option.Option<string>>();
    for (const call of calls) {
      const step = call.step;
      const maybeSource = Option.flatMap(maybePrevious, (prev) =>
        Option.map(
          Option.filter(Option.fromNullOr(prev.ended), (ended) => ended <= call.started),
          () => prev.step,
        ));
      const maybeEdge = Option.match(Option.fromUndefinedOr(retries.get(step)), {
        onSome: (retryEdge) => retryEdge,
        onNone: () => incoming(workflow, step, maybeSource),
      });
      const position = {
        ...Option.match(maybeEdge, { onNone: () => ({}), onSome: (edge) => ({ edge }) }),
        ...(call === first ? admission : {}),
      };
      const maybeEnded = Option.fromNullOr(call.ended);
      if (Option.isNone(maybeEnded)) {
        open = true;
        if (unfinished.has(runId)) {
          running.push({ id: taskId, runId, title: step + ' · ' + taskId, since: millis(call.started), step, ...position });
        }
        continue;
      }
      end = Math.max(end, maybeEnded.value);
      attempts.push({
        runId, taskId, step, startedAt: millis(call.started), endedAt: millis(maybeEnded.value),
        ...position,
        ...Option.match(Option.fromNullOr(call.cpu), { onNone: () => ({}), onSome: (cpu) => ({ cpuMs: cpu * 1000 }) }),
        ...(call.outcome === 'interrupted' ? { settled: false } : {}),
      });
      if (call.outcome === 'interrupted') retries.set(step, maybeEdge);
      else {
        retries.delete(step);
        maybePrevious = Option.some(call);
      }
    }
    if (!unfinished.has(runId) && !open && retries.size === 0) {
      completions.push({ runId, taskId, startedAt, ...admission, endedAt: millis(end), end: RUN_ENDS });
    }
  }
  return { workflow, asOf, attempts, completions, running, queued, arrivals };
}

interface Source {
  readonly file: string;
  readonly platform: WorkflowPlatform<never>;
  readonly declaration: WorkflowDeclaration;
  readonly asOf: number;
}

const absent = Option.getOrNull(Option.none());
const unavailableRuntime = (workflow: ActivityWorkflow, asOf: number) => finishedActivityRuntime({
  workflow, asOf, attempts: absent, completions: absent, running: absent, queued: absent,
}, { localCounts: 'available' });

const toOption = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, never, R> =>
  Effect.orElseSucceed(Effect.map(effect, Option.some), () => Option.none<A>());

/** The store keeps no trigger ID for a step with multiple inputs, and no record for an edge into an end. */
export function localRuntime(data: ActivityHistory): ActivityRuntime {
  const runtime = finishedActivityRuntime(data, { localCounts: 'available' });
  const { workflow, asOf } = data;
  const unavailable = unavailableRuntime(workflow, asOf);
  const unknown = new Set<string>();
  for (const edge of workflow.edges) {
    const input = workflow.inputs.some(i => i.id === edge.from);
    if (edge.to === RUN_ENDS || (input && Option.isNone(incoming(workflow, edge.to)))
      || (!input && Option.isNone(incoming(workflow, edge.to, Option.some(edge.from))))) unknown.add(edge.id);
  }
  return {
    ...runtime,
    edges: Object.fromEntries(Object.entries(runtime.edges).map(([id, value]) => [
      id,
      unknown.has(id) ? Option.getOrElse(Option.fromUndefinedOr(unavailable.edges[id]), () => value) : value,
    ])),
  };
}

const readOne = (
  input: Source,
  maybeModelGroups: Option.Option<NonNullable<ActivityRuntime['modelGroups']>> = Option.none(),
) => Effect.gen(function* () {
  const { declaration, platform, asOf } = input;
  const workflow = workflowActivity(declaration);
  const records = yield* recordsOf(input);
  const active = yield* platform.storage.engine.unfinishedRuns();
  const unfinished = new Set(active.filter(run => run.workflow === declaration.name).map(run => run.run));
  const queued: Queued[] = [];
  const maybeFirstStep = EffectArray.head(workflow.steps);
  if (declaration.picksQueueHead && Option.isSome(maybeFirstStep)) {
    const step = maybeFirstStep.value.id;
    const maybeEdge = incoming(workflow, step);
    const tasks = yield* platform.tasks.taskSummaries({ workflow: declaration.name });
    for (const task of queueOrder(tasks)) {
      queued.push({
        id: String(task.id), title: declaration.name + ' · ' + task.id, since: millis(task.noted.entered.at),
        ...Option.match(maybeEdge, {
          onNone: () => ({ step }),
          onSome: (edge) => ({ edge }),
        }),
      });
    }
  }
  return localRuntime({
    ...history({ workflow, asOf, records, unfinished, queued }),
    ...Option.match(maybeModelGroups, {
      onNone: () => ({}),
      onSome: (modelGroups) => ({ modelGroups }),
    }),
  });
});

/** Feed-only workflows have no run of their own. Each node reports the independently triggered workflow it names. */
export const readActivity = (input: Source) => Effect.gen(function* () {
  const { declaration, platform, asOf } = input;
  const workflow = workflowActivity(declaration);
  const unavailable = unavailableRuntime(workflow, asOf);
  const read = (source: Source) => toOption(readOne(source));
  if (!isMadeOfWorkflows(declaration)) {
    const maybeRouting = workflowModelsOption(declaration);
    const maybeModelGroups = Option.isSome(maybeRouting)
      ? yield* toOption(Effect.tryPromise(() => maybeRouting.value.report()))
      : Option.none<NonNullable<ActivityRuntime['modelGroups']>>();
    const runtime = yield* Effect.orElseSucceed(readOne(input, maybeModelGroups), () => ({
      ...unavailable,
      ...Option.match(maybeModelGroups, {
        onNone: () => ({}),
        onSome: (modelGroups) => ({ modelGroups }),
      }),
    }));
    return { workflow, runtime };
  }
  const steps: Record<string, ActivityRuntime['workflow']> = {};
  for (const step of declaration.steps()) {
    const maybeChild = Option.flatMap(Option.fromUndefinedOr(step.workflow), (name) =>
      EffectArray.findFirst(platform.steps.declaredWorkflows(), (d) => d.name === name));
    if (Option.isSome(maybeChild)) {
      const maybeMeasured = yield* read({ ...input, declaration: maybeChild.value });
      if (Option.isSome(maybeMeasured)) steps[step.name] = maybeMeasured.value.workflow;
    }
  }
  return { workflow, runtime: { ...unavailable, steps: { ...unavailable.steps, ...steps } } };
});
