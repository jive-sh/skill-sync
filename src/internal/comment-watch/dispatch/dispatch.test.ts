import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Array as EffectArray, ConfigProvider, Effect, Layer, Metric, Option, Result, pipe } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { docPlace } from '../fakes/places.test';
import { FakeT3, t3Only } from '../fakes/fake-t3.test';
import { beforeMigrations, openedAsWatch, openStore, upgrade } from '../fakes/opened-store.test';
import { FeatureFlags } from '../flags/interface';
import { FeatureFlagsLive } from '../flags/impl';
import { SqliteFlagRules } from '../flags/rules';
import { heldIn } from '../held';
import { keyOf } from '../key';
import type { SourceEvent } from '../source/interface';
import type { SqliteCommentStore } from '../store/impl';
import { ADD_POST_DEFAULTS } from '../store/interface';
import { conversationKey } from './conversation';
import { DraftingDispatcher, type IDraftingSession } from './drafting';
import { DISPATCH_FLAG, DISPATCH_VARIANTS as VARIANTS, DispatchExperiment, startingRule, type Assignment, type IDispatchExperiment } from './experiment';
import type { DispatchRoutes, IDispatcher } from './interface';
import { ClaudeSession } from './native';
import { send } from './send';
import { T3Dispatcher } from './t3';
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
const place = docPlace();
const source = place.source();
const target = { kind: 'project' as const, id: 'p' };
const noValue = Option.getOrNull(Option.none());
const comment = (key: string, root = key): SourceEvent => ({
  key, kind: 'comment', post: key, target, ref: JSON.stringify({ commentId: root }), url: 'https://example.invalid/doc',
  title: 'Test', text: 'A question', where: noValue, conversation: noValue, opening: noValue, acknowledgementLine: noValue,
});
const run = <A, E>(f: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(f));
const open = (folder: string, experiment: IDispatchExperiment = t3Only) => {
  const db = new Database(path.join(folder, 'watch.db'), { create: true });
  connections.push(db);
  const store = openStore(db, heldIn(path.join(folder, 'held')), experiment);
  const take = (...events: SourceEvent[]) => run(() => store.take({
    source: source.id, at: 10, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(),
    listing: { cursor: '1', notes: [], watched: [], events: events.map((event) => ({ event, before: false, reopens: false, conversation: event.ref })), settles: [], threads: [] },
  }));
  const prepare = async (key: string) => {
    const queue = Option.getOrThrow(EffectArray.head(await run(() => store.toDeliver())));
    return run(() => store.prepare({ target, queue: Option.some(queue), events: [key], sentBack: [], message: 'untrusted $(touch injected)', at: 11 }));
  };
  return { store, db, take, prepare };
};
/** An experiment that gives every new conversation `assignment`. */
const fixed = (assignment: Assignment): IDispatchExperiment => ({ *assignmentOf() { return assignment; } });
/** The routes on a machine where `t3` and `native` can run: T3 told by `told`, and `native` drafting in `session`. */
const routesOf = (told: FakeT3, session?: IDraftingSession): DispatchRoutes => ({
  variants: new Map<string, IDispatcher>([
    ['t3', new T3Dispatcher(told)],
    ...Option.match(Option.fromUndefinedOr(session), {
      onNone: () => [],
      onSome: (active) => [['native', new DraftingDispatcher({ session: active, sources: [source] })] as const],
    }),
  ]),
  unavailable: new Map([['custom', 'no configured inference subscription can run on this machine']]),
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
  const discordKey = (ref: string) => conversationKey('discord', { ref, target });
  // Discord conversation keys prefer thread over root over message, and fall back to the raw ref on invalid JSON.
  expect(discordKey(JSON.stringify({ message: '3', root: '2', thread: '1' }))).toBe(discordKey(JSON.stringify({ message: '9', thread: '1' })));
  expect(discordKey(JSON.stringify({ message: '3', root: '2' }))).toBe(discordKey(JSON.stringify({ message: '9', root: '2' })));
  expect(discordKey(JSON.stringify({ message: '3' }))).toBe(discordKey(JSON.stringify({ message: '3' })));
  expect(discordKey('not-json')).toBe(keyOf({ of: JSON.stringify(['discord', target.id]), id: 'not-json' }));
});

