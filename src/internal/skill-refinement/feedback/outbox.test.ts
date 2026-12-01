import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { makeFeedbackOutbox } from './outbox';
import { makeManagedIntake } from './managed-intake';

test('a lost acknowledgement leaves the oldest item ahead of later work across a restart', async () => {
  const file = join(import.meta.dir, '.feedback-outbox-test-' + crypto.randomUUID() + '.sqlite');
  let db = new Database(file);
  try {
    const first = { item: '2026-12-01T06-00-00-first', text: 'first', earlierTries: 'previous attempt' };
    const second = { item: '2026-12-01T06-01-00-second', text: 'second' };
    const before = makeFeedbackOutbox(db);
    before.enqueue(second);
    before.enqueue(first);
    await expect(before.deliverNext(async () => { throw new Error('lost acknowledgement'); })).rejects.toThrow('lost acknowledgement');
    db.close();
    db = new Database(file);
    const after = makeFeedbackOutbox(db);
    const received: unknown[] = [];
    const accept = async (item: unknown) => { received.push(item); return { task: 'remote-task' }; };
    expect(await after.deliverNext(accept)).toBe(true);
    expect(await after.deliverNext(accept)).toBe(true);
    after.enqueue(first);
    expect(await after.deliverNext(accept)).toBe(false);
    expect(received).toEqual([first, second]);
  } finally {
    db.close();
    unlinkSync(file);
  }
});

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

test('enqueue refuses changed content under the same feedback id', () => {
  const db = new Database(':memory:');
  try {
    const outbox = makeFeedbackOutbox(db);
    outbox.enqueue({ item: 'feedback', text: 'original', earlierTries: 'first try' });
    expect(() => outbox.enqueue({ item: 'feedback', text: 'original', earlierTries: 'different try' })).toThrow('different content');
  } finally {
    db.close();
  }
});

test('a failed legacy import rolls back its entire copy and leaves the legacy picker enabled', async () => {
  const db = new Database(':memory:');
  try {
    const outbox = makeFeedbackOutbox(db);
    outbox.enqueue({ item: 'later', text: 'original' });
    expect(() => outbox.commitLegacy([{ item: 'earlier', text: 'earlier' }, { item: 'later', text: 'changed' }])).toThrow('different content');
    expect(outbox.cutOver()).toBe(false);
    let first: string | undefined;
    await outbox.deliverNext(async (item) => { first = item.item; return { task: 'remote' }; });
    expect(first).toBe('later');
    outbox.commitLegacy([{ item: 'earlier', text: 'earlier' }]);
    expect(makeFeedbackOutbox(db).cutOver()).toBe(true);
  } finally {
    db.close();
  }
});

test('only the installation of feedback acknowledged to this machine proves real managed work', async () => {
  const db = new Database(':memory:');
  try {
    const outbox = makeFeedbackOutbox(db);
    outbox.enqueue({ item: 'real', text: 'feedback' });
    outbox.recordInstallation('remote-task');
    expect(outbox.installedRealFeedback()).toBe(false);
    await outbox.deliverNext(async () => ({ task: 'remote-task' }));
    outbox.recordInstallation('other-task');
    expect(outbox.installedRealFeedback()).toBe(false);
    outbox.recordInstallation('remote-task');
    expect(makeFeedbackOutbox(db).installedRealFeedback()).toBe(true);
  } finally {
    db.close();
  }
});
