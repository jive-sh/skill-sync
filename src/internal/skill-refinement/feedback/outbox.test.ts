import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Result, type Scope } from 'effect';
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

test('managed intake submits the item only to the configured HTTPS origin and requires a task receipt', async () => {
  const item = { item: 'feedback', text: 'words', earlierTries: 'previous attempt' };
  let requests = 0;
  const send = makeManagedIntake({
    site: new URL('https://organization.example/'),
    token: async () => 'test-token',
    request: (async (url: URL, init: RequestInit) => {
      expect(url.href).toBe('https://organization.example/worker/feedback');
      expect(init.redirect).toBe('error');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-token');
      expect(JSON.parse(String(init.body))).toEqual(item);
      requests += 1;
      return Response.json(requests === 1 ? { added: true } : { task: 'task-1', added: false });
    }) as typeof fetch,
  });
  await expect(send(item)).rejects.toThrow('did not name a task');
  expect(await send(item)).toEqual({ task: 'task-1' });
  expect(() => makeManagedIntake({ site: new URL('http://organization.example'), token: async () => 'test-token' })).toThrow('configured HTTPS');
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
  let first: string | undefined;
  yield* outbox.deliverNext(async (item) => { first = item.item; return { task: 'remote' }; });
  expect(first).toBe('later');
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

test('an outbox that cannot be opened says why', () => onFile(function* (file) {
  yield* Effect.promise(() => Bun.write(file, 'this is no database, and it is longer than a header'.repeat(20)));
  const refused = yield* Effect.flip(openOutboxDatabase(file));
  expect(refused).toBeInstanceOf(OutboxError);
  expect(refused.message).toBe('the feedback outbox could not be opened: file is not a database');
}));