test('DispatchExperiment falls back to t3 when a flag returns an unavailable or unknown variant', async () => {
  const unavailable = new DispatchExperiment({
    flags: { *variant() { return 'custom'; } },
    variants: new Set(['t3', 'native']),
  });
  expect(await run(() => unavailable.assignmentOf('conv-1'))).toBe('t3');
  const unknown = new DispatchExperiment({
    flags: { *variant() { return 'unknown-variant'; } },
    variants: new Set(VARIANTS),
  });
  expect(await run(() => unknown.assignmentOf('conv-1'))).toBe('t3');
});

test('a new conversation starts on t3 and keeps its assignment through changes to the split', async () => {
  const folder = scratch();
  const db = new Database(path.join(folder, 'watch.db'), { create: true });
  connections.push(db);
  const rules = new SqliteFlagRules(openedAsWatch(db), () => 10);
  await run(() => rules.define(startingRule));
  const flags = Effect.runSync(pipe(FeatureFlags, Effect.provide(FeatureFlagsLive({ rules, domain: path.join(folder, 'watch.db') }))));
  const { take } = open(folder, new DispatchExperiment({ flags, variants: new Set(VARIANTS) }));
  const assignments = () => Object.fromEntries((db.query('SELECT key, assignment FROM comment_routes JOIN comment_conversations USING(conversation)').all() as Array<{ key: string; assignment: string }>)
    .map((row) => [row.key, row.assignment]));
  await take(...Array.from({ length: 12 }, (_, i) => comment(`before-${i}`)));
  expect(new Set(Object.values(assignments()))).toEqual(new Set(['t3']));
  await run(() => rules.change({ kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 50 }, { variant: 'custom', percent: 50 }] }));
  await take(...Array.from({ length: 40 }, (_, i) => comment(`on-${i}`)));
  const on = assignments();
  const given = Array.from({ length: 40 }, (_, i) => on[`on-${i}`]);
  expect(new Set(given)).toEqual(new Set(['t3', 'custom']));
  // A later comment in a conversation keeps that conversation's first assignment, whatever the rule says now.
  await run(() => rules.change({ kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 'native', percent: 100 }] }));
  await take(...Array.from({ length: 40 }, (_, i) => comment(`follow-${i}`, `on-${i}`)), comment('before-follow', 'before-0'), comment('new'));
  const later = assignments();
  for (let i = 0; i < 40; i++) expect(later[`follow-${i}`]).toBe(given[i]);
  expect(later['before-follow']).toBe('t3');
  expect(later['new']).toBe('native');
  await run(() => rules.change({ kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 100 }] }));
  await take(comment('reset'), comment('follow', 'new'));
  expect(assignments()).toMatchObject({ reset: 't3', follow: 'native', new: 'native' });
});

test('a conversation table from before the harness, whose CHECK allowed only off, t3 and native, is made again with its rows', async () => {
  const folder = scratch();
  const db = new Database(path.join(folder, 'watch.db'), { create: true });
  db.run(`CREATE TABLE comment_conversations (
    conversation TEXT PRIMARY KEY, assignment TEXT NOT NULL CHECK (assignment IN ('off','t3','native')), session TEXT NOT NULL UNIQUE)`);
  db.run("INSERT INTO comment_conversations VALUES ('kept', 'native', 's1'), ('legacy', 'off', 's2')");
  db.run('CREATE TABLE legacy_routes (conversation TEXT REFERENCES comment_conversations(conversation))');
  db.run("INSERT INTO legacy_routes VALUES ('legacy')");
  upgrade(db, { foreignKeys: true });
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.query('SELECT * FROM legacy_routes JOIN comment_conversations USING(conversation)').get())
    .toEqual({ conversation: 'legacy', assignment: 't3', session: 's2' });
  db.close();
  const { take, db: reopened } = open(folder, fixed('custom'));
  expect(reopened.query("SELECT sql FROM sqlite_master WHERE name = 'comment_conversations'").get()).toEqual({ sql: expect.not.stringContaining('CHECK') });
  await take(comment('a'));
  expect(reopened.query('SELECT conversation, assignment FROM comment_conversations ORDER BY rowid').all()).toEqual([
    { conversation: 'kept', assignment: 'native' }, { conversation: 'legacy', assignment: 't3' }, { conversation: expect.any(String), assignment: 'custom' },
  ]);
});

