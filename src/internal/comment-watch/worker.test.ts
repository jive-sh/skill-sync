/**
 * Which run a worker report is for, and the update it may give, from T3 state as the owning thread copies it. T3 never
 * reopens a task: after a follow-up is sent into the child, task_status still shows its first run's end, and the follow-up's
 * run is the child thread's (T3's `readTask`, `hasPendingChildRuns` and `latestTerminalResultRun`).
 */
import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { confirmsAssignment, runOrdinal, runOrdinalOption, workerReport, type Worker, type WorkerSource } from './worker';

const KEY = '048cc4d09d9b0952ac330e34';
const PROJECT = 'a-project';
const SOURCES: ReadonlyArray<WorkerSource> = ['discord', 'slack'];
const NONE = Option.getOrNull(Option.none());

/** The IDs T3 gives the child an approval's owner starts with delegate_task, as a live report has them, and its runs by ordinal. */
const child = (source: WorkerSource) => {
  const task = `node:delegated-task:command%3Amcp%3Aaeac2dbe-ac82-4630-b711-f2c9556e261b%3Adelegate-task%3A${source}-${KEY}-1`;
  const thread = task.replace('node:', 'thread:');
  return { task, thread, run: (ordinal: number) => `run:thread:${encodeURIComponent(thread)}:ordinal:${ordinal}` };
};

/**
 * The task's status and last ended run, and the latest and active runs of the thread read beside it, by ordinal. The thread's
 * status is the task's unless given, as is the last ended run's; `pending` is a later run of the child going on.
 */
const report = ({
  source, status, ended, latest, active, endedStatus, threadStatus, thread, pending = false, requests = 0,
}: {
  readonly source: WorkerSource; readonly status: string; readonly ended: Option.Option<number>; readonly latest: number; readonly active: Option.Option<number>;
  readonly endedStatus?: string; readonly threadStatus?: string; readonly thread?: string; readonly pending?: boolean; readonly requests?: number;
}) => {
  const ids = child(source);
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'].includes(status);
  return {
    attempt: 1,
    task: {
      taskId: ids.task, childNodeId: ids.task, childThreadId: ids.thread, childRunId: ids.run(1), providerInstanceId: 'claudeAgent',
      status, workState: terminal ? 'result_available' : 'working', hasPendingQuestion: false, pendingApproval: NONE,
      hasPendingChildRuns: pending, latestTerminalRunId: Option.getOrNull(Option.map(ended, (n) => ids.run(n))),
      latestTerminalStatus: Option.getOrNull(Option.map(ended, () => Option.getOrElse(Option.fromUndefinedOr(endedStatus), () => status))),
    },
    thread: {
      threadId: Option.getOrElse(Option.fromUndefinedOr(thread), () => ids.thread), parentThreadId: 'owner', relationshipToParent: 'subagent',
      projectId: PROJECT, providerInstanceId: 'claudeAgent', status: Option.getOrElse(Option.fromUndefinedOr(threadStatus), () => status),
      latestRunId: ids.run(latest), activeRunId: Option.getOrNull(Option.map(active, (n) => ids.run(n))),
      pendingRequestCount: requests, archived: false, settled: false,
    },
  };
};
const reported = (input: { readonly source: WorkerSource; readonly state: ReturnType<typeof report>; readonly fields?: Readonly<Record<string, string>> }) =>
  workerReport({ text: JSON.stringify({ ...input.state, ...input.fields }), project: PROJECT, source: input.source, key: KEY });
const workerOf = (input: { readonly source: WorkerSource; readonly run: number; readonly state: Worker['state'] }) => {
  const ids = child(input.source);
  return { attempt: 1, owner: 'owner', task: ids.task, node: ids.task, provider: 'claudeAgent', thread: ids.thread, run: ids.run(input.run), state: input.state };
};

test.each(SOURCES.flatMap((source) => (['completed', 'failed'] as const).map((status) => ({ source, status }))))(
  '$source: a follow-up run that $status in the child is the run the report is for, though the task still shows its first run’s end',
  ({ source, status }) => {
    const state = report({ source, status: 'completed', ended: Option.some(2), endedStatus: status, threadStatus: status, latest: 2, active: Option.none() });
    expect(reported({ source, state })).toEqual({ worker: workerOf({ source, run: 2, state: status }), firstRun: child(source).run(1) });
  },
);

