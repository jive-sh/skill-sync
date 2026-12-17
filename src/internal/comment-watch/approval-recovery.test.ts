import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { APPROVAL_REMINDERS, approvalReminderMessage } from './approval-reminders';
import type { IHeld } from './held';
import { keyOf } from './key';
import { t3Only } from './fakes/fake-t3.test';
import { SqliteCommentStore } from './store/impl';
import { workerReport, type WorkerReport, type WorkerSource } from './worker';

const KEY = '048cc4d09d9b0952ac330e34';
const VERIFIED = `- Done in https://github.com/example/project/commit/${'a'.repeat(40)}. I changed it.\n- The [checks](https://github.com/example/project/actions/runs/1) passed.`;
const BLOCKED = [
  '- Done: I shipped the new footer in 0.31.17.',
  '- Remaining: I need your choice to format the dates.',
  '- Which format should the footer use?',
  '  - Keep ISO dates (recommended).',
  '  - Use local dates.',
].join('\n');

const terminal = (source: WorkerSource) => {
  const taskId = `node:delegated-task:command%3Amcp%3Aaeac2dbe-ac82-4630-b711-f2c9556e261b%3Adelegate-task%3A${source}-${KEY}-1`;
  const threadId = taskId.replace('node:', 'thread:');
  const run = `run:thread:${encodeURIComponent(threadId)}:ordinal:1`;
  return {
    attempt: 1,
    task: {
      taskId, childNodeId: taskId, childThreadId: threadId, childRunId: run, providerInstanceId: 'codex',
      status: 'completed', workState: 'result_available', hasPendingQuestion: false, pendingApproval: null,
      hasPendingChildRuns: false, latestTerminalRunId: run, latestTerminalStatus: 'completed',
    },
    thread: {
      threadId, parentThreadId: 'owner', relationshipToParent: 'subagent', projectId: 'p', providerInstanceId: 'codex',
      status: 'completed', latestRunId: run, activeRunId: null, pendingRequestCount: 0, archived: false, settled: true,
    },
  };
};

const decode = (source: WorkerSource, fields: object): WorkerReport => {
  const report = workerReport({ text: JSON.stringify({ ...terminal(source), ...fields }), project: 'p', source, key: KEY });
  if ('refused' in report) throw new Error(report.refused);
  return report;
};
const run = <A, E>(f: () => Effect.fn.Return<A, E>): A => Effect.runSync(Effect.gen(f));
const approved = (source: WorkerSource) => {
  const db = new Database(':memory:');
  const files = new Map<string, string>();
  const held: IHeld = {
    has: (name) => files.has(name),
    read: (name) => files.get(name)!, write: ({ name, text }) => { files.set(name, text); }, remove: (name) => { files.delete(name); },
  };
  const store = new SqliteCommentStore(db, held, t3Only);
  const target = { kind: 'project', id: 'p' } as const;
  const event = {
    key: KEY, kind: 'plan approved' as const, post: 'plan', target, ref: '{}', url: 'https://example.invalid', title: 'A plan',
    text: 'Implement it.', where: null, conversation: null, opening: null, acknowledgementLine: null,
  };
  const listing = { cursor: '1', events: [{ event, before: false, conversation: 'one' }], settles: [], watched: [], notes: [] };
  run(() => store.take({ source, listing, classify: () => 'queued', at: 1 }));
  const { id } = run(() => store.prepare({ target, events: [KEY], sentBack: [], message: 'the approval', at: 2 }));
  run(() => store.recordDispatch({ id, at: 3 }));
  const pending = () => db.query(APPROVAL_REMINDERS).all();
  expect(pending()).toEqual([]);
  run(() => store.recordTold({ id, at: 4 }));
  const send = (report: WorkerReport, at: number) => run(() => store.reportWorker({ key: KEY, report, tag: 'clanker', at }));
  return { db, store, held, pending, send };
};

test.each(['discord', 'slack'] as const)('%s: a settled child needs a verified result or a Blocked report even if the Claim was missed', (source) => {
  for (const fields of [{ verified: VERIFIED }, { blocked: BLOCKED }]) {
    const { db, store, pending, send } = approved(source);
    expect(pending()).toEqual([{ key: KEY, since: 4 }]);
    const terminalOnly = decode(source, {});
    expect(terminalOnly.worker.state).toBe('completed');
    expect(send(terminalOnly, 5)).toHaveProperty('waiting');
    expect(pending()).toEqual([{ key: KEY, since: 5 }]);
    const final = decode(source, fields);
    const post = send(final, 6);
    if (post.id === undefined) throw new Error(JSON.stringify(post));
    const id = post.id;
    expect(send(final, 7)).toEqual(post);
    expect(run(() => store.toPost(8))).toEqual([post.id]);
    expect(db.query('SELECT claimed_at FROM discord_attempts').get()).toEqual({ claimed_at: null });
    expect(pending()).toEqual([]);
    run(() => store.recordStyle({ id, style: { verdict: 'not posted', reasons: ['shorten it'] }, at: 9 }));
    expect(pending()).toHaveLength(1);
    db.close();
  }
});

