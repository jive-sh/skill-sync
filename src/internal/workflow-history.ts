import { isMadeOfWorkflows, queueOrder, RUN_ENDS, type WorkflowDeclaration, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, pipe } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import {
  finishedActivityRuntime, type ActivityAttempt, type ActivityCompletion, type ActivityHistory, type ActivityRuntime,
  type ActivityWorkflow,
} from 'skill-sync-managed-runtime/activity';
import { openToRead } from './database';
import { workflowActivity, workflowModels } from './workflow-activity';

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
      Query.eq(tasks.item, input.declaration.item === null ? steps.run : steps.subject))),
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
    while (next < admissions.length && admissions[next]!.at <= row.started) {
      const note = admissions[next++]!;
      if ((latest.get(note.task)?.id ?? -1) < note.id) latest.set(note.task, note);
    }
    const entry = row.task === null ? undefined : latest.get(row.task);
    return entry === undefined ? row : { ...row, entered: entry.at };
  });
}));

const millis = (seconds: number) => Math.round(seconds * 1000);

function incoming(workflow: ActivityWorkflow, step: string, from?: string) {
  const edges = workflow.edges.filter(edge => edge.to === step && (from === undefined
    ? workflow.inputs.some(input => input.id === edge.from) : edge.from === from));
  return edges.length === 1 ? edges[0]!.id : undefined;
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
    const group = runs.get(record.run);
    if (group) group.push(record);
    else runs.set(record.run, [record]);
  }
  for (const [runId, calls] of runs) {
    const first = calls[0]!;
    let end = -Infinity;
    let open = false;
    const startedAt = millis(first.started);
    const admission = first.entered !== null && first.entered <= first.started ? { queuedAt: millis(first.entered) } : {};
    const taskId = first.task === null ? 'run-' + first.id : String(first.task);
    arrivals.push(admission.queuedAt ?? startedAt);
    let previous: RecordedStep | undefined;
    const retries = new Map<string, string | undefined>();
    for (const call of calls) {
      const step = call.step;
      const source = previous && previous.ended !== null && previous.ended <= call.started ? previous.step : undefined;
      const edge = retries.has(step) ? retries.get(step) : incoming(workflow, step, source);
      const position = { ...(edge === undefined ? {} : { edge }), ...(call === first ? admission : {}) };
      if (call.ended === null) {
        open = true;
        if (unfinished.has(runId)) {
          running.push({ id: taskId, runId, title: step + ' · ' + taskId, since: millis(call.started), step, ...position });
        }
        continue;
      }
      end = Math.max(end, call.ended);
      attempts.push({
        runId, taskId, step, startedAt: millis(call.started), endedAt: millis(call.ended),
        ...position,
        ...(call.cpu === null ? {} : { cpuMs: call.cpu * 1000 }),
        ...(call.outcome === 'interrupted' ? { settled: false } : {}),
      });
      if (call.outcome === 'interrupted') retries.set(step, edge);
      else {
        retries.delete(step);
        previous = call;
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

const unavailableRuntime = (workflow: ActivityWorkflow, asOf: number) => finishedActivityRuntime({
  workflow, asOf, attempts: null, completions: null, running: null, queued: null,
}, { localCounts: 'available' });

/** The store keeps no trigger ID for a step with multiple inputs, and no record for an edge into an end. */
export function localRuntime(data: ActivityHistory): ActivityRuntime {
  const runtime = finishedActivityRuntime(data, { localCounts: 'available' });
  const { workflow, asOf } = data;
  const unavailable = unavailableRuntime(workflow, asOf);
  const unknown = new Set<string>();
  for (const edge of workflow.edges) {
    const input = workflow.inputs.some(i => i.id === edge.from);
    if (edge.to === RUN_ENDS || (input && incoming(workflow, edge.to) === undefined)
      || (!input && incoming(workflow, edge.to, edge.from) === undefined)) unknown.add(edge.id);
  }
  return {
    ...runtime,
    edges: Object.fromEntries(Object.entries(runtime.edges).map(([id, value]) =>
      [id, unknown.has(id) ? unavailable.edges[id]! : value])),
  };
}

const readOne = (input: Source, modelGroups?: ActivityHistory['modelGroups']) => Effect.gen(function* () {
  const { declaration, platform, asOf } = input;
  const workflow = workflowActivity(declaration);
  const records = yield* recordsOf(input);
  const active = yield* platform.storage.engine.unfinishedRuns();
  const unfinished = new Set(active.filter(run => run.workflow === declaration.name).map(run => run.run));
  const queued: Queued[] = [];
  if (declaration.picksQueueHead) {
    const step = workflow.steps[0]!.id;
    const edge = incoming(workflow, step);
    const tasks = yield* platform.tasks.taskSummaries({ workflow: declaration.name });
    for (const task of queueOrder(tasks)) {
      queued.push({
        id: String(task.id), title: declaration.name + ' · ' + task.id, since: millis(task.noted.entered.at),
        ...(edge === undefined ? { step } : { edge }),
      });
    }
  }
  return localRuntime({ ...history({ workflow, asOf, records, unfinished, queued }), ...(modelGroups && { modelGroups }) });
});

/** Feed-only workflows have no run of their own. Each node reports the independently triggered workflow it names. */
export const readActivity = (input: Source) => Effect.gen(function* () {
  const { declaration, platform, asOf } = input;
  const workflow = workflowActivity(declaration);
  const unavailable = unavailableRuntime(workflow, asOf);
  const read = (source: Source) => Effect.orElseSucceed(readOne(source), () => undefined);
  if (!isMadeOfWorkflows(declaration)) {
    const routing = workflowModels(declaration);
    const modelGroups = routing && (yield* Effect.orElseSucceed(Effect.tryPromise(routing.report), () => undefined));
    const runtime = yield* Effect.orElseSucceed(readOne(input, modelGroups), () => ({
      ...unavailable, ...(modelGroups && { modelGroups }),
    }));
    return { workflow, runtime };
  }
  const steps: Record<string, ActivityRuntime['workflow']> = {};
  for (const step of declaration.steps()) {
    const child = platform.steps.declaredWorkflows().find(d => d.name === step.workflow);
    if (child) {
      const measured = yield* read({ ...input, declaration: child });
      if (measured) steps[step.name] = measured.workflow;
    }
  }
  return { workflow, runtime: { ...unavailable, steps: { ...unavailable.steps, ...steps } } };
});