test.each(SOURCES.flatMap((source) => [
  { source, name: 'running', requests: 0, state: 'running' as const },
  { source, name: 'waiting on a request in the child', requests: 1, state: 'waiting' as const },
]))('$source: a follow-up run still $name is the run the report is for, with its own state', ({ source, requests, state }) => {
  // The person's answer to a Blocked post started run 2: T3 shows it as a pending child run of the task that ended.
  const going = report({ source, status: 'completed', ended: Option.some(1), latest: 2, active: Option.some(2), threadStatus: 'running', pending: true, requests });
  expect(reported({ source, state: going })).toEqual({ worker: workerOf({ source, run: 2, state }), firstRun: child(source).run(1) });
});

test.each(SOURCES.flatMap((source) => [
  { source, name: 'a later run going on that the task does not show', status: 'completed', ended: Option.some(1), latest: 2, active: Option.some(2), threadStatus: 'running' },
  { source, name: 'the first run still going in a task that ended', status: 'completed', ended: Option.some(1), latest: 1, active: Option.some(1), threadStatus: 'running', pending: true },
  { source, name: 'an ended run still marked active', status: 'completed', ended: Option.some(2), latest: 2, active: Option.some(2) },
  { source, name: 'an ended run with a later one waiting to start', status: 'completed', ended: Option.some(1), latest: 2, active: Option.none() },
  { source, name: 'a later run whose end the thread does not show', status: 'completed', ended: Option.some(2), endedStatus: 'failed', latest: 2, active: Option.none() },
  { source, name: "another child's thread", status: 'completed', ended: Option.some(2), latest: 2, active: Option.none(), thread: 'thread:another-child' },
]))('$source: $name is refused', ({ source, name: _, ...state }) => {
  expect(reported({ source, state: report({ source, ...state }) })).toEqual({ refused: 'the task and current T3 worker run do not match' });
});

test.each(SOURCES)('%s keeps completion evidence checks when the verified reply contains images', source => {
  const state = report({ source, status: 'completed', ended: Option.some(1), latest: 1, active: Option.none() });
  const done = '- Done in https://github.com/owner/repo/commit/' + 'a'.repeat(40) + '. I added images.';
  const checks = '- The [checks](https://example.org/runs/23) passed.';
  const verify = (last: string) => workerReport({ key: KEY, source, project: PROJECT, text: JSON.stringify({
    ...state, verified: { parts: [{ text: done }, { path: 'icons/gate.png', alt: 'A decision' }, { text: last }] },
  }) });
  expect(verify(checks)).toMatchObject({ verified: { words: done + '\n' + checks, images: [{ path: 'icons/gate.png', alt: 'A decision', after: 1 }] } });
  expect(verify('- I did not check.')).toHaveProperty('refused');
});

test('slack: a first run whose end the task does not confirm is refused', () => {
  const state = report({ source: 'slack', status: 'completed', ended: Option.some(1), latest: 1, active: Option.none(), endedStatus: 'failed' });
  expect(reported({ source: 'slack', state })).toEqual({ refused: 'the task does not confirm this worker run' });
});

/** The task's first run, at work or ended with `status`, as a report gives it. */
const firstRun = (input: { readonly source: WorkerSource; readonly status: string }) => {
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'].includes(input.status);
  const state = report({
    source: input.source, status: input.status === 'waiting' ? 'running' : input.status,
    ended: terminal ? Option.some(1) : Option.none(), latest: 1, active: terminal ? Option.none() : Option.some(1),
  });
  return input.status === 'waiting' ? { ...state, task: { ...state.task, hasPendingQuestion: true } } : state;
};
const CHECK_IN = '- Done: I added the progress table and its tests.\n- Remaining: CI is running on the branch now.';
const BLOCKED = [
  '- Done: I shipped 0.31.17 with the new footer.',
  '- Remaining: The date format is yours to choose, so the work stops here.',
  '- Which date format should the footer use?',
  '  - Keep ISO dates as they are now (recommended).',
  '  - Switch to the reader’s local format.',
].join('\n');

