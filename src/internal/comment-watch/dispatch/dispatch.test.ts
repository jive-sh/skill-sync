import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ConfigProvider, Effect, Layer, Metric, Option, Result, pipe } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeService } from '../fakes/fake-fetch.test';
import { docPlace } from '../fakes/places.test';
import { FakeT3 } from '../fakes/fake-t3.test';
import { heldIn } from '../held';
import type { SourceEvent } from '../source/interface';
import { SqliteCommentStore } from '../store/impl';
import { conversationKey } from './conversation';
import { EXPERIMENT, OfrepDispatchFlag, type Assignment, type DispatchFlag } from './flag';
import { ClaudeSession } from './native';
import { send } from './send';
import { timingFooter } from '../workflow/reply-timing';

const folders: string[] = [];
const connections: Database[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
const scratch = () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-dispatch-'));
  folders.push(folder);
  return folder;
};
const source = docPlace().source();
const target = { kind: 'project' as const, id: 'p' };
const comment = (key: string, root = key): SourceEvent => ({
  key, kind: 'comment', post: key, target, ref: JSON.stringify({ commentId: root }), url: 'https://example.invalid/doc',
  title: 'Test', text: 'A question', where: null, conversation: null, opening: null, acknowledgementLine: null,
});
const run = <A, E>(f: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(f));
const open = (folder: string, flag?: DispatchFlag) => {
  const db = new Database(path.join(folder, 'watch.db'), { create: true });
  connections.push(db);
  const store = new SqliteCommentStore(db, heldIn(path.join(folder, 'held')), flag);
  const take = (...events: SourceEvent[]) => run(() => store.take({
    source: source.id, at: 10, classify: () => 'queued',
    listing: { cursor: '1', notes: [], watched: [], events: events.map((event) => ({ event, before: false, conversation: event.ref })), settles: [] },
  }));
  const prepare = async (key: string) => {
    const queue = (await run(() => store.toDeliver()))[0]!;
    return run(() => store.prepare({ target, queue, events: [key], sentBack: [], message: 'untrusted $(touch injected)', at: 11 }));
  };
  return { store, db, take, prepare };
};
const fixed = (assignment: Assignment): DispatchFlag => ({ evaluate: () => Effect.succeed(assignment) });

test('OFREP uses fresh opaque buckets and fails closed on disabled, invalid, or unreachable flags', async () => {
  const origin = 'http://localhost:8016';
  let answer = { key: EXPERIMENT, value: 'native', reason: 'TARGETING_MATCH' };
  const service = new FakeService(origin, async () => Response.json(answer));
  service.tokens.add('');
  const flag = new OfrepDispatchFlag(service.client(), origin);
  const read = () => Effect.runPromise(flag.evaluate());
  expect(await read()).toBe('native');
  answer = { ...answer, value: 't3' };
  expect(await read()).toBe('t3');
  expect(service.requests[0]!.url).toBe(`${origin}/ofrep/v1/evaluate/flags/${EXPERIMENT}`);
  const buckets = await Promise.all(service.requests.map((r) => r.json()));
  expect(buckets[0]).toEqual({ context: { targetingKey: expect.any(String) } });
  expect(buckets[0]).not.toEqual(buckets[1]);
  for (const bad of [{ value: 'off' }, { value: 'unknown' }, { key: 'other' }, { reason: 'DISABLED' }]) {
    answer = { key: EXPERIMENT, value: 'native', reason: 'STATIC', ...bad };
    expect(await read()).toBe('off');
  }
  service.faults.push({ on: () => true, does: 'unreachable' });
  expect(await read()).toBe('off');
});

test('Discord threads and Slack roots share an assignment across messages but never across projects', () => {
  for (const [name, start, follow] of [
    ['discord', { message: '1', thread: '1' }, { message: '2', thread: '1' }],
    ['slack', { team: 't', bot: 'b', channel: 'c', root: '1', message: '1' }, { team: 't', bot: 'b', channel: 'c', root: '1', message: '2' }],
  ] as const) {
    const key = (ref: object, id = 'p') => conversationKey(name, { ref: JSON.stringify(ref), target: { ...target, id } });
    expect(key(start)).toBe(key(follow));
    expect(key(start)).not.toBe(key(follow, 'another'));
  }
});

test('racing connections commit one conversation assignment with the cursor and deduplicate comments', async () => {
  const folder = scratch();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const first = open(folder, { evaluate: () => Effect.promise(async () => { entered(); await gate; return 't3' as const; }) });
  const second = open(folder, fixed('native'));
  const losing = first.take(comment('a'), comment('b', 'a'));
  await started;
  expect(await second.take(comment('a'))).toEqual(['a']);
  release();
  expect(await losing).toEqual(['b']);
  const restarted = open(folder);
  await restarted.take(comment('c', 'a'), comment('d'));
  expect(first.db.query('SELECT key, assignment FROM comment_routes JOIN comment_conversations USING(conversation) ORDER BY key').all()).toEqual([
    { key: 'a', assignment: 'native' }, { key: 'b', assignment: 'native' }, { key: 'c', assignment: 'native' }, { key: 'd', assignment: 'off' },
  ]);
  const delivery = await first.prepare('a');
  expect(await second.prepare('a').then(() => true, () => false)).toBe(false);
  expect(Option.getOrThrow(await run(() => restarted.store.dispatch.original(delivery.id))).assignment).toBe('native');
});

