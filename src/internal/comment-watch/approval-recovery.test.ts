import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { APPROVAL_REMINDERS, approvalReminderMessage } from './approval-reminders';
import type { IHeld } from './held';
import { keyOf } from './key';
import { withModel } from './fakes/model-line.test';
import { beforeMigrations, emptyDatabase, openedAsWatch, openStore } from './fakes/opened-store.test';
import { PROGRESS_EVERY_SECONDS, PROGRESS_REPORT_WITHIN_SECONDS } from './progress';
import { WatchStoreError } from './store/interface';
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
  const report = workerReport({ text: withModel(JSON.stringify({ ...terminal(source), ...fields })), project: 'p', source, key: KEY });
  if ('refused' in report) throw new Error(report.refused);
  return report;
};
const run = <A, E>(f: () => Effect.fn.Return<A, E>): A => Effect.runSync(Effect.gen(f));
const approved = (source: WorkerSource) => {
  const db = emptyDatabase();
  const files = new Map<string, string>();
  const held: IHeld = {
    has: (name) => files.has(name),
    read: (name) => files.get(name)!, write: ({ name, text }) => { files.set(name, text); }, remove: (name) => { files.delete(name); },
  };
  const store = openStore(db, held);
  const target = { kind: 'project', id: 'p' } as const;
  const event = {
    key: KEY, kind: 'plan approved' as const, post: 'plan', target, ref: '{}', url: 'https://example.invalid', title: 'A plan',
    text: 'Implement it.', where: null, conversation: null, opening: null, acknowledgementLine: null,
  };
  const listing = { cursor: '1', events: [{ event, before: false, conversation: 'one' }], settles: [], threads: [], watched: [], notes: [] };
  run(() => store.take({ source, listing, *classify() { return 'queued'; }, at: 1 }));
  const { id } = run(() => store.prepare({ target, events: [KEY], sentBack: [], message: 'the approval', at: 2 }));
  run(() => store.recordDispatch({ id, at: 3 }));
  const reminders = openedAsWatch(db);
  const pending = () => Effect.runSync(reminders.execute(APPROVAL_REMINDERS));
  expect(pending()).toEqual([]);
  run(() => store.recordTold({ id, at: 4 }));
  const send = (report: WorkerReport, at: number) => run(() => store.reportWorker({ key: KEY, report, tag: 'clanker', at }));
  return { db, store, held, pending, send };
};

test('a Blocked turn keeps both updates timed and cancels the pending check-in and the next request', () => {
  const { store } = approved('discord');
  const keep = (report: WorkerReport, at: number) => run(function* () {
    const result = yield* store.reportWorker({ key: KEY, report, tag: 'clanker', at });
    if (!('id' in result)) return yield* Effect.fail(new WatchStoreError({ reason: JSON.stringify(result) }));
    return result.id;
  });
  const ended = decode('discord', { blocked: BLOCKED });
  const claim: WorkerReport = { worker: { ...ended.worker, state: 'running' }, firstRun: ended.firstRun };
  const start = keep(claim, 5);
  run(() => store.recordPosted({ id: start, post: 'start', url: 'https://example.invalid/start', at: 5 }));

  const hour = 5 + PROGRESS_EVERY_SECONDS;
  expect(Option.isSome(run(() => store.askForProgress({ key: KEY, now: hour })))).toBeTrue();
  const checkIn = keep({ ...claim, progress: '- Done: I added the footer.\n- Remaining: I need to format the dates.' }, hour + 1);
  expect(run(() => store.post({ id: checkIn, now: hour + 1 }))).toMatchObject({ timed: true, refused: null });
  const next = hour + 1 + PROGRESS_EVERY_SECONDS;
  expect(Option.isSome(run(() => store.askForProgress({ key: KEY, now: next })))).toBeTrue();
  const blocked = keep(ended, next + 1);
  expect(run(() => store.post({ id: blocked, now: next + 1 }))).toMatchObject({ timed: true, refused: null });
  expect(run(() => store.toPost(next + 1))).toEqual([blocked]);
  expect(run(() => store.progress.pending(next + PROGRESS_REPORT_WITHIN_SECONDS))).toEqual([]);
});

