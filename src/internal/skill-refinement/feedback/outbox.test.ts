import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option, Result, type Scope } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFeedbackOutbox, openOutboxDatabase, OutboxError } from './outbox';
import { makeManagedIntake } from './managed-intake';

/** Runs `use` on a file of its own, closing every database it opened before the file goes. */
const onFile = async (use: (file: string) => Generator<Effect.Effect<unknown, unknown, Scope.Scope>, void, never>) => {
  const folder = mkdtempSync(join(tmpdir(), 'feedback-outbox-'));
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(() => use(join(folder, 'outbox.db')))));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};
const outboxOf = (file: string) => Effect.map(openOutboxDatabase(file), makeFeedbackOutbox);
/** What a refusal says, or the success it should not have been. */
const refusal = <A, E>(work: Effect.Effect<A, E>) => Effect.map(Effect.result(work), (r) => (Result.isFailure(r) ? String(r.failure) : r.success));

test('a lost acknowledgement leaves the oldest item ahead of later work across a restart', () => onFile(function* (file) {
  const first = { item: '2026-12-01T06-00-00-first', text: 'first', earlierTries: 'previous attempt' };
  const second = { item: '2026-12-01T06-01-00-second', text: 'second' };
  yield* Effect.scoped(Effect.gen(function* () {
    const before = yield* outboxOf(file);
    yield* before.enqueue(second);
    yield* before.enqueue(first);
    const lost = new Error('lost acknowledgement');
    // The managed worker says why from the failure itself, so it comes as `send` gave it.
    expect(yield* Effect.flip(before.deliverNext(async () => { throw lost; }))).toBe(lost);
  }));
  const after = yield* outboxOf(file);
  const received: unknown[] = [];
  const accept = async (item: unknown) => { received.push(item); return { task: 'remote-task' }; };
  expect(yield* after.deliverNext(accept)).toBe(true);
  expect(yield* after.deliverNext(accept)).toBe(true);
  yield* after.enqueue(first);
  expect(yield* after.deliverNext(accept)).toBe(false);
  expect(received).toEqual([first, second]);
}));

test('managed intake sends the item through the proxy and requires a task receipt', async () => {
  const item = {
    item: 'feedback',
    text: 'words',
    earlierTries: 'previous attempt',
  };
  let requests = 0;
  const send = makeManagedIntake(async (path, query, init) => {
    expect(path).toBe('/worker/feedback');
    expect(query).toEqual({});
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual(item);
    requests += 1;
    return Response.json(requests === 1 ? { added: true } : { task: 'task-1', added: false });
  });
  await expect(send(item)).rejects.toThrow('did not name a task');
  expect(await send(item)).toEqual({ task: 'task-1' });
});

test('enqueue refuses changed content under the same feedback id', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: 'feedback', text: 'original', earlierTries: 'first try' });
  expect(yield* refusal(outbox.enqueue({ item: 'feedback', text: 'original', earlierTries: 'different try' }))).toContain('different content');
}));

test('a failed legacy import rolls back its entire copy and leaves the legacy picker enabled', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: 'later', text: 'original' });
  expect(yield* refusal(outbox.commitLegacy([{ item: 'earlier', text: 'earlier' }, { item: 'later', text: 'changed' }]))).toContain('different content');
  expect(yield* outbox.cutOver()).toBe(false);
  let first: Option.Option<string> = Option.none();
  yield* outbox.deliverNext(async (item) => { first = Option.some(item.item); return { task: 'remote' }; });
  expect(first).toEqual(Option.some('later'));
  yield* outbox.commitLegacy([{ item: 'earlier', text: 'earlier' }]);
  expect(yield* (yield* outboxOf(file)).cutOver()).toBe(true);
}));

test('only the installation of feedback acknowledged to this machine proves real managed work', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: 'real', text: 'feedback' });
  yield* outbox.recordInstallation('remote-task');
  expect(yield* outbox.installedRealFeedback()).toBe(false);
  yield* outbox.deliverNext(async () => ({ task: 'remote-task' }));
  yield* outbox.recordInstallation('other-task');
  expect(yield* outbox.installedRealFeedback()).toBe(false);
  yield* outbox.recordInstallation('remote-task');
  yield* outbox.recordInstallation('remote-task');
  expect(yield* (yield* outboxOf(file)).installedRealFeedback()).toBe(true);
}));

test('an outbox made before its migrations were recorded keeps what it holds', () => onFile(function* (file) {
  const released = new Database(file, { create: true });
  released.run('CREATE TABLE feedback_outbox (item TEXT PRIMARY KEY, text TEXT NOT NULL, earlier_tries TEXT, remote_task TEXT)');
  released.run("INSERT INTO feedback_outbox VALUES ('waiting', 'words', NULL, NULL)");
  released.close();
  const sent: unknown[] = [];
  yield* (yield* outboxOf(file)).deliverNext(async (item) => { sent.push(item); return { task: 'remote' }; });
  expect(sent).toEqual([{ item: 'waiting', text: 'words' }]);
}));

