/** Which run a worker report is for, from T3 state as the owning thread copies it after a follow-up sent into the child. */
import { expect, test } from 'bun:test';
import { workerReport, type WorkerSource } from './worker';

const KEY = '048cc4d09d9b0952ac330e34';
const PROJECT = 'a-project';
const SOURCES: ReadonlyArray<WorkerSource> = ['discord', 'slack'];

/** The IDs T3 gives the child an approval's owner starts with delegate_task, as a live report has them, and its runs by ordinal. */
const child = (source: WorkerSource) => {
  const task = `node:delegated-task:command%3Amcp%3Aaeac2dbe-ac82-4630-b711-f2c9556e261b%3Adelegate-task%3A${source}-${KEY}-1`;
  const thread = task.replace('node:', 'thread:');
  return { task, thread, run: (ordinal: number) => `run:thread:${encodeURIComponent(thread)}:ordinal:${ordinal}` };
};

/** The task's status and last ended run, and the latest and active runs of the thread read beside it, by ordinal. */
const report = (input: {
  readonly source: WorkerSource; readonly status: string; readonly ended: number; readonly latest: number; readonly active: number | null;
  readonly endedStatus?: string; readonly thread?: string;
}) => {
  const ids = child(input.source);
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'].includes(input.status);
  return JSON.stringify({
    attempt: 1,
    task: {
      taskId: ids.task, childNodeId: ids.task, childThreadId: ids.thread, childRunId: ids.run(1), providerInstanceId: 'claudeAgent',
      status: input.status, workState: terminal ? 'result_available' : 'working', hasPendingQuestion: false, pendingApproval: null,
      hasPendingChildRuns: false, latestTerminalRunId: ids.run(input.ended),
      latestTerminalStatus: input.endedStatus !== undefined ? input.endedStatus : input.status,
    },
    thread: {
      threadId: input.thread !== undefined ? input.thread : ids.thread, parentThreadId: 'owner', relationshipToParent: 'subagent',
      projectId: PROJECT, providerInstanceId: 'claudeAgent', status: input.status, latestRunId: ids.run(input.latest),
      activeRunId: input.active === null ? null : ids.run(input.active), pendingRequestCount: 0, archived: false, settled: false,
    },
  });
};

test.each(SOURCES.flatMap((source) => [
  { source, status: 'completed' as const },
  { source, status: 'failed' as const },
]))('$source: a follow-up run that $status in the child is the run the report is for', ({ source, status }) => {
  const ids = child(source);
  expect(workerReport({ text: report({ source, status, ended: 2, latest: 2, active: null }), project: PROJECT, source, key: KEY })).toEqual({
    worker: { attempt: 1, owner: 'owner', task: ids.task, node: ids.task, provider: 'claudeAgent', thread: ids.thread, run: ids.run(2), state: status },
    firstRun: ids.run(1),
  });
});

test.each(SOURCES.flatMap((source) => [
  { source, name: 'a run a follow-up started that is still going', status: 'running', ended: 1, latest: 2, active: 2, endedStatus: 'completed' },
  { source, name: 'an ended run still marked active', status: 'completed', ended: 2, latest: 2, active: 2 },
  { source, name: 'an ended run with a later one waiting to start', status: 'completed', ended: 1, latest: 2, active: null },
  { source, name: "another child's thread", status: 'completed', ended: 2, latest: 2, active: null, thread: 'thread:another-child' },
]))('$source: $name is refused', ({ source, ...state }) => {
  expect(workerReport({ text: report({ source, ...state }), project: PROJECT, source, key: KEY }))
    .toEqual({ refused: 'the task and current T3 worker run do not match' });
});

test('slack: a later run whose status differs from the task’s is refused', () => {
  const text = report({ source: 'slack', status: 'completed', ended: 2, latest: 2, active: null, endedStatus: 'failed' });
  expect(workerReport({ text, project: PROJECT, source: 'slack', key: KEY })).toEqual({ refused: 'the task does not confirm this worker run' });
});