test('Discord keeps one start from launch through a Blocked turn, a provider switch and verified completion', () => {
  const { db, send } = approved('discord');
  const { task, thread } = terminal('discord');
  const receipt = {
    ...task, providerInstanceId: 'claudeAgent', status: 'starting', workState: 'working',
    latestTerminalRunId: null, latestTerminalStatus: null, waitTimedOut: false, summary: null,
    next: 'Completion wakes this thread. Do not wait on it or poll it.',
  };
  const running = { ...thread, providerInstanceId: 'claudeAgent', status: 'running', activeRunId: task.childRunId, settled: false };
  const claim = decode('discord', { task: receipt, thread: running, threadTitle: 'Date format' });
  expect(claim.threadTitle).toBe('Date format');
  const start = send(claim, 5);
  expect(start).toHaveProperty('id');
  expect(send(claim, 6)).toEqual(start);
  const original = { ...task, providerInstanceId: 'claudeAgent' };
  expect(send(decode('discord', { task: original, thread: { ...thread, providerInstanceId: 'claudeAgent' }, blocked: BLOCKED }), 7)).toHaveProperty('id');
  expect(send(claim, 8)).toHaveProperty('refused');

  const runId = (ordinal: number) => task.childRunId.replace('ordinal:1', 'ordinal:' + ordinal);
  const resumed = {
    task: { ...original, hasPendingChildRuns: true, latestTerminalRunId: runId(3) },
    thread: { ...running, providerInstanceId: 'codex', activeRunId: runId(4), latestRunId: runId(4) },
  };
  expect(send(decode('discord', { ...resumed, thread: { ...resumed.thread, parentThreadId: 'someone-else' } }), 9)).toHaveProperty('refused');
  expect(send(decode('discord', resumed), 10)).toEqual(start);
  const finish = (ordinal: number) => decode('discord', {
    task: { ...original, latestTerminalRunId: runId(ordinal) }, thread: { ...thread, latestRunId: runId(ordinal) }, verified: VERIFIED,
  });
  expect(send(finish(3), 11)).toHaveProperty('refused');
  expect(db.query('SELECT task, provider, run, state, claimed_at, verified_post FROM discord_attempts').all()).toEqual([
    { task: task.taskId, provider: 'claudeAgent', run: runId(4), state: 'running', claimed_at: 10, verified_post: null },
  ]);
  const done = send(finish(4), 12);
  expect(done).toHaveProperty('id');
  expect(send(finish(4), 13)).toEqual(done);
  expect(send(decode('discord', resumed), 14)).toHaveProperty('refused');
  expect(db.query("SELECT id FROM comment_posts WHERE purpose = 'acknowledgement'").all()).toEqual([start]);
  expect(db.query("SELECT id FROM comment_posts WHERE purpose = 'reply'").all()).toEqual([done]);
});

test('a starting Discord receipt requires the exact first run, assignment and a live child without pending requests', () => {
  const { task, thread } = terminal('discord');
  const receipt = { ...task, status: 'starting', workState: 'working', latestTerminalRunId: null, latestTerminalStatus: null };
  const live = { ...thread, status: 'running', activeRunId: task.childRunId, settled: false };
  const claim = { attempt: 1, task: receipt, thread: live };
  const second = task.childRunId.replace('ordinal:1', 'ordinal:2');
  for (const change of [
    { thread: undefined }, { attempt: 2 }, { verified: VERIFIED }, { blocked: BLOCKED },
    { task: { ...receipt, childRunId: second }, thread: { ...live, latestRunId: second, activeRunId: second } },
    ...[{ childNodeId: 'other' }, { hasPendingChildRuns: true }, { hasPendingQuestion: true }, { pendingApproval: { requestId: 'r' } },
      { latestTerminalRunId: task.childRunId }, { latestTerminalStatus: 'completed' }, { workState: 'result_available' }]
      .map((fields) => ({ task: { ...receipt, ...fields } })),
    ...[{ status: 'starting' }, { status: 'queued' }, { status: 'completed' }, { activeRunId: null }, { latestRunId: second },
      { parentThreadId: null }, { relationshipToParent: 'fork' }, { projectId: 'elsewhere' }, { threadId: 'other' },
      { archived: true }, { settled: true }, { pendingRequestCount: 1 }, { providerInstanceId: 'other' }]
      .map((fields) => ({ thread: { ...live, ...fields } })),
  ]) {
    expect(workerReport({ text: JSON.stringify({ ...claim, ...change }), project: 'p', source: 'discord', key: KEY })).toHaveProperty('refused');
  }
  for (const other of [`discord-${KEY}-10`, `slack-${KEY}-1`, 'discord-other-1']) {
    const text = JSON.stringify(claim).replaceAll(`discord-${KEY}-1`, other);
    expect(workerReport({ text, project: 'p', source: 'discord', key: KEY })).toHaveProperty('refused');
  }
});