test.each([
  { saved: 'off', assignment: 't3' }, { saved: 'harness', assignment: 'custom' },
] as const)('upgrade of $saved keeps the session and original dispatch and freezes the raw $assignment footer', async ({ saved, assignment }) => {
  const folder = scratch();
  const first = open(folder, fixed(assignment));
  await first.take(comment('a'));
  const delivery = await first.prepare('a');
  await run(() => first.store.recordDispatch({ id: delivery.id, at: 12, exclusive: false }));
  const original = Option.getOrThrow(await run(() => first.store.dispatch.original(delivery.id)));
  first.db.run('UPDATE comment_conversations SET assignment = ?', [saved]);
  beforeMigrations(first.db);
  const next = open(folder, fixed('native'));
  expect(Option.getOrThrow(await run(() => next.store.dispatch.original(delivery.id)))).toEqual(original);
  expect(await run(() => next.store.untold(original.queue))).toEqual(Option.some(delivery));
  const id = await run(() => next.store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'draft', at: 74.25 }));
  const footer = timingFooter(Option.getOrThrow(await run(() => next.store.replyTiming({ id, at: 75 }))));
  expect(footer).toBe(`**Harness:** ${assignment}\n**Read**: unknown\n**Waiting**: 2s\n**Agentic**: 1m 2s\n**Total**: 1m 5s`);
  expect(Option.getOrThrow(EffectArray.findFirst(metrics(next.store), (s) => s.id === 'skill_sync.comment.agentic')).state).toMatchObject({ sum: 62.25, count: 1 });
  const again = open(folder, fixed('native'));
  expect(timingFooter(Option.getOrThrow(await run(() => again.store.replyTiming({ id, at: 120 }))))).toBe(footer);
});

test('racing connections commit one conversation assignment with the cursor and deduplicate comments', async () => {
  const folder = scratch();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const first = open(folder, {
    *assignmentOf() { yield* Effect.promise(async () => { entered(); await gate; }); return 't3'; },
  });
  const second = open(folder, fixed('native'));
  const losing = first.take(comment('a'), comment('b', 'a'));
  await started;
  expect(await second.take(comment('a'))).toEqual(['a']);
  release();
  expect(await losing).toEqual(['b']);
  const restarted = open(folder);
  await restarted.take(comment('c', 'a'), comment('d'));
  expect(first.db.query('SELECT key, assignment FROM comment_routes JOIN comment_conversations USING(conversation) ORDER BY key').all()).toEqual([
    { key: 'a', assignment: 'native' }, { key: 'b', assignment: 'native' }, { key: 'c', assignment: 'native' }, { key: 'd', assignment: 't3' },
  ]);
  const delivery = await first.prepare('a');
  expect(await second.prepare('a').then(() => true, () => false)).toBe(false);
  expect(Option.getOrThrow(await run(() => restarted.store.dispatch.original(delivery.id))).assignment).toBe('native');
});

test('a lost T3 acceptance on an existing dedicated queue holds the original claim through upgrade', async () => {
  const folder = scratch();
  const first = open(folder, fixed('t3'));
  await first.take(comment('a'));
  const dedicated = keyOf({ of: 'conversation', id: conversationKey(source.id, comment('a')) });
  first.db.run("UPDATE comments SET target_key = ? WHERE key = 'a'", [dedicated]);
  const delivery = await first.prepare('a');
  const told = new FakeT3();
  told.faults.push('lost');
  const attempt = async (store: SqliteCommentStore) => send({ store, routes: routesOf(told), sources: [source], tag: 'tag', now: () => 12 })(
    delivery, await run(() => store.deliveryEvents(delivery.id)), () => {},
  );
  expect(Result.isFailure(await Effect.runPromise(Effect.result(await attempt(first.store))))).toBe(true);
  const next = open(folder, fixed('native'));
  expect(await Effect.runPromise(await attempt(next.store))).toBe('waiting');
  await next.take(comment('follow', 'a'));
  expect(await run(() => next.store.toDeliver())).toEqual([dedicated]);
  await run(() => next.store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'draft', at: 15 }));
  expect(await Effect.runPromise(await attempt(next.store))).toBe('accepted');
  expect(told.posts).toHaveLength(1);
});

test('a conversation assigned a variant that cannot run here waits, naming why, and is never moved to another route', async () => {
  const folder = scratch();
  const { store, take, prepare } = open(folder, fixed('custom'));
  await take(comment('a'));
  const delivery = await prepare('a');
  const told = new FakeT3();
  const result = await Effect.runPromise(Effect.result(send({ store, routes: routesOf(told), sources: [source], tag: 'tag', now: () => 12 })(
    delivery, await run(() => store.deliveryEvents(delivery.id)), () => {},
  )));
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: 'ServiceUnavailable', reason: 'the conversation is assigned to custom, which cannot run on this machine: no configured inference subscription can run on this machine',
  });
  expect(told.posts).toEqual([]);
  expect(Option.fromNullOr(Option.getOrThrow(await run(() => store.dispatch.original(delivery.id))).dispatched)).toEqual(Option.none());
});