test('settlement cannot stand in for a matching, finished run or release work with pending requests', () => {
  const { task, thread } = terminal('discord');
  for (const fields of [
    { task: { ...task, latestTerminalRunId: null } }, { task: { ...task, latestTerminalStatus: 'failed' } },
    { thread: { ...thread, pendingRequestCount: 1 } }, { thread: { ...thread, archived: true } },
    { task: { ...task, hasPendingChildRuns: true } }, { thread: { ...thread, activeRunId: thread.latestRunId } },
  ]) {
    const text = JSON.stringify({ ...terminal('discord'), ...fields, verified: VERIFIED });
    expect(workerReport({ text, project: 'p', source: 'discord', key: KEY })).toHaveProperty('refused');
  }
  const { db, send } = approved('discord');
  const result = decode('discord', { verified: VERIFIED });
  expect(send({ ...result, worker: { ...result.worker, node: 'other' } }, 5)).toHaveProperty('refused');
  db.close();
});

test('an inherited Claim needs a fresh report before any public hourly check-in, including after restart', () => {
  const { db, held, send, pending } = approved('discord');
  const report = decode('discord', {});
  const running = { ...report, worker: { ...report.worker, state: 'running' as const } };
  send(running, 5);
  db.run('DROP TABLE comment_progress_inherited');
  for (let i = 0; i < 2; i++) {
    const restarted = new SqliteCommentStore(db, held, t3Only);
    expect(run(() => restarted.progress.pending(7200))).toEqual([]);
    expect(pending()).toEqual([{ key: KEY, since: 5 }]);
  }
  send(running, 7201);
  const restarted = new SqliteCommentStore(db, held, t3Only);
  expect(run(() => restarted.progress.pending(7202))).toEqual([KEY]);
  send(decode('discord', { blocked: BLOCKED }), 7203);
  expect(pending()).toEqual([]);
  expect(run(() => restarted.progress.pending(14400))).toEqual([]);
  db.close();
});

test('a failed worker is reminded only after recovery delivery, reusing the recovery operation and same child', () => {
  const { db, store, send, pending } = approved('discord');
  const report = decode('discord', {});
  const worker = { ...report.worker, state: 'failed' as const };
  send({ ...report, worker }, 5);
  expect(pending()).toEqual([]);
  const id = keyOf({ of: KEY, id: worker.run });
  run(() => store.recordTold({ id, at: 6 }));
  expect(pending()).toEqual([{ key: KEY, since: 6 }]);
  const text = approvalReminderMessage({ key: KEY, source: 'discord', worker, url: 'https://example.invalid', original: 'original', delivery: 'reminder' });
  expect(text).toContain('clientRequestId reminder-owner');
  expect(text).toContain(`clientRequestId ${id}`);
  expect(text).toContain(worker.thread);
  expect(text).toContain('"attempt":2');
  const task = worker.task.replace(/%3Adelegate-task%3A.+$/, `%3Athread-send%3A${id}`);
  const second = worker.run.replace('ordinal:1', 'ordinal:2');
  const outcome = decode('discord', { verified: VERIFIED });
  const replacement = { ...outcome, firstRun: second, worker: { ...outcome.worker, attempt: 2, task, run: second } };
  expect(send({ ...replacement, worker: { ...replacement.worker, task: task + 'x' } }, 7)).toHaveProperty('refused');
  expect(send(replacement, 8)).toHaveProperty('id');
  expect(pending()).toEqual([]);
  db.close();
});

test.each(['discord', 'slack'] as const)('%s: a resumed turn that fails before its Claim gets one recovery without a fake start', (source) => {
  const { task, thread } = terminal(source);
  const runId = (n: number) => task.childRunId.replace('ordinal:1', 'ordinal:' + n);
  const result = (id: string, status: 'completed' | 'failed') => decode(source, {
    task: { ...task, status: id === task.childRunId ? status : task.status, latestTerminalRunId: id, latestTerminalStatus: status },
    thread: { ...thread, latestRunId: id, status, settled: false },
  });
  const { db, store, send } = approved(source);
  expect(send(result(runId(2), 'completed'), 5)).toHaveProperty('waiting');
  for (const wrong of [runId(1), runId(2), runId(3).replace('run:thread:', 'run:other:')]) {
    expect(send(result(wrong, 'failed'), 6)).toHaveProperty('refused');
  }
  const failure = result(runId(3), 'failed');
  expect(send(failure, 7)).toEqual({ waiting: 'recovery was queued for the owning thread' });
  expect(send(failure, 8)).toEqual({ waiting: 'recovery was already requested' });
  expect(db.query('SELECT run, state, claimed_at FROM discord_attempts').all()).toEqual([{ run: runId(3), state: 'failed', claimed_at: null }]);
  expect(db.query('SELECT delivery FROM comment_approval_recoveries').all()).toEqual([{ delivery: keyOf({ of: KEY, id: runId(3) }) }]);
  expect(run(() => store.toPost(9))).toEqual([]);
  db.close();

  const done = approved(source);
  expect(done.send(decode(source, { verified: VERIFIED }), 5)).toHaveProperty('id');
  expect(done.send(failure, 6)).toHaveProperty('refused');
  expect(done.db.query('SELECT delivery FROM comment_approval_recoveries').all()).toEqual([]);
  done.db.close();
});