test('switching providers requires a newer run corroborated by the original Discord task', () => {
  const { task, thread } = terminal('discord');
  const second = task.childRunId.replace('ordinal:1', 'ordinal:2');
  const active = { ...thread, providerInstanceId: 'other', latestRunId: second, activeRunId: second, status: 'running', settled: false };
  const pending = { ...task, hasPendingChildRuns: true };
  const completed = { ...thread, providerInstanceId: 'other', latestRunId: second };
  for (const fields of [
    { task, thread: active }, { task: pending, thread: active, verified: VERIFIED },
    { task: { ...pending, latestTerminalRunId: second }, thread: active },
    { task: { ...pending, latestTerminalStatus: 'failed' }, thread: active },
    { task: { ...pending, latestTerminalRunId: null }, thread: active },
    { task: { ...pending, childNodeId: 'other' }, thread: active },
    { task: pending, thread: { ...active, activeRunId: 'other', latestRunId: 'other' } },
    { task, thread: { ...thread, providerInstanceId: 'other' }, verified: VERIFIED },
    { task, thread: completed, verified: VERIFIED },
    { task: { ...pending, latestTerminalRunId: second }, thread: completed, verified: VERIFIED },
    { task: { ...task, latestTerminalRunId: second, latestTerminalStatus: 'failed' }, thread: completed, verified: VERIFIED },
  ]) {
    const text = JSON.stringify({ attempt: 1, ...fields });
    expect(workerReport({ text, project: 'p', source: 'discord', key: KEY })).toHaveProperty('refused');
  }
  const text = JSON.stringify({ attempt: 1, task: pending, thread: active });
  expect(workerReport({ text, project: 'p', source: 'discord', key: KEY + '0' })).toHaveProperty('refused');
});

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
    if (!('id' in post)) throw new Error(JSON.stringify(post));
    const id = post.id;
    expect(send(final, 7)).toEqual(post);
    expect(run(() => store.toPost(8))).toEqual([post.id]);
    expect(db.query('SELECT claimed_at FROM discord_attempts').get()).toEqual({ claimed_at: null });
    expect(pending()).toEqual([]);
    run(() => store.recordStyle({ id, style: { verdict: 'not posted', reasons: ['shorten it'] }, at: 9 }));
    expect(pending()).toHaveLength(1);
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
  const { send } = approved('discord');
  const result = decode('discord', { verified: VERIFIED });
  expect(send({ ...result, worker: { ...result.worker, node: 'other' } }, 5)).toHaveProperty('refused');
});

test('an inherited Claim needs a fresh report before any public hourly check-in, including after restart', () => {
  const { db, held, send, pending } = approved('discord');
  const report = decode('discord', {});
  const running = { ...report, worker: { ...report.worker, state: 'running' as const } };
  send(running, 5);
  db.run('DROP TABLE comment_progress_inherited');
  beforeMigrations(db);
  for (let i = 0; i < 2; i++) {
    const restarted = openStore(db, held);
    expect(run(() => restarted.progress.pending(7200))).toEqual([]);
    expect(pending()).toEqual([{ key: KEY, since: 5 }]);
  }
  send(running, 7201);
  const restarted = openStore(db, held);
  expect(run(() => restarted.progress.pending(7202))).toEqual([KEY]);
  send(decode('discord', { blocked: BLOCKED }), 7203);
  expect(pending()).toEqual([]);
  expect(run(() => restarted.progress.pending(14400))).toEqual([]);
});

test('a Discord reminder steers the owner with the same assignment before and after the Claim', () => {
  for (const worker of [null, decode('discord', {}).worker]) {
    const message = approvalReminderMessage({ key: KEY, source: 'discord', worker, url: 'https://example.invalid', original: 'original', delivery: 'reminder' });
    expect(message).toContain('t3_thread_send mode auto with clientRequestId reminder-owner');
    expect(message).toContain(`discord-${KEY}-1`);
    expect(message).toContain('unchanged delegate_task result');
    expect(message).toContain('Do not poll task_status');
  }
});

const CONTINUES = 'If work remains, continue the approved work under the same assignment.';
const FORBIDS = 'Never restart, resume, continue or repeat the work, in that child or anywhere else.';
test.each([
  { state: 'cancelled', says: FORBIDS, never: CONTINUES },
  { state: 'interrupted', says: FORBIDS, never: CONTINUES },
  { state: 'running', says: CONTINUES, never: FORBIDS },
  { state: 'completed', says: CONTINUES, never: FORBIDS },
] as const)('a report request for $state work: only work that was cut off may not go on', ({ state, says, never }) => {
  const worker = { ...decode('discord', {}).worker, state };
  const text = approvalReminderMessage({ key: KEY, source: 'discord', worker, url: 'https://example.invalid', original: 'original', delivery: 'reminder' });
  expect(text).toContain(says);
  expect(text).not.toContain(never);
});

test('a failed worker is reminded only after recovery delivery, reusing the recovery operation and same child', () => {
  const { store, send, pending } = approved('discord');
  const report = decode('discord', {});
  const worker = { ...report.worker, state: 'failed' as const };
  send({ ...report, worker }, 5);
  expect(pending()).toEqual([]);
  const id = keyOf({ of: KEY, id: worker.run });
  run(() => store.recordTold({ id, at: 6 }));
  expect(pending()).toEqual([{ key: KEY, since: 6 }]);
  const text = approvalReminderMessage({ key: KEY, source: 'discord', worker, url: 'https://example.invalid', original: 'original', delivery: 'reminder' });
  expect(text).toContain('mode auto with clientRequestId reminder-owner');
  expect(text).toContain('same child thread in queue mode');
  expect(text).not.toContain('unchanged delegate_task result');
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

  const done = approved(source);
  expect(done.send(decode(source, { verified: VERIFIED }), 5)).toHaveProperty('id');
  expect(done.send(failure, 6)).toHaveProperty('refused');
  expect(done.db.query('SELECT delivery FROM comment_approval_recoveries').all()).toEqual([]);
  done.db.close();
});