test.each(SOURCES.flatMap((source) => (['running', 'waiting'] as const).map((status) => ({ source, status }))))('$source: a $status worker gives the hour’s check-in', ({ source, status }) => {
  expect(reported({ source, state: firstRun({ source, status }), fields: { progress: `  ${CHECK_IN}\n` } })).toEqual({
    worker: workerOf({ source, run: 1, state: status }), firstRun: child(source).run(1), progress: CHECK_IN, statedModel: Option.none(),
  });
});

test.each(SOURCES)('%s: a worker turn that ended gives a Blocked report, and so does a later one', (source) => {
  expect(reported({ source, state: firstRun({ source, status: 'completed' }), fields: { blocked: `\n${BLOCKED}  ` } })).toEqual({
    worker: workerOf({ source, run: 1, state: 'completed' }), firstRun: child(source).run(1), blocked: BLOCKED, statedModel: Option.none(),
  });
  const later = report({ source, status: 'completed', ended: Option.some(2), latest: 2, active: Option.none() });
  expect(reported({ source, state: later, fields: { blocked: BLOCKED } })).toEqual({
    worker: workerOf({ source, run: 2, state: 'completed' }), firstRun: child(source).run(1), blocked: BLOCKED, statedModel: Option.none(),
  });
});

test.each(SOURCES)('%s: the last line of a check-in, a Blocked report or a verified result names its model, and is taken off before its words are checked', (source) => {
  const model = '\nModel: claude-opus-5-5';
  expect(reported({ source, state: firstRun({ source, status: 'running' }), fields: { progress: CHECK_IN + model } }))
    .toMatchObject({ progress: CHECK_IN, statedModel: Option.some('claude-opus-5-5') });
  expect(reported({ source, state: firstRun({ source, status: 'completed' }), fields: { blocked: BLOCKED + model } }))
    .toMatchObject({ blocked: BLOCKED, statedModel: Option.some('claude-opus-5-5') });
  const done = `- Done in https://github.com/owner/repo/commit/${'a'.repeat(40)}. I added it.\n- The [checks](https://example.org/runs/23) passed.`;
  const ended = report({ source, status: 'completed', ended: Option.some(1), latest: 1, active: Option.none() });
  expect(workerReport({ key: KEY, source, project: PROJECT, text: JSON.stringify({ ...ended, verified: done + model }) }))
    .toMatchObject({ verified: { words: done }, statedModel: Option.some('claude-opus-5-5') });
});

test.each(SOURCES.flatMap((source) => [
  { source, name: 'an ended worker', status: 'completed', fields: { progress: CHECK_IN }, why: 'the worker is completed: report that without "progress"' },
  { source, name: 'a failed worker', status: 'failed', fields: { progress: CHECK_IN }, why: 'the worker is failed: report that without "progress"' },
  { source, name: 'four sentences', status: 'running', fields: { progress: '- Done: I added it. I tested it.\n- Remaining: I push it. CI runs.' }, why: 'at most 3 sentences in all its bullets' },
  { source, name: 'bullets without the labels', status: 'running', fields: { progress: '- I added it.\n- CI runs.' }, why: 'a check-in is two bullets in order' },
  { source, name: 'a result beside it', status: 'running', fields: { progress: CHECK_IN, verified: '- Done in x.' }, why: 'a report gives one of "progress", "blocked" and "verified" at most' },
  { source, name: 'more than one Discord message', status: 'running', fields: { progress: `- Done: I pushed [the branch](https://example.invalid/${'a'.repeat(1700)}).\n- Remaining: CI is running.` }, why: 'a check-in holds at most 1700 characters' },
]))('$source: a check-in from $name is refused', ({ source, status, fields, why }) => {
  expect(reported({ source, state: firstRun({ source, status }), fields })).toEqual({ refused: expect.stringContaining(why) });
});