test('lost experimental T3 acceptance holds the same claim until the original draft arrives', async () => {
  const folder = scratch();
  const first = open(folder, fixed('t3'));
  await first.take(comment('a'));
  const delivery = await first.prepare('a');
  const told = new FakeT3();
  told.faults.push('lost');
  const attempt = async (store: SqliteCommentStore) => send({ store, told, sources: [source], tag: 'tag', now: () => 12 })(
    delivery, await run(() => store.deliveryEvents(delivery.id)), () => {},
  );
  expect(Result.isFailure(await Effect.runPromise(Effect.result(await attempt(first.store))))).toBe(true);
  const next = open(folder, fixed('native'));
  expect(await Effect.runPromise(await attempt(next.store))).toBe('waiting');
  await run(() => next.store.addPost({ key: 'a', purpose: 'reply', text: 'draft', at: 15 }));
  expect(await Effect.runPromise(await attempt(next.store))).toBe('accepted');
  expect(told.posts).toHaveLength(1);
});

test.each(['success', 'timeout', 'wrong session'] as const)('native %s checks only the claimed process after restart', async (mode) => {
  const folder = scratch();
  const first = open(folder, fixed('native'));
  await first.take(comment('a'));
  const delivery = await first.prepare('a');
  const command = path.join(folder, 'fake-claude');
  fs.writeFileSync(command, `#!/bin/sh
printf '%s\\n' "$@" >> args
cat > prompt
${mode === 'timeout' ? 'exec sleep 10' : ''}
printf '{"type":"result","subtype":"success","is_error":false,"session_id":"%s","result":"- I checked the question."}' "${mode === 'wrong session' ? 'other' : '$5'}"
`, { mode: 0o700 });
  const native = new ClaudeSession({ folder, account: folder, command, timeoutMs: mode === 'timeout' ? 250 : 3000 });
  const told = new FakeT3();
  let wake!: () => void;
  const exited = new Promise<void>((resolve) => { wake = resolve; });
  const attempt = async (store: SqliteCommentStore, turn = delivery) => Effect.runPromise(Effect.result(send({
    store, told, sources: [source], tag: 'tag', native, now: () => 12,
  })(turn, await run(() => store.deliveryEvents(turn.id)), wake)));
  const both = await Promise.all([attempt(first.store), attempt(open(folder).store)]);
  expect(both.some((r) => Result.isSuccess(r) && r.success === 'waiting')).toBe(true);
  await exited;
  const restarted = open(folder);
  for (let i = 0; i < 2; i++) {
    const result = await attempt(restarted.store);
    if (mode === 'success') expect(Result.isSuccess(result) && result.success).toBe('accepted');
    else expect(Result.isFailure(result)).toBe(true);
  }
  expect(await run(() => restarted.store.toPost(15))).toHaveLength(mode === 'success' ? 1 : 0);
  expect(told.posts).toEqual([]);
  const args = fs.readFileSync(path.join(folder, 'args'), 'utf8');
  expect(args.match(/^--session-id$/gm)).toHaveLength(1);
  expect(args).toContain('--tools\n\n--disallowedTools\nmcp__*');
  expect(args).not.toContain('bypassPermissions');
  expect(fs.readFileSync(path.join(folder, 'prompt'), 'utf8')).toBe(delivery.message);
  expect(fs.existsSync(path.join(folder, 'injected'))).toBe(false);
  if (mode === 'success') {
    await run(() => restarted.store.recordTold({ id: delivery.id, at: 13 }));
    const followUp = open(folder, fixed('off'));
    await followUp.take(comment('b', 'a'));
    const next = await followUp.prepare('b');
    const resumed = new Promise<void>((resolve) => { wake = resolve; });
    const started = await attempt(followUp.store, next);
    expect(Result.isSuccess(started) && started.success).toBe('waiting');
    await resumed;
    const accepted = await attempt(followUp.store, next);
    expect(Result.isSuccess(accepted) && accepted.success).toBe('accepted');
    const session = Option.getOrThrow(await run(() => first.store.dispatch.original(delivery.id))).session;
    const calls = fs.readFileSync(path.join(folder, 'args'), 'utf8');
    expect(calls.match(/^--(?:session-id|resume)\n[^\n]+/gm)).toEqual([`--session-id\n${session}`, `--resume\n${session}`]);
    expect(await run(() => followUp.store.toPost(15))).toHaveLength(2);
    expect(told.posts).toEqual([]);
  }
}, 10_000);

const metrics = (store: SqliteCommentStore) => Effect.runSync(Effect.provideService(Metric.snapshot, Metric.MetricRegistry, store.metrics.registry));