test('an item retracted before delivery is never sent, keeps its words and who retracted it, and leaves the other items as they were', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: '2026-12-26T20-00-00-mistake', text: 'sent by mistake' });
  yield* outbox.enqueue({ item: '2026-12-26T20-01-00-kept', text: 'kept' });
  expect(yield* outbox.retract({ item: '2026-12-26T20-00-00-mistake', at: 1000, by: 'machine-a' })).toEqual({ kind: 'withdrawn', at: 1000 });
  expect(yield* outbox.retract({ item: '2026-12-26T20-00-00-mistake', at: 2000, by: 'machine-a' })).toEqual({ kind: 'alreadyRetracted', at: 1000, by: 'machine-a' });
  const sent: unknown[] = [];
  const accept = async (item: unknown) => { sent.push(item); return { task: 'remote' }; };
  expect(yield* outbox.deliverNext(accept)).toBe(true);
  expect(yield* outbox.deliverNext(accept)).toBe(false);
  expect(sent).toEqual([{ item: '2026-12-26T20-01-00-kept', text: 'kept' }]);
  // The record stays: the same words again are the same item, still retracted.
  yield* outbox.enqueue({ item: '2026-12-26T20-00-00-mistake', text: 'sent by mistake' });
  expect(yield* (yield* outboxOf(file)).deliverNext(accept)).toBe(false);
}));

test('a delivered item names its task, an unknown one is absent, and a retraction the organization made is recorded once', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: 'delivered', text: 'words' });
  yield* outbox.deliverNext(async () => ({ task: 'task-1' }));
  expect(yield* outbox.retract({ item: 'delivered', at: 1000, by: 'machine-a' })).toEqual({ kind: 'delivered', task: 'task-1' });
  expect(yield* outbox.retract({ item: 'never-added', at: 1000, by: 'machine-a' })).toEqual({ kind: 'absent' });
  yield* outbox.recordRemoteRetraction({ item: 'delivered', at: 3000, by: 'machine-a' });
  yield* outbox.recordRemoteRetraction({ item: 'delivered', at: 4000, by: 'machine-b' });
  expect(yield* outbox.retract({ item: 'delivered', at: 5000, by: 'machine-a' })).toEqual({ kind: 'alreadyRetracted', at: 3000, by: 'machine-a' });
}));

test('a retraction waits for a delivery already sending, then finds the item delivered instead of withdrawing what was sent', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: 'racing', text: 'words' });
  let release = () => {};
  const sending = new Promise<void>((resolve) => { release = resolve; });
  let started = () => {};
  const sendStarted = new Promise<void>((resolve) => { started = resolve; });
  const delivery = Effect.runPromise(outbox.deliverNext(async () => { started(); await sending; return { task: 'task-racing' }; }));
  yield* Effect.promise(() => sendStarted);
  const retraction = Effect.runPromise(outbox.retract({ item: 'racing', at: 1000, by: 'machine-a' }));
  release();
  expect(yield* Effect.promise(() => delivery)).toBe(true);
  expect(yield* Effect.promise(() => retraction)).toEqual({ kind: 'delivered', task: 'task-racing' });
}));

test('an outbox made before retraction was recorded gains it and keeps every item', () => onFile(function* (file) {
  const released = new Database(file, { create: true });
  released.run('CREATE TABLE feedback_outbox (item TEXT PRIMARY KEY, text TEXT NOT NULL, earlier_tries TEXT, remote_task TEXT)');
  released.run("INSERT INTO feedback_outbox VALUES ('waiting', 'words', NULL, NULL)");
  released.close();
  const outbox = yield* outboxOf(file);
  expect(yield* outbox.retract({ item: 'waiting', at: 1000, by: 'machine-a' })).toEqual({ kind: 'withdrawn', at: 1000 });
}));

test('an outbox that cannot be opened says why', () => onFile(function* (file) {
  yield* Effect.promise(() => Bun.write(file, 'this is no database, and it is longer than a header'.repeat(20)));
  const refused = yield* Effect.flip(openOutboxDatabase(file));
  expect(refused).toBeInstanceOf(OutboxError);
  expect(refused.message).toBe('the feedback outbox could not be opened: file is not a database');
}));

test('managed intake rejects non-OK HTTP responses, non-object JSON, and empty task receipts', async () => {
  const item = { item: 'feedback', text: 'words' };
  const answers = [
    new Response('error', { status: 503 }),
    new Response('null', { headers: { 'content-type': 'application/json' } }),
    Response.json('not-an-object'),
    Response.json({ task: '' }),
  ];
  const send = makeManagedIntake(async () => Option.getOrElse(Option.fromUndefinedOr(answers.shift()), () => new Response(Option.getOrNull(Option.none()), { status: 500 })));
  await expect(send(item)).rejects.toThrow('HTTP 503');
  await expect(send(item)).rejects.toThrow('did not name a task');
  await expect(send(item)).rejects.toThrow('did not name a task');
  await expect(send(item)).rejects.toThrow('did not name a task');
});

test('enqueue treats matching absent or present earlierTries as idempotent and rejects mismatching earlierTries', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: 'plain', text: 'same' });
  yield* outbox.enqueue({ item: 'plain', text: 'same' });
  expect(yield* refusal(outbox.enqueue({ item: 'plain', text: 'same', earlierTries: 'extra' }))).toContain('different content');
  yield* outbox.enqueue({ item: 'with-tries', text: 'same', earlierTries: 'note' });
  yield* outbox.enqueue({ item: 'with-tries', text: 'same', earlierTries: 'note' });
  expect(yield* refusal(outbox.enqueue({ item: 'with-tries', text: 'same' }))).toContain('different content');
}));

test('retract falls back to an unrecorded machine when retracted_by is null in SQLite', () => onFile(function* (file) {
  const outbox = yield* outboxOf(file);
  yield* outbox.enqueue({ item: 'legacy-retracted', text: 'words' });
  const db = new Database(file);
  db.run("UPDATE feedback_outbox SET retracted_at = 1234, retracted_by = NULL WHERE item = 'legacy-retracted'");
  db.close();
  expect(yield* outbox.retract({ item: 'legacy-retracted', at: 2000, by: 'machine-a' })).toEqual({
    kind: 'alreadyRetracted',
    at: 1234,
    by: 'an unrecorded machine',
  });
}));