test.each(SOURCES.flatMap((source) => [
  { source, name: 'a running worker', status: 'running', fields: { blocked: BLOCKED }, why: 'the worker is running: a Blocked report ends its turn' },
  { source, name: 'a waiting worker', status: 'waiting', fields: { blocked: BLOCKED }, why: 'the worker is waiting: a Blocked report ends its turn' },
  { source, name: 'a failed worker', status: 'failed', fields: { blocked: BLOCKED }, why: 'the worker is failed: a Blocked report ends its turn' },
  { source, name: 'no question', status: 'completed', fields: { blocked: BLOCKED.split('\n').slice(0, 2).join('\n') }, why: 'a Blocked report is three bullets in order' },
  { source, name: 'options on one bullet', status: 'completed', fields: { blocked: BLOCKED.split('\n').slice(0, 3).join('\n') }, why: 'put each option of the question on a bullet of its own' },
  { source, name: 'no option recommended', status: 'completed', fields: { blocked: BLOCKED.replace(' (recommended)', '') }, why: 'mark the one option you recommend' },
  { source, name: 'a check-in beside it', status: 'completed', fields: { blocked: BLOCKED, progress: CHECK_IN }, why: 'a report gives one of "progress", "blocked" and "verified" at most' },
  { source, name: 'more than one Discord message', status: 'completed', fields: { blocked: BLOCKED.replace('the new footer', `[the new footer](https://example.invalid/${'a'.repeat(1700)})`) }, why: 'a Blocked report holds at most 1700 characters' },
]))('$source: a Blocked report from $name is refused', ({ source, status, fields, why }) => {
  expect(reported({ source, state: firstRun({ source, status }), fields })).toEqual({ refused: expect.stringContaining(why) });
});

test('runOrdinalOption, confirmsAssignment, and verified/starting edge cases handle missing or malformed fields', () => {
  const ids = child('discord');
  expect(runOrdinalOption(ids.thread, ids.run(3))).toEqual(Option.some(3));
  expect(runOrdinal(ids.thread, ids.run(3))).toBe(3);
  expect(runOrdinalOption(ids.thread, ids.run(0))).toEqual(Option.none());
  expect(runOrdinalOption(ids.thread, 'run:other:ordinal:1')).toEqual(Option.none());
  expect(Number.isNaN(runOrdinal(ids.thread, 'bad'))).toBe(true);

  const completed = { worker: workerOf({ source: 'discord', run: 2, state: 'completed' }), firstRun: ids.run(1) };
  expect(confirmsAssignment({ source: 'discord', key: KEY, report: completed })).toBe(true);
  expect(confirmsAssignment({ source: 'discord', key: KEY, report: { ...completed, firstRun: ids.run(3) } })).toBe(false);
  const recoveryTask = ids.task.replace(/%3Adelegate-task%3A.+$/, '%3Athread-send%3Arec-1');
  const recovered = { worker: { ...completed.worker, attempt: 2, task: recoveryTask, node: recoveryTask }, firstRun: ids.run(1) };
  expect(confirmsAssignment({ source: 'discord', key: KEY, report: recovered, recovery: 'rec-1' })).toBe(true);
  expect(confirmsAssignment({ source: 'discord', key: KEY, report: recovered, recovery: '' })).toBe(false);
  expect(confirmsAssignment({ source: 'discord', key: KEY, report: recovered, recovery: NONE })).toBe(false);
  expect(confirmsAssignment({ source: 'discord', key: KEY, report: recovered })).toBe(false);

  // Starting receipt with omitted latestTerminalStatus must still be refused.
  const startingState = report({ source: 'discord', status: 'starting', ended: Option.none(), latest: 1, active: Option.some(1), threadStatus: 'running' });
  const { latestTerminalStatus: _, ...taskWithoutTerminalStatus } = startingState.task;
  expect(workerReport({
    key: KEY, source: 'discord', project: PROJECT,
    text: JSON.stringify({ ...startingState, task: taskWithoutTerminalStatus }),
  })).toEqual({ refused: 'the launch receipt needs its active running child before a Claim' });

  // Verified completion with root-only evidence URL or null verified field is refused.
  const ended = report({ source: 'discord', status: 'completed', ended: Option.some(1), latest: 1, active: Option.none() });
  const rootOnly = `- Done in https://github.com/owner/repo/commit/${'a'.repeat(40)}. I added it.\n- The [checks](https://example.org/) passed.`;
  expect(workerReport({ key: KEY, source: 'discord', project: PROJECT, text: JSON.stringify({ ...ended, verified: rootOnly }) })).toHaveProperty('refused');
  expect(workerReport({ key: KEY, source: 'discord', project: PROJECT, text: JSON.stringify({ ...ended, verified: NONE }) })).toHaveProperty('refused');
});