test.each(['native', 't3'] as const)('frozen %s durations emit once, with only bounded attributes, through the OTLP exporter', async (variant) => {
  const { store, take, prepare } = open(scratch(), fixed(variant));
  await take(comment('private-comment-id'));
  const delivery = await prepare('private-comment-id');
  const key = 'private-comment-id';
  await run(() => store.recordDispatch({ id: delivery.id, at: 15 }));
  await run(() => store.recordRead({ key, messageAt: 9, eyesAt: 12 }));
  const id = await run(() => store.addPost({ key, purpose: 'reply', text: 'draft', at: 27 }));
  for (const at of [28, 100]) {
    await Effect.runPromise(Effect.provideService(Effect.gen(() => store.replyTiming({ id, at })), Metric.CurrentMetricAttributes, { session: 'sensitive' }));
  }
  const samples = metrics(store);
  // Maple gets the numbers the footer shows, unrounded: from the comment at 9 s, Read 3 s to 👀, Waiting 3 s to the request at
  // 15 s, Agentic 12 s to the draft at 27 s, and Total 19 s to the send at 28 s, posting's 1 s included.
  const footer = timingFooter(Option.getOrThrow(await run(() => store.replyTiming({ id, at: 999 }))));
  expect(footer).toBe('**Read**: 3s\n**Waiting**: 3s\n**Agentic**: 12s\n**Total**: 19s');
  expect(samples).toHaveLength(4);
  for (const [name, sum] of [['read', 3], ['waiting', 3], ['agentic', 12], ['total', 19]] as const) {
    const sample = samples.find((s) => s.id === `skill_sync.comment.${name}`);
    expect(sample?.type).toBe('Histogram');
    expect(sample?.attributes).toEqual({ experiment: EXPERIMENT, variant, unit: 's' });
    expect(sample?.state).toMatchObject({ sum, count: 1 });
    expect(footer).toContain(`${sum}s`);
  }

  const requests: Array<{ path: string; type: string | null; data: string }> = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    requests.push({ path: new URL(request.url).pathname, type: request.headers.get('content-type'), data: await request.text() });
    return new Response();
  } });
  try {
    const config = ConfigProvider.fromEnvRecord({ OTEL_METRICS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_ENDPOINT: server.url.origin });
    await Effect.runPromise(pipe(Effect.void, Effect.provide(pipe(store.metrics.exporter, Layer.provide(ConfigProvider.layer(config))))));
    expect(requests[0]?.path).toBe('/v1/metrics');
    expect(requests[0]?.type).toContain('protobuf');
    expect(requests[0]?.data).toContain('skill_sync.comment.agentic');
    expect(requests[0]?.data).toContain(EXPERIMENT);
    expect(requests[0]?.data).not.toContain('sensitive');
    expect(requests[0]?.data).not.toContain(key);
  } finally { server.stop(true); }
});

test('unfinished runs count one stall across restart, then report elapsed seconds separately on a late reply', async () => {
  const folder = scratch();
  const first = open(folder, fixed('native'));
  await first.take(comment('a'));
  const delivery = await first.prepare('a');
  await run(() => first.store.recordDispatch({ id: delivery.id, at: 15 }));
  const sample = (store: SqliteCommentStore, at: number) => run(function* () {
    const events = yield* store.dispatch.sample(at);
    yield* store.metrics.observeRuns(events);
    return events;
  });
  expect(await sample(first.store, 134)).toEqual([{ assignment: 'native', started: true, stalled: false, finished: false, elapsed: 119 }]);
  expect(await sample(first.store, 135)).toEqual([{ assignment: 'native', started: false, stalled: true, finished: false, elapsed: 120 }]);
  const state = (store: SqliteCommentStore, name: string) =>
    metrics(store).find((s) => s.id === 'skill_sync.comment.' + name && s.attributes?.['variant'] === 'native')?.state;
  expect(state(first.store, 'runs')).toMatchObject({ count: 1 });
  expect(state(first.store, 'stalls')).toMatchObject({ count: 1 });
  expect(state(first.store, 'unfinished')).toMatchObject({ value: 1 });
  expect(state(first.store, 'oldest_unfinished')).toMatchObject({ value: 120 });
  expect(state(first.store, 'elapsed')).toBeUndefined();
  const { store } = open(folder);
  expect(await sample(store, 200)).toEqual([{ assignment: 'native', started: false, stalled: false, finished: false, elapsed: 185 }]);
  const id = await run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'late draft', at: 212 }));
  await run(() => store.replyTiming({ id, at: 220 }));
  expect(state(store, 'read')).toBeUndefined();
  expect(await sample(store, 230)).toEqual([{ assignment: 'native', started: false, stalled: false, finished: true, elapsed: 197 }]);
  expect(await sample(store, 300)).toEqual([]);
  expect(state(store, 'elapsed')).toMatchObject({ sum: 197, count: 1 });
  expect(state(store, 'unfinished')).toMatchObject({ value: 0 });
});