test.each(['success', 'empty draft', 'timeout', 'wrong session'] as const)('native %s checks only the claimed process after restart', async (mode) => {
  const folder = scratch();
  const first = open(folder, fixed('native'));
  await first.take(comment('a'));
  const delivery = await first.prepare('a');
  const command = path.join(folder, 'fake-claude');
  fs.writeFileSync(command, `#!/bin/sh
printf '%s\\n' "$@" >> args
cat > prompt
${mode === 'timeout' ? 'exec sleep 10' : ''}
printf '{"type":"result","subtype":"success","is_error":false,"session_id":"%s","result":"${mode === 'empty draft' ? '' : '- I checked the question.'}"}' "${mode === 'wrong session' ? 'other' : '$5'}"
`, { mode: 0o700 });
  const native = new ClaudeSession({ folder, account: folder, command, timeoutMs: mode === 'timeout' ? 250 : 3000 });
  const told = new FakeT3();
  let wake: () => void = () => {};
  const exited = new Promise<void>((resolve) => { wake = resolve; });
  const attempt = async (store: SqliteCommentStore, turn = delivery) => Effect.runPromise(Effect.result(send({
    store, routes: routesOf(told, native), sources: [source], tag: 'tag', now: () => 12,
  })(turn, await run(() => store.deliveryEvents(turn.id)), wake)));
  const both = await Promise.all([attempt(first.store), attempt(open(folder).store)]);
  expect(both.some((r) => Result.isSuccess(r) && r.success === 'waiting')).toBe(true);
  await exited;
  const restarted = open(folder);
  for (let i = 0; i < 2; i++) {
    const result = await attempt(restarted.store);
    if (mode === 'success' || mode === 'empty draft') expect(Result.isSuccess(result) && result.success).toBe('accepted');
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
  if (mode === 'empty draft') {
    expect(restarted.db.query('SELECT reason FROM comment_draft_refusals').all()).toEqual([{ reason: 'it is empty' }]);
  }
  if (mode === 'success') {
    await run(() => restarted.store.recordTold({ id: delivery.id, at: 13 }));
    const followUp = open(folder, fixed('t3'));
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

test.each(['native', 'custom', 'slack:reviewer'] as const)('a confirmed %s refusal survives restart and immediately prompts its own route for a new draft', async (assignment) => {
  const folder = scratch();
  const first = open(folder, fixed(assignment));
  const thread = place.doc.comment({ tab: 't.1', text: 'Which release fixed this?' });
  place.doc.replyTo(thread, { text: 'Unrelated follow-up' });
  await first.take({ ...comment('a', thread.commentId), post: `${thread.commentId}/${thread.headPost.postId}` });
  const original = await first.prepare('a');
  const turns: Array<{ id: string; session: string; resume: boolean; message: string }> = [];
  const session: IDraftingSession = {
    service: assignment, resumes: assignment === 'native',
    *turn({ id, run, message, beforeSend }) {
      yield* beforeSend;
      turns.push({ id, session: run.session, resume: run.resume, message });
      return Option.some(turns.length === 1 ? 'Missing bullets.' : '- I will check the release.');
    },
    release() {},
  };
  const told = new FakeT3();
  const routes: DispatchRoutes = {
    unavailable: new Map(),
    variants: new Map<string, IDispatcher>([['t3', new T3Dispatcher(told)], [assignment, new DraftingDispatcher({ session, sources: [source] })]]),
  };
  const attempt = async (store: SqliteCommentStore, delivery: typeof original, at: number) =>
    Effect.runPromise(send({ store, routes, sources: [source], tag: 'tag', now: () => at })(
      delivery, await run(() => store.deliveryEvents(delivery.id)), () => {},
    ));
  expect(await attempt(first.store, original, 12)).toBe('accepted');
  const { store } = open(folder, fixed('t3'));
  // Tell crashed before recording the delivery. Recover the refused turn without launching it again.
  expect(await attempt(store, original, 13)).toBe('accepted');
  expect(await run(() => store.toPost(14))).toEqual([]);
  await run(() => store.recordTold({ id: original.id, at: 15 }));
  const sources = [{ id: source.id, acceptsReminder: () => true }];
  expect(await run(() => store.remindersDue(15, sources))).toEqual(['a']);
  const reminder = Option.getOrThrow(await run(() => store.remind({ key: 'a', now: 15, tag: Option.none(), sources })));
  expect(await run(() => store.remindersDue(15, sources))).toEqual([]);
  expect(await run(() => store.cancelObsoleteReminder({ id: reminder.delivery, now: 15, sources }))).toBeFalse();
  const next = open(folder, fixed('t3')).store;
  const delivery = Option.getOrThrow(await run(() => next.untold(reminder.target)));
  expect(delivery.message).toContain('nonempty bullets');
  expect(await attempt(next, delivery, 16)).toBe('accepted');
  expect(await attempt(next, delivery, 17)).toBe('accepted');
  expect(turns).toHaveLength(2);
  const firstTurn = Option.getOrThrow(EffectArray.head(turns));
  const secondTurn = Option.getOrThrow(EffectArray.get(turns, 1));
  expect(secondTurn).toMatchObject({ id: reminder.delivery, session: firstTurn.session, resume: true });
  if (assignment !== 'native') {
    expect(secondTurn.message).toContain('Which release fixed this?');
    expect(secondTurn.message).not.toContain('Unrelated follow-up');
  }
  await run(() => next.recordTold({ id: delivery.id, at: 18 }));
  expect(await run(() => next.remindersDue(18, sources))).toEqual([]);
  expect(await run(() => next.toPost(18))).toHaveLength(1);
  expect(told.posts).toEqual([]);
});

const metrics = (store: SqliteCommentStore) => Effect.runSync(Effect.provideService(Metric.snapshot, Metric.MetricRegistry, store.metrics.registry));

test.each(VARIANTS)('frozen %s durations emit once, tagged with the experiment and that variant, through the OTLP exporter', async (variant) => {
  const { store, take, prepare } = open(scratch(), fixed(variant));
  await take(comment('private-comment-id'));
  const delivery = await prepare('private-comment-id');
  const key = 'private-comment-id';
  await run(() => store.recordDispatch({ id: delivery.id, at: 15, exclusive: false }));
  await run(() => store.recordRead({ key, messageAt: 9, eyesAt: 12 }));
  const id = await run(() => store.addPost({ ...ADD_POST_DEFAULTS, key, purpose: 'reply', text: 'draft', at: 27 }));
  for (const at of [28, 100]) {
    await Effect.runPromise(Effect.provideService(Effect.gen(() => store.replyTiming({ id, at })), Metric.CurrentMetricAttributes, { session: 'sensitive' }));
  }
  const samples = metrics(store);
  // Maple gets the numbers the footer shows, unrounded: from the comment at 9 s, Read 3 s to 👀, Waiting 3 s to the request at
  // 15 s, Agentic 12 s to the draft at 27 s, and Total 19 s to the send at 28 s, posting's 1 s included.
  const footer = timingFooter(Option.getOrThrow(await run(() => store.replyTiming({ id, at: 999 }))));
  expect(footer).toBe(`**Harness:** ${variant}\n**Read**: 3s\n**Waiting**: 3s\n**Agentic**: 12s\n**Total**: 19s`);
  expect(samples).toHaveLength(4);
  for (const [name, sum] of [['read', 3], ['waiting', 3], ['agentic', 12], ['total', 19]] as const) {
    const sample = Option.getOrThrow(EffectArray.findFirst(samples, (s) => s.id === `skill_sync.comment.${name}`));
    expect(sample.type).toBe('Histogram');
    expect(sample.attributes).toEqual({ experiment: DISPATCH_FLAG, variant, unit: 's' });
    expect(sample.state).toMatchObject({ sum, count: 1 });
    expect(footer).toContain(`${sum}s`);
  }

  const requests: Array<{ path: string; type: Option.Option<string>; data: string }> = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    requests.push({ path: new URL(request.url).pathname, type: Option.fromNullOr(request.headers.get('content-type')), data: await request.text() });
    return new Response();
  } });
  try {
    const config = ConfigProvider.fromEnvRecord({ OTEL_METRICS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_ENDPOINT: server.url.origin });
    await Effect.runPromise(pipe(Effect.void, Effect.provide(pipe(store.metrics.exporter, Layer.provide(ConfigProvider.layer(config))))));
    const sent = Option.getOrThrow(EffectArray.head(requests));
    expect(sent.path).toBe('/v1/metrics');
    expect(Option.getOrThrow(sent.type)).toContain('protobuf');
    expect(sent.data).toContain('skill_sync.comment.agentic');
    expect(sent.data).toContain(DISPATCH_FLAG);
    expect(sent.data).toContain(variant);
    expect(sent.data).not.toContain('sensitive');
    expect(sent.data).not.toContain(key);
  } finally { server.stop(true); }
});

test('every assignment gets its own run gauges on each sample, including zero for a variant with no runs', async () => {
  const folder = scratch();
  const { store, take, prepare } = open(folder, fixed('custom'));
  await take(comment('a'));
  const inExperiment = await prepare('a');
  await run(() => store.recordDispatch({ id: inExperiment.id, at: 15, exclusive: false }));
  await run(() => store.recordTold({ id: inExperiment.id, at: 16 }));
  const t3 = open(folder, fixed('t3'));
  await t3.take(comment('b'));
  const t3Delivery = await t3.prepare('b');
  await run(() => store.recordDispatch({ id: t3Delivery.id, at: 15, exclusive: false }));
  await run(function* () { yield* store.metrics.observeRuns(yield* store.dispatch.sample(20)); });
  const unfinished = metrics(store).filter((s) => s.id === 'skill_sync.comment.unfinished').map((s) => ({ attributes: s.attributes, state: s.state }));
  expect(unfinished).toEqual(expect.arrayContaining([
    { attributes: { experiment: DISPATCH_FLAG, variant: 'custom' }, state: expect.objectContaining({ value: 1 }) },
    { attributes: { experiment: DISPATCH_FLAG, variant: 'native' }, state: expect.objectContaining({ value: 0 }) },
    { attributes: { experiment: DISPATCH_FLAG, variant: 't3' }, state: expect.objectContaining({ value: 1 }) },
  ]));
  expect(unfinished).toHaveLength(3);
});

test('unfinished runs count one stall across restart, then report elapsed seconds separately on a late reply', async () => {
  const folder = scratch();
  const first = open(folder, fixed('native'));
  await first.take(comment('a'));
  const delivery = await first.prepare('a');
  await run(() => first.store.recordDispatch({ id: delivery.id, at: 15, exclusive: false }));
  const sample = (store: SqliteCommentStore, at: number) => run(function* () {
    const events = yield* store.dispatch.sample(at);
    yield* store.metrics.observeRuns(events);
    return events;
  });
  expect(await sample(first.store, 134)).toEqual([{ assignment: 'native', started: true, stalled: false, finished: false, elapsed: 119 }]);
  expect(await sample(first.store, 135)).toEqual([{ assignment: 'native', started: false, stalled: true, finished: false, elapsed: 120 }]);
  const state = (store: SqliteCommentStore, name: string) =>
    Option.map(
      EffectArray.findFirst(
        metrics(store),
        (s) => s.id === 'skill_sync.comment.' + name
          && Option.exists(Option.fromUndefinedOr(s.attributes), (attrs) => attrs['variant'] === 'native'),
      ),
      (s) => s.state,
    );
  expect(Option.getOrThrow(state(first.store, 'runs'))).toMatchObject({ count: 1 });
  expect(Option.getOrThrow(state(first.store, 'stalls'))).toMatchObject({ count: 1 });
  expect(Option.getOrThrow(state(first.store, 'unfinished'))).toMatchObject({ value: 1 });
  expect(Option.getOrThrow(state(first.store, 'oldest_unfinished'))).toMatchObject({ value: 120 });
  expect(state(first.store, 'elapsed')).toEqual(Option.none());
  const { store } = open(folder);
  expect(await sample(store, 200)).toEqual([{ assignment: 'native', started: false, stalled: false, finished: false, elapsed: 185 }]);
  const id = await run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'late draft', at: 212 }));
  await run(() => store.replyTiming({ id, at: 220 }));
  expect(state(store, 'read')).toEqual(Option.none());
  expect(await sample(store, 230)).toEqual([{ assignment: 'native', started: false, stalled: false, finished: true, elapsed: 197 }]);
  expect(await sample(store, 300)).toEqual([]);
  expect(Option.getOrThrow(state(store, 'elapsed'))).toMatchObject({ sum: 197, count: 1 });
  expect(Option.getOrThrow(state(store, 'unfinished'))).toMatchObject({ value: 0 });
});
