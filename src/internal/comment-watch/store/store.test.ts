import { expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { Array as EffectArray, Effect, Metric, Option, Result } from 'effect';
import { heldFolderOption, heldIn, type IHeld } from '../held';
import { unansweredOrders } from '../intake';
import { keyOf, targetKey } from '../key';
import { PROGRESS_EVERY_SECONDS, PROGRESS_REPORT_WITHIN_SECONDS } from '../progress';
import { defaultAcceptsReminder, type Listing, type ReminderEvent, type SettleSignal, type SourceEvent, type Target } from '../source/interface';
import { timingFooter } from '../workflow/reply-timing';
import type { Worker, WorkerReport } from '../worker';
import { titleKey } from '../title';
import type { NamedPlace } from '../watching';
import { beforeMigrations, emptyDatabase, openStore, upgrade } from '../fakes/opened-store.test';
import { decidedPlan } from './decided-plan';
import type { SqliteCommentStore } from './impl';
import { ADD_POST_DEFAULTS, WatchStoreError } from './interface';

const NULL = Option.getOrNull(Option.none());
const A: Target = { kind: 'pull request', url: 'https://example.invalid/pull/1' };
const B: Target = { kind: 'project', id: 'https://example.invalid/pull/1' };
const event = (key: string, target: Target = A): SourceEvent => ({ key, kind: 'comment', post: `post ${key}`, target, ref: '{}', url: 'https://example.invalid', title: 'A title', text: `the words of ${key}`, where: NULL, conversation: NULL, opening: NULL, acknowledgementLine: NULL });
const place: NamedPlace = { id: 'd', kind: 'google-doc', name: 'A Doc', link: 'https://example.invalid/d', missing: NULL, entries: [{ id: 't.1', name: 'A tab', link: 'https://example.invalid/d/t.1', missing: NULL, pulls: NULL, coveredBy: NULL }] };
const settings: ReadonlyArray<NamedPlace> = [{ ...place, name: NULL, entries: place.entries.map((e) => ({ ...e, name: NULL })) }];
const source = { id: 's', settings, acceptsReminder: defaultAcceptsReminder };
const listing = (cursor: string, ...events: ReadonlyArray<SourceEvent | string>): Listing => ({ cursor, events: events.map((e) => ({ event: typeof e === 'string' ? event(e) : e, before: false, reopens: false, conversation: 'one' })), settles: [], threads: [], watched: [place], notes: [] });
const setUp = () => {
  const files = new Map<string, string>();
  const held: IHeld = { has: (name) => files.has(name), write: ({ name, text }) => { files.set(name, text); }, read: (name) => { const t = Option.fromUndefinedOr(files.get(name)); if (Option.isNone(t)) throw new Error(`no ${name}`); return t.value; }, remove: (name) => { files.delete(name); } };
  const db = emptyDatabase();
  return { db, held, files, store: openStore(db, held) };
};
const run = <A, E>(f: () => Effect.fn.Return<A, E>): A => Effect.runSync(Effect.gen(f));
const fails = <A, E>(f: () => Effect.fn.Return<A, E>): boolean => Result.isFailure(Effect.runSync(Effect.result(Effect.gen(f))));
const take = (store: SqliteCommentStore, l: Listing, at = 1) => run(() => store.take({ source: 's', listing: l, pickup: Option.none(), classify: queued, tag: Option.none(), at }));
const queued = function* () { return 'queued' as const; };
const keysOf = (store: SqliteCommentStore) => run(() => store.toDeliver()).flatMap((t) => run(() => store.undelivered(t)).map((u) => u.event.key));

test('upgrading timed receipts retains the confirmed prefix and admits replies without a footer', () => {
  const { db, held, store } = setUp();
  try {
    take(store, listing('received', 'old', 'new'));
    const add = (key: string) => run(() => store.addPost({ ...ADD_POST_DEFAULTS, key, purpose: 'reply', text: '🤖: - An answer.', at: 2 }));
    const timed = add('old');
    const untimed = add('new');
    db.run("INSERT INTO comment_deliveries (id, target_key, target, prepared_at, told_at) VALUES ('d', 'key', '{}', 1, 1)");
    db.run("INSERT INTO comment_dispatches (delivery, dispatched_at) VALUES ('d', 1)");
    db.run("INSERT INTO comment_reply_times (id, delivery, sending_at) VALUES (?, 'd', 2)", [timed]);
    db.run('DROP TABLE comment_reply_parts');
    db.run('CREATE TABLE comment_reply_parts (id TEXT REFERENCES comment_reply_times(id), part INTEGER, post TEXT UNIQUE, url TEXT, PRIMARY KEY(id, part))');
    db.run("INSERT INTO comment_reply_parts VALUES (?, 0, 'first', 'old-url')", [timed]);
    upgrade(db, { foreignKeys: true });
    const upgraded = openStore(db, held);
    expect(run(() => upgraded.confirmedParts(timed))).toEqual([{ post: 'first', url: 'old-url' }]);
    run(() => upgraded.recordPart({ id: untimed, part: 0, receipt: { post: 'second', url: 'new-url' } }));
    expect(run(() => upgraded.confirmedParts(untimed))).toEqual([{ post: 'second', url: 'new-url' }]);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }
});

test('an existing typed Discord verdict excludes an opposite reaction even after a watch change, only for that plan', () => {
  const { db, held, store } = setUp();
  const verdict = (key: string, message: string, kind: 'plan approved' | 'plan rejected'): SourceEvent => ({
    ...event(key, B), kind, post: key, ref: JSON.stringify({ channel: 'channel', message, watchId: key }),
  });
  const earlier = verdict('typed', 'plan', 'plan rejected');
  run(() => store.take({ source: 'discord', listing: listing('scan', earlier), pickup: Option.none(), classify: queued, tag: Option.none(), at: 1 }));
  const again = openStore(db, held);
  const later = listing('focus', verdict('opposite', 'plan', 'plan approved'),
    verdict('second', 'different', 'plan approved'), verdict('third', 'different', 'plan rejected'));
  const receive = () => run(() => again.take({ source: 'discord', listing: later,
    pickup: Option.some({ id: Option.some('delivery'), key: Option.none(), platform: 'discord', fallback: false }), classify: queued, tag: Option.none(), at: 2 }));
  db.run("CREATE TRIGGER fail_ack BEFORE INSERT ON comment_notices BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  expect(receive).toThrow();
  expect(run(() => again.known('second'))).toBe(false);
  expect(run(() => again.processed('delivery'))).toBe(false);
  db.run('DROP TRIGGER fail_ack');
  expect(receive()).toEqual(['second']);
  expect(run(() => again.processed('delivery'))).toBe(true);
  expect(keysOf(again).sort()).toEqual(['second', 'typed']);
  db.close();
});

test('an ambiguous Docs receipt cannot be retried by a restarted watch before visibility catches up', () => {
  const { db, held, store } = setUp();
  const claim = { source: 'doc', thread: 'thread', at: 10, windowMs: 60000 };
  expect(run(() => store.claimReceipt(claim))).toBe(true);
  const restarted = openStore(db, held);
  expect(run(() => restarted.claimReceipt({ ...claim, at: 69 }))).toBe(false);
  expect(run(() => restarted.claimReceipt({ ...claim, source: 'another' }))).toBe(true);
  expect(run(() => restarted.claimReceipt({ ...claim, at: 70 }))).toBe(true);
  db.close();
});

test('a confirmed receipt survives restart, records fallback separately, and measures the one and five second boundaries once', () => {
  const { db, store, held } = setUp();
  take(store, listing('initial'));
  const samples = [
    { key: 'goal', seconds: 1, fallback: false }, { key: 'middle', seconds: 3, fallback: false },
    { key: 'deadline', seconds: 5, fallback: false }, { key: 'late', seconds: 6, fallback: false },
    { key: 'missed', seconds: 0.2, fallback: true },
  ];
  for (const sample of samples) {
    const { key, seconds, fallback } = sample;
    run(() => store.earlyRead({ key, messageAt: 0, eyesAt: seconds }));
    run(() => store.take({ source: 's', listing: listing(key, key), at: 10, classify: queued, tag: Option.none(),
      pickup: Option.some({ id: Option.some(key), key: Option.some(key), platform: 'discord', fallback }) }));
    run(() => store.recordRead({ key, messageAt: 0, eyesAt: 20 }));
  }
  const restarted = openStore(db, held);
  expect(run(() => restarted.processed('middle'))).toBe(true);
  expect(run(() => restarted.cursorOf('s'))).toEqual(Option.some('initial'));
  expect(take(restarted, listing('next', 'middle'))).toEqual([]);
  const metrics = Effect.runSync(Effect.provideService(Metric.snapshot, Metric.MetricRegistry, store.metrics.registry));
  const metric = (name: string) => metrics.filter(m => m.id === 'skill_sync.comment.' + name);
  expect(Option.getOrThrow(EffectArray.head(metric('read'))).state).toMatchObject({ count: 5, sum: 15.2 });
  expect(Option.getOrThrow(EffectArray.head(metric('read_median'))).state).toMatchObject({ value: 3 });
  expect(Option.getOrThrow(EffectArray.head(metric('read_slowest'))).state).toMatchObject({ value: 6 });
  expect(Option.getOrThrow(EffectArray.findFirst(metric('read_results'), (m) =>
    Option.exists(Option.fromNullishOr(m.attributes), (attrs) => attrs['goal'] === 'missed' && attrs['deadline'] === 'met' && attrs['discovery'] === 'push'),
  )).state).toMatchObject({ count: 2 });
  expect(metric('read_fallback_misses')).toHaveLength(1);
  db.close();
});

test('a replay keeps the first dispatch and each reply keeps the times available at its first send', () => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a', 'b'), 3);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a', 'b'], sentBack: [], message: 'both', at: 4 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 5, exclusive: false }));
  run(() => store.recordDispatch({ id: delivery.id, at: 9, exclusive: false }));
  run(() => store.recordTold({ id: delivery.id, at: 10 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'first', at: 17 }));
  // No 👀 time: the clock starts when the comment was found, at 3 s, and Read is unknown.
  const expected = Option.some({ maybeAssignment: Option.some('t3' as const), maybeModel: Option.none(), durations: { maybeRead: Option.none(), waiting: 2, agentic: 12, posting: 4, total: 18 } });
  expect(run(() => store.replyTiming({ id, at: 21 }))).toEqual(expected);
  run(() => store.recordPosting({ id, thereBefore: [], at: 21 }));
  run(() => store.recordRead({ key: 'a', messageAt: 0, eyesAt: 3 }));
  const restarted = openStore(db, held);
  expect(run(() => restarted.replyTiming({ id, at: 120 }))).toEqual(expected);
  const second = run(() => restarted.addPost({ ...ADD_POST_DEFAULTS, key: 'b', purpose: 'reply', text: 'second', at: 121 }));
  const read = { key: 'b', messageAt: 1, eyesAt: 4 };
  run(() => restarted.recordRead(read));
  run(() => restarted.recordRead({ ...read, eyesAt: 122 }));
  // From the comment at 1 s: Read 3 s to 👀 at 4 s, Waiting 1 s to the request at 5 s, Agentic 116 s to the draft, posting 2 s.
  expect(run(() => restarted.replyTiming({ id: second, at: 123 }))).toEqual(Option.some({
    maybeAssignment: Option.some('t3'), maybeModel: Option.none(), durations: { maybeRead: Option.some(3), waiting: 1, agentic: 116, posting: 2, total: 122 },
  }));
});

test('a reply keeps the model its words named, shows it under the harness on every retry and after a restart, and one naming none is its own post', () => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a'), 3);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'a', at: 4 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 5, exclusive: false }));
  const unnamed = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: - It is fixed.', statedModel: Option.some(Option.none()), at: 8 }));
  expect(run(() => store.post({ id: unnamed, now: 8 })).missingModel).toBeTrue();
  run(() => store.recordStyle({ id: unnamed, style: { verdict: 'sent back', reasons: ['no model'] }, at: 8 }));
  // The same words, now naming their model, are a post of their own and not the one sent back.
  const named = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: - It is fixed.', statedModel: Option.some(Option.some('claude-opus-5-5')), at: 9 }));
  expect(named).not.toBe(unnamed);
  expect(run(() => store.post({ id: named, now: 9 })).missingModel).toBeFalse();
  const footer = (on: SqliteCommentStore, at: number) => timingFooter(Option.getOrThrow(run(() => on.replyTiming({ id: named, at }))), 'plain');
  expect(footer(store, 11)).toBe('Harness: t3\nModel: claude-opus-5-5\nRead: unknown\nWaiting: 2s\nAgentic: 4s\nTotal: 8s');
  expect(footer(store, 60)).toBe(footer(store, 11));
  expect(footer(openStore(db, held), 200)).toBe(footer(store, 11));
});

test('Agentic counts every draft, the ones sent back included, and Read, Waiting, Agentic and posting add up to Total', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'), 1);
  run(() => store.recordRead({ key: 'a', messageAt: 0, eyesAt: 3 }));
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'a', at: 4 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 5, exclusive: false }));
  run(() => store.recordTold({ id: delivery.id, at: 5 }));
  const draft = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: - A draft.', at: 8 }));
  run(() => store.recordStyle({ id: draft, style: { verdict: 'sent back', reasons: ['x'] }, at: 9 }));
  const redraft = run(() => store.prepare({ queue: Option.none(), target: A, events: [], sentBack: [draft], message: 'redraft', at: 11 }));
  run(() => store.recordDispatch({ id: redraft.id, at: 12, exclusive: false }));
  run(() => store.recordTold({ id: redraft.id, at: 12 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: - The reply.', at: 20 }));
  const timing = run(() => store.replyTiming({ id, at: 23 }));
  // Read 3; Waiting 2 to the request and 4 from the draft sent back to the redraft's; Agentic 3 and 8, one a draft; posting 3.
  expect(timing).toEqual(Option.some({ maybeAssignment: Option.some('t3'), maybeModel: Option.none(), durations: { maybeRead: Option.some(3), waiting: 6, agentic: 11, posting: 3, total: 23 } }));
  const frozen = Option.getOrThrow(timing);
  if (!('durations' in frozen)) throw new Error('a reply first tried now has its parts');
  const { maybeRead, waiting, agentic, posting, total } = frozen.durations;
  expect(Option.getOrThrow(maybeRead) + waiting + agentic + posting).toBe(total);
});

test('a reminder cancelled after its request was sent is no request the reply answers, so its times leave it out', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'a', at: 1 }));
  run(() => store.recordDispatch({ id: original.id, at: 2, exclusive: false }));
  run(() => store.recordTold({ id: original.id, at: 2 }));
  const reminder = Option.getOrThrow(run(() => store.remind({ key: 'a', tag: Option.none(), sources: [source], now: 602 })));
  run(() => store.recordDispatch({ id: reminder.delivery, at: 603, exclusive: false }));
  expect(run(() => store.cancelObsoleteReminder({ id: reminder.delivery, now: 604, sources: [] }))).toBeTrue();
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: - The reply.', at: 610 }));
  // From the one request at 2 s to the draft at 610 s. Counting the cancelled one would make it 601 s of Waiting.
  expect(run(() => store.replyTiming({ id, at: 612 }))).toEqual(Option.some({
    maybeAssignment: Option.some('t3'), maybeModel: Option.none(), durations: { maybeRead: Option.none(), waiting: 1, agentic: 608, posting: 2, total: 611 },
  }));
});

test('after an approval, Read runs from reading it to requesting its work, and is never unknown', () => {
  const { store } = setUp();
  take(store, listing('1', { ...event('approval'), kind: 'plan approved' }), 10);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['approval'], sentBack: [], message: 'approved', at: 12 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 14, exclusive: false }));
  run(() => store.recordTold({ id: delivery.id, at: 14 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'approval', purpose: 'reply', text: '🤖: - Done in https://example.invalid/commit. It is done.', at: 30 }));
  expect(run(() => store.replyTiming({ id, at: 31 }))).toEqual(Option.some({ maybeAssignment: Option.some('t3'), maybeModel: Option.none(), durations: { maybeRead: Option.some(4), waiting: 0, agentic: 16, posting: 1, total: 21 } }));
});

test('a reaction counts the delay before the first dispatch as Read exactly once, even on retry', () => {
  const { store, db, held } = setUp();
  take(store, listing('1', { ...event('like', B), kind: 'reaction' }), 10);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: B, events: ['like'], sentBack: [], message: '👍', at: 12 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 16, exclusive: false }));
  run(() => store.recordTold({ id: delivery.id, at: 16 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'like', purpose: 'reply', text: '🤖: - I saw your 👍.', at: 30 }));
  const expected = '**Harness:** t3\n**Read**: 6s\n**Waiting**: 0s\n**Agentic**: 14s\n**Total**: 22s';
  expect(timingFooter(Option.getOrThrow(run(() => store.replyTiming({ id, at: 32 }))))).toBe(expected);
  const restarted = openStore(db, held);
  expect(timingFooter(Option.getOrThrow(run(() => restarted.replyTiming({ id, at: 90 }))))).toBe(expected);
});

test('a reply first tried before 0.31.10 keeps the three lines it was tried with, so a retry posts the same words', () => {
  const { store, db } = setUp();
  take(store, listing('1', 'a'), 3);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'a', at: 4 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 5, exclusive: false }));
  run(() => store.recordTold({ id: delivery.id, at: 5 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: - The reply.', at: 17 }));
  // As 0.31.9 froze it: the reply's dispatch and send time, and no parts.
  db.query('INSERT INTO comment_reply_times (id, delivery, read_key, sending_at) VALUES (?, ?, NULL, 21)').run(id, delivery.id);
  expect(run(() => store.replyTiming({ id, at: 99 }))).toEqual(Option.some({ threeLines: { maybeRead: Option.none(), maybeAgentic: Option.some(12), maybeTotal: Option.some(18) } }));
  expect(timingFooter(Option.getOrThrow(run(() => store.replyTiming({ id, at: 100 }))))).toBe('**Read**: unknown\n**Agentic**: 12s\n**Total**: 18s');
});

test('a settle signal is taken once with its listing, and its discussion is settled by one signal at most', () => {
  const { store } = setUp();
  const signal = (key: string): SettleSignal => ({ key, discussion: 'one', conversation: 'one', ref: '{}', target: A, url: 'https://example.invalid', said: '✅ on the Done' });
  const signalled = (cursor: string, ...keys: ReadonlyArray<string>): Listing => ({ ...listing(cursor), settles: keys.map(signal) });
  take(store, signalled('1', 'first'));
  take(store, signalled('2', 'first', 'second'));
  expect(run(() => store.settlements.pending())).toEqual(['first', 'second']);
  const first = Option.getOrThrow(run(() => store.settlements.get('first')));
  expect(first).toEqual({ ...signal('first'), source: 's', begun: false });
  expect(run(() => store.settlements.settledBy(first))).toEqual(Option.none());
  const progress = { signal: first, ref: 'confirmed archive', outcome: 'archived', resumeAt: Option.none() };
  expect(run(() => store.settlements.advance(progress))).toBe(true);
  expect(run(() => store.settlements.advance({ ...progress, ref: 'stale retry' }))).toBe(false);
  take(store, signalled('3', 'first', 'second'));
  const retry = Option.getOrThrow(run(() => store.settlements.get('first')));
  expect(retry.ref).toBe(progress.ref);
  // Its source has begun settling it, so it is not announced again.
  expect(retry.begun).toBe(true);
  expect(run(() => store.settlements.settledBy(retry))).toEqual(Option.none());
  const competing = Option.getOrThrow(run(() => store.settlements.get('second')));
  expect(run(() => store.settlements.settledBy(competing))).toEqual(Option.some('archived'));
  run(() => store.settlements.finish({ key: 'first', outcome: 'closed it', settled: true, at: 3 }));
  expect(run(() => store.settlements.get('first'))).toEqual(Option.none());
  const second = Option.getOrThrow(run(() => store.settlements.get('second')));
  expect(run(() => store.settlements.settledBy(second))).toEqual(Option.some('closed it'));
  expect(run(() => store.settlements.settledBy({ ...second, discussion: 'next' }))).toEqual(Option.none());
  expect([run(() => store.settlements.isSettled({ source: 's', discussion: 'one' })), run(() => store.settlements.isSettled({ source: 's', discussion: 'next' }))]).toEqual([true, false]);
  // Whatever runs or retries, the database holds a discussion to one settling signal.
  expect(fails(() => store.settlements.finish({ key: 'second', outcome: 'closed it again', settled: true, at: 4 }))).toBe(true);
  run(() => store.settlements.finish({ key: 'second', outcome: 'already settled: closed it', settled: false, at: 4 }));
  expect(run(() => store.settlements.pending())).toEqual([]);
});

test('each notice of a signal is kept apart: its try, a try that was not made, its post and its refusal', () => {
  const { store } = setUp();
  const { settlements } = store;
  const key = 'complete';
  take(store, { ...listing('1'), settles: [{ key, discussion: 'one', conversation: 'one', ref: '{}', target: A, url: 'https://example.invalid/one', said: 'clanker COMPLETE' }] });
  const none = { maybeTried: Option.none(), maybePosted: Option.none(), maybeRefused: Option.none() };
  const resolving = () => run(() => settlements.noticeOf({ key, notice: 'resolving' }));
  expect(resolving()).toEqual(none);
  run(() => settlements.recordNoticeTried({ key, notice: 'resolving', thereBefore: ['earlier'], at: 2 }));
  expect(resolving()).toEqual({ ...none, maybeTried: Option.some({ thereBefore: ['earlier'], at: 2 }) });
  run(() => settlements.recordNoticeNotPosted({ key, notice: 'resolving' }));
  expect(resolving()).toEqual(none);
  run(() => settlements.recordNoticeTried({ key, notice: 'resolving', thereBefore: [], at: 3 }));
  run(() => settlements.recordNoticePosted({ key, notice: 'resolving', post: 'notice', url: 'https://example.invalid/notice' }));
  // A post is never forgotten, whatever a late failure says.
  run(() => settlements.recordNoticeNotPosted({ key, notice: 'resolving' }));
  expect(resolving()).toEqual({ ...none, maybeTried: Option.some({ thereBefore: [], at: 3 }), maybePosted: Option.some({ post: 'notice', url: 'https://example.invalid/notice' }) });
  run(() => settlements.recordNoticeRefused({ key, notice: 'missing permission', why: 'the thread is locked' }));
  expect(run(() => settlements.noticeOf({ key, notice: 'missing permission' }))).toEqual({ ...none, maybeRefused: Option.some('the thread is locked') });
});

test('a signal found before its discussion was left open for a missing permission says nothing new, and one given after that tries again', () => {
  const { store } = setUp();
  const { settlements } = store;
  const signal = (key: string, discussion = 'one'): SettleSignal => ({ key, discussion, conversation: discussion, ref: '{}', target: A, url: 'https://example.invalid', said: 'clanker COMPLETE' });
  const kept = (key: string) => Option.getOrThrow(run(() => settlements.get(key)));
  take(store, { ...listing('1'), settles: [signal('first'), signal('second'), signal('elsewhere', 'two')] }, 1);
  expect(run(() => settlements.leftOpenWith(kept('second')))).toEqual(Option.none());
  run(() => settlements.recordNoticeRefused({ key: 'first', notice: 'missing permission', why: 'the thread is locked' }));
  run(() => settlements.finish({ key: 'first', outcome: 'left open: I need a role', settled: false, at: 5 }));
  expect(run(() => settlements.leftOpenWith(kept('second')))).toEqual(Option.some('left open: I need a role'));
  expect(run(() => settlements.leftOpenWith(kept('elsewhere')))).toEqual(Option.none());
  take(store, { ...listing('2'), settles: [signal('later')] }, 6);
  expect(run(() => settlements.leftOpenWith(kept('later')))).toEqual(Option.none());
});

test('a comment in a settled discussion gets the watch’s fixed reply once and wakes no agent', () => {
  const { store } = setUp();
  const settling: SettleSignal = { key: 'complete', discussion: 'one', conversation: 'one', ref: '{"settled":true}', target: A, url: 'https://example.invalid/one', said: 'clanker COMPLETE' };
  take(store, { ...listing('1'), settles: [settling] });
  run(() => store.settlements.finish({ key: 'complete', outcome: 'resolved the comment', settled: true, at: 2 }));
  const late: Listing = listing('2', { ...event('late'), opening: 'https://example.invalid/late' });
  const taken = run(() => store.take({ source: 's', listing: late, pickup: Option.none(), tag: Option.some('clanker'), at: 3,
    *classify({ conversation }) { return (yield* store.settlements.isSettled({ source: 's', discussion: conversation })) ? 'settled' : 'queued'; } }));
  expect(taken).toEqual([]);
  expect([run(() => store.isQueued('late')), run(() => store.isOnSettledThread('late')), run(() => store.known('late'))]).toEqual([false, true, true]);
  expect(run(() => store.toDeliver())).toEqual([]);
  const id = Option.getOrThrow(EffectArray.head(run(() => store.toPost(10))));
  const post = run(() => store.post({ id, now: 10 }));
  expect({ purpose: post.purpose, text: post.text, fixed: post.fixed, timed: post.timed }).toEqual({
    purpose: 'settled', text: '🤖: https://example.invalid/late This thread is already settled. Start a new comment thread for anything new.',
    fixed: Option.some('fixed reply in a settled discussion'), timed: false,
  });
  // Read again, the comment adds nothing.
  run(() => store.take({ source: 's', listing: late, pickup: Option.none(), tag: Option.some('clanker'), at: 4, *classify() { return 'settled'; } }));
  expect(run(() => store.toPost(10))).toEqual([id]);
  expect(run(() => store.settlements.pending())).toEqual([]);
  run(() => store.recordPosted({ id, post: 'reply', url: 'https://example.invalid/reply', at: 5 }));
  run(() => store.recordPosted({ id, post: 'reply', url: 'https://example.invalid/reply', at: 6 }));
  expect(run(() => store.settlements.pending())).toEqual([]);
});

test('a settled discussion its place shows open is settled again by the same signal, one try at a time, and stays settled whatever comes of it', () => {
  const { store: { settlements }, store } = setUp();
  const settling: SettleSignal = { key: 'complete', discussion: 'one', conversation: 'one', ref: '{}', target: A, url: 'https://example.invalid/one', said: 'clanker COMPLETE' };
  take(store, { ...listing('1'), settles: [settling, { ...settling, key: 'elsewhere', discussion: 'two', conversation: 'two' }] });
  const stillOpen = (discussion: string, ref: string) => run(() => settlements.settleStillOpen({ source: 's', discussion, ref }));
  // Neither is settled yet: the first settling of a discussion is not started over.
  expect([stillOpen('one', '{"now":1}'), stillOpen('two', '{"now":1}')]).toEqual([false, false]);
  run(() => settlements.finish({ key: 'complete', outcome: 'resolved the comment', settled: true, at: 2 }));
  run(() => settlements.finish({ key: 'elsewhere', outcome: 'left open: someone posted', settled: false, at: 2 }));
  expect(run(() => settlements.pending())).toEqual([]);
  expect([stillOpen('one', '{"now":2}'), stillOpen('one', '{"now":3}'), stillOpen('two', '{"now":2}'), stillOpen('unknown', '{}')]).toEqual([true, false, false, false]);
  expect(run(() => settlements.pending())).toEqual(['complete']);
  expect(run(() => settlements.get('complete'))).toEqual(Option.some({ ...settling, ref: '{"now":2}', source: 's', begun: false }));
  run(() => settlements.finish({ key: 'complete', outcome: 'left open: someone posted', settled: false, at: 7 }));
  expect(run(() => settlements.isSettled({ source: 's', discussion: 'one' }))).toBe(true);
  expect(stillOpen('one', '{"now":4}')).toBe(true);
});

test('a request opens its own discussion again for good, whether the signal settled it or was not acted on yet, and only a new signal settles it, with its own notice', () => {
  const { store: { settlements }, store } = setUp();
  const signal = (key: string, discussion = 'one'): SettleSignal => ({ key, discussion, conversation: discussion, ref: '{}', target: A, url: 'https://example.invalid', said: 'clanker COMPLETE' });
  const settled = (discussion: string) => run(() => settlements.isSettled({ source: 's', discussion }));
  const resolving = (key: string) => run(() => settlements.noticeOf({ key, notice: 'resolving' })).maybePosted;
  const post = { post: 'notice', url: 'https://example.invalid/notice' };
  take(store, { ...listing('1'), settles: [signal('first'), signal('unfinished'), signal('elsewhere', 'two')] });
  run(() => settlements.recordNoticeTried({ key: 'first', notice: 'resolving', thereBefore: [], at: 2 }));
  run(() => settlements.recordNoticePosted({ key: 'first', notice: 'resolving', ...post }));
  for (const key of ['first', 'elsewhere']) run(() => settlements.finish({ key, outcome: 'marked it settled', settled: true, at: 2 }));
  expect(resolving('unfinished')).toEqual(Option.some(post));

  run(() => settlements.reopen({ source: 's', discussion: 'one', request: 'later', at: 3 }));
  expect([settled('one'), settled('two')]).toEqual([false, true]);
  expect(run(() => settlements.pending())).toEqual([]);
  // A settling that was under way ends late, and its place still lists both signals.
  run(() => settlements.finish({ key: 'unfinished', outcome: 'marked it settled', settled: true, at: 4 }));
  take(store, { ...listing('2'), settles: [signal('first'), signal('unfinished')] }, 4);
  expect(run(() => settlements.settleStillOpen({ source: 's', discussion: 'one', ref: '{"now":1}' }))).toBe(false);
  expect([settled('one'), run(() => settlements.pending())]).toEqual([false, []]);

  take(store, { ...listing('3'), settles: [signal('again')] }, 5);
  expect([settled('one'), run(() => settlements.pending()), resolving('again')]).toEqual([true, ['again'], Option.none()]);
  expect(run(() => settlements.settledBy(Option.getOrThrow(run(() => settlements.get('again')))))).toEqual(Option.none());
  run(() => settlements.finish({ key: 'again', outcome: 'marked it settled', settled: true, at: 6 }));
  expect(settled('one')).toBe(true);
});

test('a database from 0.31.36 to 0.33.0 loses only the signals that settled a discussion again, with their notices', () => {
  const { db, held, store } = setUp();
  const signal = (key: string): SettleSignal => ({ key, discussion: 'one', conversation: 'one', ref: '{}', target: A, url: 'https://example.invalid/one', said: 'clanker COMPLETE' });
  take(store, { ...listing('1'), settles: [signal('complete'), signal('again')] });
  run(() => store.settlements.finish({ key: 'complete', outcome: 'resolved the comment', settled: true, at: 2 }));
  for (const key of ['complete', 'again']) run(() => store.settlements.recordNoticeTried({ key, notice: 'resolving', thereBefore: [], at: 2 }));
  db.run('ALTER TABLE comment_settle_signals ADD COLUMN again INTEGER NOT NULL DEFAULT 0 CHECK (again IN (0, 1))');
  db.run("UPDATE comment_settle_signals SET again = 1 WHERE key = 'again'");
  beforeMigrations(db);
  for (const upgraded of [openStore(db, held), openStore(db, held)]) {
    expect(run(() => upgraded.settlements.pending())).toEqual([]);
    expect(run(() => upgraded.settlements.isSettled({ source: 's', discussion: 'one' }))).toBe(true);
  }
  expect(db.query('SELECT key FROM comment_settle_signals').all()).toEqual([{ key: 'complete' }]);
  expect(db.query('SELECT signal FROM comment_settle_notices').all()).toEqual([{ signal: 'complete' }]);
  expect(db.query("SELECT 1 FROM pragma_table_info('comment_settle_signals') WHERE name = 'again'").all()).toEqual([]);
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('a comment in an unsettled discussion, or a settled one of another source, is queued as ever', () => {
  const { store } = setUp();
  const settled: SettleSignal = { key: 'complete', discussion: 'two', conversation: 'two', ref: '{}', target: A, url: 'https://example.invalid/two', said: 'clanker COMPLETE' };
  run(() => store.take({ source: 'other', listing: { ...listing('1'), settles: [settled] }, pickup: Option.none(), classify: queued, tag: Option.none(), at: 1 }));
  run(() => store.settlements.finish({ key: 'complete', outcome: 'resolved the comment', settled: true, at: 2 }));
  expect([run(() => store.settlements.isSettled({ source: 's', discussion: 'two' })), run(() => store.settlements.isSettled({ source: 'other', discussion: 'one' }))]).toEqual([false, false]);
  expect(take(store, listing('2', 'a'))).toEqual(['a']);
  expect(run(() => store.toPost(10))).toEqual([]);
});

test('legacy delivery and posting records cannot supply missing timestamps', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'), 1);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'old', at: 2 }));
  run(() => store.recordTold({ id: delivery.id, at: 3 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'original', at: 4 }));
  expect(run(() => store.replyTiming({ id, at: 5 }))).toEqual(Option.none());
  run(() => store.recordPosting({ id, thereBefore: [], at: 5 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 2, exclusive: false }));
  expect(run(() => store.replyTiming({ id, at: 100 }))).toEqual(Option.none());
});

test('an event listed again is taken once, and the cursor moves', () => {
  const { store } = setUp();
  expect(take(store, listing('1', 'a', 'b', 'a'))).toEqual(['a', 'b']);
  expect(take(store, listing('2', 'a', 'b', 'c'), 2)).toEqual(['c']);
  expect(keysOf(store)).toEqual(['a', 'b', 'c']);
  expect(run(() => store.cursorOf('s'))).toEqual(Option.some('2'));
});

test('a listing is taken whole or not at all: one that fails part way keeps nothing and moves no cursor', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  expect(fails(() => store.take({ source: 's', listing: listing('2', 'b', 'c'), pickup: Option.none(), tag: Option.none(), *classify({ event: e }) { return e.key === 'c' ? yield* Effect.fail(new WatchStoreError({ reason: 'cut off', imageRefusal: Option.none() })) : 'queued'; }, at: 2 }))).toBe(true);
  expect(keysOf(store)).toEqual(['a']);
  expect(run(() => store.cursorOf('s'))).toEqual(Option.some('1'));
});

test('why something was first found stands, whatever a later listing says', () => {
  const { store } = setUp();
  for (const found of ['before', 'agent'] as const) {
    run(() => store.take({ source: 's', listing: listing('1', found), pickup: Option.none(), tag: Option.none(), *classify() { return found; }, at: 1 }));
    expect(take(store, listing('2', found), 2)).toEqual([]);
    expect(run(() => store.isQueued(found))).toBe(false);
  }
  expect(keysOf(store)).toEqual([]);
});

test('what is delivered to a target is only what is queued there', () => {
  const { store } = setUp();
  run(() => store.take({ source: 's', listing: listing('1', 'a', 'was there before', 'an agent wrote it'), pickup: Option.none(), tag: Option.none(), *classify({ event: e }) { return e.key === 'a' ? 'queued' : e.key === 'an agent wrote it' ? 'agent' : 'before'; }, at: 1 }));
  expect(keysOf(store)).toEqual(['a']);
});

test('a source failing is recorded from its first failure, once, until it is read again', () => {
  const { store, db } = setUp();
  const since = () => db.query('SELECT failing_since, failure FROM comment_sources').get();
  expect(run(() => store.listingFailed({ source, why: 'one', plain: 'one', at: 1 }))).toBe(true);
  expect(run(() => store.listingFailed({ source, why: 'two', plain: 'two', at: 2 }))).toBe(false);
  expect(since()).toEqual({ failing_since: 1, failure: 'two' });
  expect(run(() => store.cursorOf('s'))).toEqual(Option.none());
  take(store, listing('1'), 3);
  expect(since()).toEqual({ failing_since: NULL, failure: NULL });
  expect(run(() => store.listingFailed({ source, why: 'three', plain: 'three', at: 4 }))).toBe(true);
  expect(run(() => store.cursorOf('s'))).toEqual(Option.some('1'));
});

test('what is watched is kept with the read that found it, and outlives the store that kept it', () => {
  const { store, db, held } = setUp();
  expect(run(() => store.watched(source))).toMatchObject([{ name: NULL, readAt: NULL, failing: NULL, entries: [{ id: 't.1', name: NULL, readAt: NULL, missing: NULL }] }]);
  take(store, listing('1'), 10);
  run(() => store.listingFailed({ source, why: 'HTTP 500', plain: 'it is at fault', at: 20 }));
  run(() => store.listingFailed({ source, why: 'HTTP 500', plain: 'it is at fault', at: 30 }));
  const again = openStore(db, held);
  expect(run(() => again.watched(source))).toMatchObject([{ name: 'A Doc', readAt: 10, failing: { since: 20, reason: 'it is at fault' }, entries: [{ name: 'A tab', readAt: 10, missing: NULL }] }]);
  take(again, listing('2'), 40);
  expect(run(() => again.watched(source))).toMatchObject([{ readAt: 40, failing: NULL }]);
});

test('each target has its own, and one delivery of what it has not been told', () => {
  const { store } = setUp();
  take(store, listing('1', event('a'), event('b', B), event('c')));
  const toDeliver = run(() => store.toDeliver());
  const a = Option.getOrThrow(EffectArray.get(toDeliver, 0));
  const b = Option.getOrThrow(EffectArray.get(toDeliver, 1));
  expect(run(() => store.undelivered(a)).map((u) => u.event.key)).toEqual(['a', 'c']);
  expect(run(() => store.undelivered(b)).map((u) => u.event.key)).toEqual(['b']);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a', 'c'], sentBack: [], message: 'words', at: 2 }));
  expect(run(() => store.undelivered(a))).toEqual([]);
  expect(run(() => store.untold(a))).toEqual(Option.some(delivery));
  take(store, listing('2', event('d')), 3);
  expect(run(() => store.undelivered(a)).map((u) => u.event.key)).toEqual(['d']);
  run(() => store.recordTold({ id: delivery.id, at: 4 }));
  expect(run(() => store.untold(a))).toEqual(Option.none());
  expect(run(() => store.toDeliver())).toEqual([b, a]);
});

test('an event is in one delivery: preparing it again is refused, with nothing else in it taken', () => {
  const { store } = setUp();
  take(store, listing('1', 'a', 'b'));
  run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'x', at: 2 }));
  expect(fails(() => store.prepare({ queue: Option.none(), target: A, events: ['b', 'a'], sentBack: [], message: 'y', at: 3 }))).toBe(true);
  expect(run(() => store.undelivered(Option.getOrThrow(EffectArray.head(run(() => store.toDeliver()))))).map((u) => u.event.key)).toEqual(['b']);
});

test('a prepare that loses its race leaves no words of its own behind; the delivery it lost to keeps its own', () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a', 'b'));
  run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'x', at: 2 }));
  expect(fails(() => store.prepare({ queue: Option.none(), target: A, events: ['b', 'a'], sentBack: [], message: 'y', at: 3 }))).toBe(true);
  expect([...files.keys()].filter((name) => name.startsWith('delivery-')).map((name) => files.get(name))).toEqual(['x']);
  // The same again loses too, and the words of the one it is keep.
  expect(fails(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'x', at: 4 }))).toBe(true);
  expect([...files.keys()].filter((name) => name.startsWith('delivery-')).map((name) => files.get(name))).toEqual(['x']);
});

test('an approval whose acknowledgement was refused is not delivered, and its target has nothing waiting', () => {
  const { store } = setUp();
  take(store, listing('1', { ...event('approved'), kind: 'plan approved' }, { ...event('approved too'), kind: 'plan approved' }));
  const refused = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'approved', purpose: 'acknowledgement', text: 'ack', at: 2 }));
  run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'approved too', purpose: 'acknowledgement', text: 'ack', at: 2 }));
  run(() => store.recordRefused({ id: refused, why: 'the plan is gone' }));
  expect(keysOf(store)).toEqual(['approved too']);
  run(() => store.prepare({ queue: Option.none(), target: A, events: ['approved too'], sentBack: [], message: 'x', at: 3 }));
  run(() => store.recordTold({ id: Option.getOrThrow(run(() => store.untold(Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())))))).id, at: 4 }));
  expect(run(() => store.toDeliver())).toEqual([]);
});

test("an event is answered once a reply to it is posted: another's reply or an acknowledgement is not", () => {
  const { store } = setUp();
  take(store, listing('1', 'a', 'b', { ...event('c'), kind: 'plan approved' }));
  const reply = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'words', at: 2 }));
  expect(run(() => store.isAnswered('a'))).toBe(false);
  run(() => store.recordPosted({ id: reply, post: 'p1', url: 'u', at: 3 }));
  const ack = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'c', purpose: 'acknowledgement', text: 'ack', at: 3 }));
  run(() => store.recordPosted({ id: ack, post: 'p2', url: 'u', at: 3 }));
  expect(['a', 'b', 'c'].map((key) => run(() => store.isAnswered(key)))).toEqual([true, false, false]);
  const done = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'c', purpose: 'reply', text: 'done', at: 4 }));
  run(() => store.recordPosted({ id: done, post: 'p3', url: 'u', at: 4 }));
  expect(run(() => store.isAnswered('c'))).toBe(true);
});

test('a conversation stands rejected from a 👎 until they write there again; another conversation does not', () => {
  const { store } = setUp();
  const at = (key: string, ref: string, kind: SourceEvent['kind'] = 'comment'): SourceEvent => ({ ...event(key), ref, kind });
  take(store, listing('1', at('asked', 'here'), at('elsewhere', 'there'), at('rejected', 'here', 'plan rejected')));
  expect(['asked', 'rejected', 'elsewhere'].map((key) => run(() => store.standsRejected(key)))).toEqual([true, true, false]);
  take(store, listing('2', at('asked again', 'here')), 2);
  expect(['asked', 'rejected', 'asked again'].map((key) => run(() => store.standsRejected(key)))).toEqual([false, false, false]);
});

test('only what is queued takes a post: what was there before, or an agent wrote, has none to give', () => {
  const { store } = setUp();
  run(() => store.take({ source: 's', listing: listing('1', 'a', 'b'), pickup: Option.none(), tag: Option.none(), *classify({ event: e }) { return e.key === 'a' ? 'before' : 'agent'; }, at: 1 }));
  for (const key of ['a', 'b', 'nothing']) expect(fails(() => store.addPost({ ...ADD_POST_DEFAULTS, key, purpose: 'reply', text: 'x', at: 2 }))).toBe(true);
});

test('the same words are one post however often they are handed over; a message gets one answer, one plan and one addendum', () => {
  const { store } = setUp();
  const pending = 'https://example.invalid/plan';
  take(store, listing('1', { ...event('a'), discordPlan: pending }, 'b', { ...event('liked'), kind: 'reaction' }));
  const add = (key: string, text: string, purpose: 'reply' | 'acknowledgement' = 'reply') => run(() => store.addPost({ ...ADD_POST_DEFAULTS, key, purpose, text, at: 2 }));
  /** Why other words of a kind the message has are not kept; none where they are. */
  const refusal = (key: string, text: string): Option.Option<string> => {
    const kept = Effect.runSync(Effect.result(Effect.gen(() => store.addPost({ ...ADD_POST_DEFAULTS, key, purpose: 'reply', text, at: 2 }))));
    return Result.isFailure(kept) && kept.failure._tag === 'ReplyKindTaken' ? Option.some(kept.failure.plain) : Option.none();
  };
  const answer = add('a', 'x');
  const plan = add('a', '🤖: **Plan**\n- I will rename it.');
  const addendum = add('a', `🤖: - For [this plan](${pending}), I will rename it to y.`);
  expect([add('a', 'x'), add('a', '🤖: **Plan**\n- I will rename it.'), add('a', `🤖: - For [this plan](${pending}), I will rename it to y.`)]).toEqual([answer, plan, addendum]);
  expect(new Set([answer, plan, addendum, add('b', 'x')]).size).toBe(4);
  expect(refusal('a', 'y')).toEqual(Option.some('this comment already has an answer waiting to be posted'));
  expect(refusal('a', '🤖: **Plan**\n- I will remove it.')).toEqual(Option.some('this comment already has a plan waiting to be posted'));
  // An addendum stays one, under a **Plan** line too.
  expect(refusal('a', `🤖: **Plan**\n- For [this plan](${pending}), I will rename it to z.`)).toEqual(Option.some('this comment already has an addendum waiting to be posted'));
  run(() => store.recordPosted({ id: answer, post: 'p1', url: 'https://example.invalid/answer', at: 3 }));
  expect(refusal('a', 'y')).toEqual(Option.some('this comment already has an answer at https://example.invalid/answer'));
  // Another plan's opening, or one where the message had no pending plan, adds to nothing: it is an answer.
  expect(refusal('a', '🤖: - For [this plan](https://example.invalid/another), I will rename it.')).toEqual(Option.some('this comment already has an answer at https://example.invalid/answer'));
  expect(refusal('b', `🤖: - For [this plan](${pending}), I will rename it.`)).toEqual(Option.some('this comment already has an answer waiting to be posted'));
  // A like gets one reply of any kind.
  const liked = add('liked', 'thanks');
  expect(refusal('liked', '🤖: **Plan**\n- I will rename it.')).toEqual(Option.some('this comment already has a reply waiting to be posted'));
  expect(add('liked', 'thanks')).toBe(liked);
  expect(add('a', 'one', 'acknowledgement')).toBe(add('a', 'another', 'acknowledgement'));
  expect(run(() => store.toPost(10))).toEqual([plan, addendum, add('b', 'x'), liked]);
});

test('reply kinds kept by 0.31.3 to 0.31.8 move whole into a table that allows an addendum, once', () => {
  const { store, db, held } = setUp();
  const pending = 'https://example.invalid/plan';
  take(store, listing('1', { ...event('a'), discordPlan: pending }));
  const answer = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'an answer', at: 2 }));
  const plan = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- I will rename it.', at: 2 }));
  // As 0.31.8 left it: a kind is an answer or a plan.
  db.run('DROP TABLE comment_reply_kinds');
  db.run(`CREATE TABLE comment_reply_kinds (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), kind TEXT NOT NULL CHECK (kind IN ('answer', 'plan'))
  )`);
  db.query('INSERT INTO comment_reply_kinds (id, kind) VALUES (?, ?)').run(answer, 'answer');
  db.query('INSERT INTO comment_reply_kinds (id, kind) VALUES (?, ?)').run(plan, 'plan');
  expect(() => db.query('INSERT INTO comment_reply_kinds (id, kind) VALUES (?, ?)').run('another', 'addendum')).toThrow('CHECK constraint failed');
  const kinds = () => db.query('SELECT id, kind FROM comment_reply_kinds ORDER BY rowid').all();

  beforeMigrations(db);
  const reopened = openStore(db, held);
  expect(kinds()).toEqual([{ id: answer, kind: 'answer' }, { id: plan, kind: 'plan' }]);
  const addendum = run(() => reopened.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: `🤖: - For [this plan](${pending}), I propose seconds.`, at: 3 }));
  expect(kinds()).toEqual([{ id: answer, kind: 'answer' }, { id: plan, kind: 'plan' }, { id: addendum, kind: 'addendum' }]);
  // Opening it again changes nothing.
  openStore(db, held);
  expect(kinds()).toHaveLength(3);
});

test('a post tried a moment ago is not one to make, until its conversation is sure to show it or the service said it would not', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'x', at: 100 }));
  expect(run(() => store.toPost(100))).toEqual([id]);
  run(() => store.recordPosting({ id, thereBefore: ['p0'], at: 100 }));
  expect([run(() => store.toPost(159)), run(() => store.post({ id, now: 159 })).mayHaveJustLanded]).toEqual([[], true]);
  expect([run(() => store.toPost(160)), run(() => store.post({ id, now: 160 })).mayHaveJustLanded]).toEqual([[id], false]);
  // What was there before its first try stands through every other.
  run(() => store.recordPosting({ id, thereBefore: ['p0', 'p1'], at: 200 }));
  expect(run(() => store.post({ id, now: 300 })).thereBefore).toEqual(Option.some(['p0']));
  run(() => store.recordNotPosted(id));
  expect(run(() => store.toPost(201))).toEqual([id]);
  expect(run(() => store.post({ id, now: 201 })).thereBefore).toEqual(Option.none());
});

test('a post is recorded once, a refused one is not made, and an acknowledgement is never one to make', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'x', at: 2 }));
  run(() => store.recordPosted({ id, post: 'p1', url: 'u', at: 3 }));
  run(() => store.recordPosted({ id, post: 'p2', url: 'u', at: 4 }));
  expect(run(() => store.post({ id, now: 5 })).posted).toEqual(Option.some({ post: 'p1', url: 'u' }));
  expect([run(() => store.postedHere({ source: 's', post: 'p1' })), run(() => store.postedHere({ source: 's', post: 'p2' })), run(() => store.postedHere({ source: 'another', post: 'p1' }))]).toEqual([true, false, false]);
  const refused = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- y', at: 6 }));
  run(() => store.recordRefused({ id: refused, why: 'no' }));
  expect([run(() => store.post({ id: refused, now: 7 })).refused, run(() => store.toPost(1000))]).toEqual([Option.some('no'), []]);
  run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'acknowledgement', text: 'z', at: 8 }));
  expect(run(() => store.toPost(1000))).toEqual([]);
});

test('words are kept only while they wait: none in the database, and none in a file once they are told or posted', () => {
  const { store, db, files } = setUp();
  take(store, listing('1', 'a'));
  const target = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'the words of a message', at: 2 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'the words of a reply', at: 3 }));
  expect(files.size).toBe(3);
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as ReadonlyArray<{ name: string }>) expect(JSON.stringify(db.query(`SELECT * FROM ${name}`).all())).not.toContain('the words of');
  run(() => store.recordTold({ id: delivery.id, at: 4 }));
  run(() => store.recordPosted({ id, post: 'p1', url: 'u', at: 5 }));
  expect([...files.keys()]).toEqual([]);
  expect(run(() => store.untold(target))).toEqual(Option.none());
  // The same words handed over again find what was posted, with nothing kept of them.
  expect(run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'the words of a reply', at: 6 }))).toBe(id);
  expect([...files.keys()]).toEqual([]);
});

test("a reply sent back leaves the posts to make, waits for its target's next delivery with its words and why, and its words go once that is told", () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a'));
  const told = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'm', at: 2 }));
  run(() => store.recordTold({ id: told.id, at: 3 }));
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: a draft', at: 4 }));
  run(() => store.recordStyle({ id, style: { verdict: 'sent back', reasons: ['too long'] }, at: 5 }));
  expect(run(() => store.toPost(1000))).toEqual([]);
  expect(run(() => store.post({ id, now: 6 }))).toMatchObject({ text: '', style: Option.some({ verdict: 'sent back', reasons: ['too long'] }), refused: Option.none() });
  expect(run(() => store.sentBackCount(id))).toBe(1);
  const target = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  expect(run(() => store.sentBack(target))).toMatchObject([{ post: id, event: { key: 'a' }, draft: '🤖: a draft', reasons: ['too long'] }]);
  const delivery = run(() => store.prepare({ queue: Option.none(), target: A, events: [], sentBack: [id], message: 'sent back', at: 6 }));
  expect(run(() => store.sentBack(target))).toEqual([]);
  // In one delivery, it is in no other.
  expect(fails(() => store.prepare({ queue: Option.none(), target: A, events: [], sentBack: [id], message: 'again', at: 7 }))).toBe(true);
  run(() => store.recordTold({ id: delivery.id, at: 8 }));
  expect([...files.keys()]).toEqual(['event-a.json']);
  expect(run(() => store.toDeliver())).toEqual([]);
});

test('a style refusal leaves the comment unanswered until a reply is posted', () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a'));
  const passes = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'passes', at: 2 }));
  run(() => store.recordStyle({ id: passes, style: { verdict: 'passes', reasons: [] }, at: 3 }));
  expect(run(() => store.toPost(1000))).toEqual([passes]);
  expect(run(() => store.post({ id: passes, now: 4 }))).toMatchObject({ text: 'passes', style: Option.some({ verdict: 'passes', reasons: [] }) });
  expect(run(() => store.isAnswered('a'))).toBe(false);
  const fails3 = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- fails', at: 5 }));
  run(() => store.recordStyle({ id: fails3, style: { verdict: 'not posted', reasons: ['sent back twice', 'too long'] }, at: 6 }));
  expect(run(() => store.post({ id: fails3, now: 7 }))).toMatchObject({ refused: Option.some('sent back twice; too long'), style: Option.some({ verdict: 'not posted' }) });
  expect(run(() => store.isAnswered('a'))).toBe(false);
  expect(run(() => store.sentBackCount(fails3))).toBe(0);
  expect([...files.keys()].filter((name) => name.startsWith('post-'))).toEqual([`post-${passes}.md`]);
  // A verdict, once recorded, stands.
  run(() => store.recordStyle({ id: passes, style: { verdict: 'sent back', reasons: ['x'] }, at: 8 }));
  expect(run(() => store.post({ id: passes, now: 9 })).style).toEqual(Option.some({ verdict: 'passes', reasons: [] }));
  run(() => store.recordPosted({ id: passes, post: 'reply', url: 'u', at: 10 }));
  expect(run(() => store.isAnswered('a'))).toBe(true);
});

test('titles kept in the Discord tables of 0.29.2 to 0.31.3 move whole into the tables every source shares, once', () => {
  const { store, db, held } = setUp();
  const discord = (key: string, post: string, thread: string): SourceEvent => ({ ...event(key, B), post, ref: JSON.stringify({ channel: 'C', message: post, thread }) });
  run(() => store.take({ source: 'discord', listing: { cursor: '1', events: [discord('starter', 'T1', 'T1'), discord('later', 'M2', 'T1'), discord('older', 'T2', 'T2')].map((e) => ({ event: e, before: false, reopens: false, conversation: e.post })), settles: [], threads: [], watched: [], notes: [] }, pickup: Option.none(), classify: queued, tag: Option.none(), at: 1 }));
  const posted = (key: string, text: string, post: string) => {
    const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key, purpose: 'reply', text, at: 2 }));
    run(() => store.recordPosted({ id, post, url: `https://example.invalid/${post}`, at: 3 }));
    return id;
  };
  const first = posted('starter', '🤖: - The starter answer.', 'R1');
  const second = posted('later', '🤖: - The later answer.', 'R2');
  const draft = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'older', purpose: 'reply', text: '🤖: - A draft with a long title.', at: 2 }));
  // As 0.31.3 left them: the bot renamed T1 once, T2 still has its starter name, one title is pending and one was too long.
  const legacy = (thread: string, name: string) => keyOf({ of: thread, id: name });
  for (const table of ['comment_title_overflows', 'comment_conversation_titles', 'comment_title_suggestions', 'comment_titles_given']) db.run(`DROP TABLE ${table}`);
  db.run('CREATE TABLE discord_overlong_titles (post_id TEXT PRIMARY KEY REFERENCES comment_posts (id), words INTEGER NOT NULL)');
  db.run(`CREATE TABLE discord_thread_origins (key TEXT PRIMARY KEY REFERENCES comments (key), thread TEXT NOT NULL, parent TEXT NOT NULL,
    guild TEXT NOT NULL, bot TEXT NOT NULL, name_hash TEXT NOT NULL)`);
  db.run(`CREATE TABLE discord_title_suggestions (id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES comment_posts (id), attempt INTEGER NOT NULL,
    suggestion TEXT NOT NULL, finished_at REAL, outcome TEXT, UNIQUE (post_id, attempt))`);
  db.run('CREATE TABLE discord_bot_titles (thread TEXT PRIMARY KEY, name_hash TEXT NOT NULL)');
  db.query('INSERT INTO discord_overlong_titles VALUES (?, ?)').run(draft, 5);
  db.query('INSERT INTO discord_thread_origins VALUES (?, ?, ?, ?, ?, ?)').run('starter', 'T1', 'C', 'G', 'B', legacy('T1', 'Can we show'));
  db.query('INSERT INTO discord_thread_origins VALUES (?, ?, ?, ?, ?, ?)').run('later', 'T1', 'C', 'G', 'B', legacy('T1', 'Reply timing'));
  db.query('INSERT INTO discord_thread_origins VALUES (?, ?, ?, ?, ?, ?)').run('older', 'T2', 'C', 'G', 'B', legacy('T2', 'Old name'));
  db.query('INSERT INTO discord_title_suggestions VALUES (?, ?, ?, ?, ?, ?)').run('renamed-once', first, 0, '', 4, 'renamed');
  db.query('INSERT INTO discord_title_suggestions VALUES (?, ?, ?, ?, ?, ?)').run('still-pending', second, 0, 'Read time', NULL, NULL);
  db.query('INSERT INTO discord_bot_titles VALUES (?, ?)').run('T1', legacy('T1', 'Reply timing'));
  const before = {
    suggestions: db.query('SELECT id, post_id, attempt, suggestion, finished_at, outcome FROM discord_title_suggestions ORDER BY rowid').all(),
    overflows: db.query('SELECT post_id, words FROM discord_overlong_titles').all(),
  };

  beforeMigrations(db);
  const reopened = openStore(db, held);
  const all = (sql: string) => db.query(sql).all();
  expect(all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'discord%' ORDER BY name")).toEqual([{ name: 'discord_attempts' }]);
  expect(all('SELECT id, post_id, attempt, suggestion, finished_at, outcome FROM comment_title_suggestions ORDER BY rowid')).toEqual(before.suggestions);
  expect(all('SELECT post_id, words FROM comment_title_overflows')).toEqual(before.overflows);
  expect(all('SELECT key, conversation, title_key FROM comment_conversation_titles ORDER BY key')).toEqual([
    { key: 'later', conversation: 'T1', title_key: titleKey({ conversation: 'T1', title: 'Reply timing' }) },
    { key: 'older', conversation: 'T2', title_key: titleKey({ conversation: 'T2', title: 'Old name' }) },
    { key: 'starter', conversation: 'T1', title_key: titleKey({ conversation: 'T1', title: 'Can we show' }) },
  ]);
  // T1 keeps the bot's rename. T2, from before 0.31.1, is credited with the name its thread was started with.
  expect(all('SELECT source, conversation, title_key FROM comment_titles_given ORDER BY conversation')).toEqual([
    { source: 'discord', conversation: 'T1', title_key: titleKey({ conversation: 'T1', title: 'Reply timing' }) },
    { source: 'discord', conversation: 'T2', title_key: titleKey({ conversation: 'T2', title: 'Old name' }) },
  ]);
  expect(run(() => reopened.titles.pending())).toEqual(['still-pending']);
  expect(run(() => reopened.titles.get('still-pending'))).toEqual(Option.some({
    source: 'discord', ref: JSON.stringify({ channel: 'C', message: 'M2', thread: 'T1' }), target: B, post: 'R2', claim: false, suggestion: 'Read time',
    maybeFound: Option.some({ conversation: 'T1', titleKey: titleKey({ conversation: 'T1', title: 'Reply timing' }) }),
  }));
  expect(run(() => reopened.post({ id: draft, now: 5 }))).toMatchObject({ overlongTitleWords: Option.some(5) });
  // Opening it again changes nothing.
  openStore(db, held);
  expect(all('SELECT id FROM comment_title_suggestions ORDER BY rowid')).toEqual([{ id: 'renamed-once' }, { id: 'still-pending' }]);
  expect(run(() => reopened.titles.pending())).toEqual(['still-pending']);
});

// ---------------------------------------------------------------------------------- updates on an approved plan's work

const PROJECT: Target = { kind: 'project', id: 'a-project' };
const HOUR = PROGRESS_EVERY_SECONDS;
const WINDOW = PROGRESS_REPORT_WITHIN_SECONDS;
const APPROVED_AT = 10;
const CLAIM_AT = 1000;
const UPDATE = '- Done: I added the progress table and its tests.\n- Remaining: CI is running on the branch now.';
const BLOCKED = [
  '- Done: I shipped 0.31.17 with the new footer.',
  '- Remaining: The date format is yours to choose, so the work stops here.',
  '- Which date format should the footer use?',
  '  - Keep ISO dates as they are now (recommended).',
  '  - Switch to the reader’s local format.',
].join('\n');
const ANSWER_LINE = "- Answer by replying with @clanker: a reply without the tag doesn't reach the agent.";
const VERIFIED = {
  words: `- Done in https://github.com/example/project/commit/${'a'.repeat(40)}. I changed it.\n- The [checks](https://github.com/example/project/actions/runs/1) passed.`,
  commit: `https://github.com/example/project/commit/${'a'.repeat(40)}`, evidence: 'https://github.com/example/project/actions/runs/1',
};

/** A plan approved on Discord at `APPROVED_AT` and handed to its owning parent: what a worker's reports are for. */
const approvedPlan = () => {
  const up = setUp();
  const approval: SourceEvent = { ...event('p', PROJECT), kind: 'plan approved' };
  run(() => up.store.take({ source: 'discord', listing: listing('1', approval), pickup: Option.none(), classify: queued, tag: Option.none(), at: APPROVED_AT }));
  const delivery = run(() => up.store.prepare({ queue: Option.none(), target: PROJECT, events: ['p'], sentBack: [], message: 'the approval', at: APPROVED_AT }));
  run(() => up.store.recordTold({ id: delivery.id, at: APPROVED_AT }));
  return up;
};
/** What the owning parent reports of attempt `attempt`'s worker in `run`: its state, and the update or result it gives. */
const workerIs = (state: Worker['state'], input: {
  readonly attempt?: number; readonly run?: string; readonly progress?: string; readonly blocked?: string; readonly verified?: WorkerReport['verified'];
} = {}): WorkerReport => {
  const attempt = Option.getOrElse(Option.fromUndefinedOr(input.attempt), () => 1);
  const maybeProgress = Option.fromUndefinedOr(input.progress);
  const maybeBlocked = Option.fromUndefinedOr(input.blocked);
  const maybeVerified = Option.fromUndefinedOr(input.verified);
  return {
    worker: { attempt, owner: 'owner', task: `task-${attempt}`, node: 'node', provider: 'provider', thread: 'worker-thread', run: Option.getOrElse(Option.fromUndefinedOr(input.run), () => `run-${attempt}`), state },
    firstRun: `run-${attempt}`,
    ...(Option.isSome(maybeProgress) ? { progress: maybeProgress.value } : {}),
    ...(Option.isSome(maybeBlocked) ? { blocked: maybeBlocked.value } : {}),
    ...(Option.isSome(maybeVerified) ? { verified: maybeVerified.value } : {}),
  };
};
const report = (store: SqliteCommentStore, worker: WorkerReport, at: number) => run(() => store.reportWorker({ key: 'p', report: worker, tag: 'clanker', at }));
const idOf = (reported: { readonly id: string } | { readonly refused: string } | { readonly waiting: string }) => {
  if (!('id' in reported)) throw new Error(`no post: ${JSON.stringify(reported)}`);
  return reported.id;
};
/** The plan's Claim at `CLAIM_AT`, its acknowledgement posted. */
const claimed = (store: SqliteCommentStore) => {
  const start = idOf(report(store, workerIs('running'), CLAIM_AT));
  run(() => store.recordPosted({ id: start, post: 'start', url: 'https://example.invalid/start', at: CLAIM_AT }));
};
const dueAt = (store: SqliteCommentStore, now: number) => run(() => store.progress.pending(now));

test.each([
  { kind: 'progress', draft: workerIs('running', { progress: UPDATE }) },
  { kind: 'blocked', draft: workerIs('completed', { blocked: BLOCKED }) },
  { kind: 'verified', draft: workerIs('completed', { verified: VERIFIED }) },
])('a worker can resubmit the same $kind words with a missing model fixed', ({ draft }) => {
  const { store } = approvedPlan();
  claimed(store);
  const at = CLAIM_AT + HOUR;
  if (draft.progress) Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: at })));
  const first = idOf(report(store, { ...draft, statedModel: Option.none() }, at + 1));
  expect(run(() => store.post({ id: first, now: at + 1 }))).toMatchObject({ missingModel: true, fixed: Option.none() });
  run(() => store.recordStyle({ id: first, style: { verdict: 'sent back', reasons: ['no model'] }, at: at + 2 }));
  const corrected = idOf(report(store, { ...draft, statedModel: Option.some('gpt-6.3-astra') }, at + 3));
  expect(corrected).not.toBe(first);
  expect(run(() => store.post({ id: corrected, now: at + 3 }))).toMatchObject({ missingModel: false, fixed: Option.none() });
  expect(run(() => store.toPost(at + 3))).toEqual([corrected]);
});

test("a plan's check-in is asked for an hour after its worker turn starts, then an hour after each one, its parent's bullets or that it gave no update", () => {
  const { store, files } = approvedPlan();
  claimed(store);
  expect(dueAt(store, CLAIM_AT + HOUR - 1)).toEqual([]);
  expect(dueAt(store, CLAIM_AT + HOUR)).toEqual(['p']);
  expect(run(() => store.progress.due({ key: 'p', now: CLAIM_AT + HOUR }))).toEqual(Option.some({ due: 'ask', attempt: 1 }));
  const asked = Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: CLAIM_AT + HOUR })));
  expect(run(() => store.askForProgress({ key: 'p', now: CLAIM_AT + HOUR }))).toEqual(Option.none());
  // The request is a delivery of its own for the plan's target, telling the owning parent what to report.
  expect(asked.target).toBe(targetKey(PROJECT));
  expect(run(() => store.toDeliver())).toEqual([targetKey(PROJECT)]);
  const request = Option.getOrThrow(run(() => store.untold(targetKey(PROJECT))));
  expect(request.id).toBe(asked.delivery);
  for (const words of ['owning topical thread owner', 'task_status for task-1', 't3_thread_read on worker-thread', 'skill-sync reply p <file>', '{"attempt":1,', '"- Done: "', '"- Remaining: "', 'at most 3 sentences in all', '"<N> hour check-in:"', 'report "blocked" instead', 'within 2 minutes']) {
    expect(request.message).toContain(words);
  }
  expect(dueAt(store, CLAIM_AT + HOUR + WINDOW - 1)).toEqual([]);
  // The parent's bullets are the hour's check-in, under its line, and a request answered is no delivery to tell any more.
  const reportedAt = CLAIM_AT + HOUR + 100;
  const update = idOf(report(store, workerIs('running', { progress: UPDATE }), reportedAt));
  expect(run(() => store.post({ id: update, now: reportedAt }))).toMatchObject({ purpose: 'progress', text: `🤖: 1 hour check-in:\n${UPDATE}`, refused: Option.none(), fixed: Option.none(), timed: true });
  expect([run(() => store.toDeliver()), files.has(`delivery-${asked.delivery}.md`)]).toEqual([[], false]);
  // Sent again, the same words give the same check-in, and other words none.
  expect(report(store, workerIs('running', { progress: UPDATE }), reportedAt + 1)).toEqual({ id: update });
  expect(report(store, workerIs('running', { progress: '- Done: The tests pass.\n- Remaining: The docs are next.' }), reportedAt + 1))
    .toEqual({ refused: "this hour's check-in is already waiting to be posted" });
  // The next hour counts from the check-in, not from the request.
  expect(dueAt(store, reportedAt + HOUR - 1)).toEqual([]);
  expect(dueAt(store, reportedAt + HOUR)).toEqual(['p']);
  // A worker turn waiting on one of its own requests still runs.
  expect(report(store, workerIs('waiting'), reportedAt + 2)).toEqual({ waiting: 'the worker is waiting without verified completion' });
  expect(dueAt(store, reportedAt + HOUR)).toEqual(['p']);
  // With no report within two minutes of the ask, the hour's check-in says so, in the line Alex worded.
  const second = Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: reportedAt + HOUR })));
  expect(run(() => store.fallBackProgress({ key: 'p', tag: 'clanker', now: reportedAt + HOUR + WINDOW - 1 }))).toEqual(Option.none());
  expect(dueAt(store, reportedAt + HOUR + WINDOW - 1)).toEqual([]);
  const fellBackAt = reportedAt + HOUR + WINDOW;
  expect(dueAt(store, fellBackAt)).toEqual(['p']);
  expect(run(() => store.progress.due({ key: 'p', now: fellBackAt }))).toEqual(Option.some({ due: 'fall back', attempt: 1 }));
  const fallback = Option.getOrThrow(run(() => store.fallBackProgress({ key: 'p', tag: 'clanker', now: fellBackAt })));
  expect(run(() => store.fallBackProgress({ key: 'p', tag: 'clanker', now: fellBackAt }))).toEqual(Option.none());
  // Asked two hours and 100 seconds after the turn started: its 2 hour check-in.
  expect(run(() => store.post({ id: fallback, now: fellBackAt }))).toMatchObject({ purpose: 'progress', text: "🤖: 2 hour check-in: (@clanker didn't give an update)" });
  // The request it closed is told no more, and a report after its two minutes is refused.
  expect([run(() => store.toDeliver()), files.has(`delivery-${second.delivery}.md`)]).toEqual([[], false]);
  expect(report(store, workerIs('running', { progress: UPDATE }), fellBackAt + 1)).toEqual({ refused: expect.stringContaining("this hour's check-in says you gave no update, waiting to be posted") });
  expect(dueAt(store, fellBackAt + HOUR - 1)).toEqual([]);
  expect(dueAt(store, fellBackAt + HOUR)).toEqual(['p']);
});

test('the Done ends the check-ins: none is asked for, kept or posted after it, one posted before it stays, and no Blocked post follows it', () => {
  const { store } = approvedPlan();
  claimed(store);
  // A check-in reported and posted, then an hour with no report, whose check-in is kept and not posted yet.
  const firstAt = CLAIM_AT + HOUR;
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: firstAt })));
  const posted = idOf(report(store, workerIs('running', { progress: UPDATE }), firstAt + 1));
  run(() => store.recordPosted({ id: posted, post: 'update', url: 'https://example.invalid/update', at: firstAt + 2 }));
  const secondAt = firstAt + 1 + HOUR;
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: secondAt })));
  const fallback = Option.getOrThrow(run(() => store.fallBackProgress({ key: 'p', tag: 'clanker', now: secondAt + WINDOW })));
  // A third request is open when the work ends, and would say the parent gave no update at the end of its two minutes.
  const thirdAt = secondAt + WINDOW + HOUR;
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: thirdAt })));
  expect(run(() => store.progress.due({ key: 'p', now: thirdAt + WINDOW }))).toEqual(Option.some({ due: 'fall back', attempt: 1 }));
  const ended = thirdAt + 1;
  const done = idOf(report(store, workerIs('completed', { verified: VERIFIED }), ended));
  // Nothing is due any more, however long passes, and nothing can be kept.
  for (const now of [ended + WINDOW, ended + 10 * HOUR]) {
    expect(dueAt(store, now)).toEqual([]);
    expect(run(() => store.askForProgress({ key: 'p', now }))).toEqual(Option.none());
    expect(run(() => store.fallBackProgress({ key: 'p', tag: 'clanker', now }))).toEqual(Option.none());
  }
  expect(report(store, workerIs('running', { progress: UPDATE }), ended + 1)).toEqual({ refused: 'this attempt already ended' });
  expect(report(store, workerIs('running', { run: 'run-2' }), ended + 1)).toEqual({ refused: 'this attempt already ended' });
  expect(report(store, workerIs('completed', { blocked: BLOCKED }), ended + 1)).toEqual({ refused: 'this plan has its Done already' });
  // The check-in not posted when the work ended never is; the one posted before it stays posted.
  expect(run(() => store.post({ id: fallback, now: ended + 1 })).refused).toEqual(Option.some('the worker turn ended before this check-in was posted'));
  expect(run(() => store.post({ id: posted, now: ended + 1 }))).toMatchObject({ refused: Option.none(), posted: Option.some({ post: 'update', url: 'https://example.invalid/update' }) });
  expect(run(() => store.toPost(ended + 10 * HOUR))).toEqual([done]);
  expect(run(() => store.toDeliver())).toEqual([]);
});

test("a Blocked post ends the worker's turn and is no Done; a later run in the same child reopens the attempt, and its check-ins count from that turn's start", () => {
  const { store, db } = approvedPlan();
  claimed(store);
  // An hour's check-in is kept and not posted, and the next hour's request is open, when the turn ends.
  const askedAt = CLAIM_AT + HOUR;
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: askedAt })));
  const unposted = idOf(report(store, workerIs('running', { progress: UPDATE }), askedAt + 1));
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: askedAt + 1 + HOUR })));
  const blockedAt = askedAt + 1 + HOUR + 10;
  const blocked = idOf(report(store, workerIs('completed', { blocked: BLOCKED }), blockedAt));
  expect(run(() => store.post({ id: blocked, now: blockedAt }))).toMatchObject({
    purpose: 'progress', text: `🤖: **Blocked**\n${BLOCKED}\n${ANSWER_LINE}`, refused: Option.none(), fixed: Option.none(), timed: true,
  });
  // The check-in not posted when the turn ended never is; the Blocked post is, and the request open then is closed.
  expect(run(() => store.post({ id: unposted, now: blockedAt })).refused).toEqual(Option.some('the worker turn ended before this check-in was posted'));
  expect(run(() => store.toPost(blockedAt))).toEqual([blocked]);
  expect(run(() => store.toDeliver())).toEqual([]);
  expect(run(() => store.fallBackProgress({ key: 'p', tag: 'clanker', now: blockedAt + WINDOW }))).toEqual(Option.none());
  // It is no Done: nothing is complete, the plan stays unanswered, and no check-in is asked while no turn runs.
  expect(db.query('SELECT * FROM comment_completions').all()).toEqual([]);
  expect(run(() => store.isAnswered('p'))).toBe(false);
  expect(dueAt(store, blockedAt + 10 * HOUR)).toEqual([]);
  // The same words again are its post; other words for the same turn are refused while it stands.
  expect(report(store, workerIs('completed', { blocked: BLOCKED }), blockedAt + 1)).toEqual({ id: blocked });
  expect(report(store, workerIs('completed', { blocked: BLOCKED.replace('stops here', 'waits') }), blockedAt + 1)).toEqual({ refused: "this turn's Blocked post is already waiting to be posted" });
  // The first run going on again is stale.
  expect(report(store, workerIs('running'), blockedAt + 2)).toEqual({ refused: 'this attempt already ended' });
  // The person's answer started run-2 in the same child: its report reopens the attempt, and the turn's hour counts from it.
  const answeredAt = blockedAt + 5 * HOUR;
  expect(report(store, workerIs('running', { run: 'run-2' }), answeredAt)).toHaveProperty('id');
  expect(db.query('SELECT run, state, claimed_at FROM discord_attempts').all()).toEqual([{ run: 'run-2', state: 'running', claimed_at: answeredAt }]);
  expect(dueAt(store, answeredAt + HOUR - 1)).toEqual([]);
  expect(dueAt(store, answeredAt + HOUR)).toEqual(['p']);
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: answeredAt + HOUR })));
  const checkIn = idOf(report(store, workerIs('running', { run: 'run-2', progress: UPDATE }), answeredAt + HOUR + 1));
  expect(run(() => store.post({ id: checkIn, now: answeredAt + HOUR + 1 })).text).toBe(`🤖: 1 hour check-in:\n${UPDATE}`);
  // A later run reported while the turn goes on keeps the turn's hour.
  expect(report(store, workerIs('running', { run: 'run-3' }), answeredAt + HOUR + 2)).toHaveProperty('id');
  expect(db.query('SELECT run, claimed_at FROM discord_attempts').all()).toEqual([{ run: 'run-3', claimed_at: answeredAt }]);
  // That turn may end Blocked again, in a post of its own for its own run.
  const again = idOf(report(store, workerIs('completed', { run: 'run-3', blocked: BLOCKED }), answeredAt + HOUR + 3));
  expect(again).not.toBe(blocked);
  expect(run(() => store.post({ id: again, now: answeredAt + HOUR + 3 })).text).toBe(`🤖: **Blocked**\n${BLOCKED}\n${ANSWER_LINE}`);
});

test('a Blocked report needs the Claim, and each Blocked post, as each check-in, has its own sends back', () => {
  const { store } = approvedPlan();
  expect(report(store, workerIs('completed', { blocked: BLOCKED }), CLAIM_AT - 1)).toEqual({ refused: 'report the running worker before its Blocked post' });
  claimed(store);
  const draft = idOf(report(store, workerIs('completed', { blocked: BLOCKED }), CLAIM_AT + 10));
  run(() => store.recordStyle({ id: draft, style: { verdict: 'sent back', reasons: ['Bullet 2: rewrite this fragment as a complete sentence'] }, at: CLAIM_AT + 11 }));
  expect(run(() => store.sentBackCount(draft))).toBe(1);
  const target = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  expect(run(() => store.sentBack(target))).toMatchObject([{ post: draft, update: Option.some('blocked'), reasons: ['Bullet 2: rewrite this fragment as a complete sentence'] }]);
  // The same words again are that draft; a redraft stands for the same turn in its place, and counts its send back.
  expect(report(store, workerIs('completed', { blocked: BLOCKED }), CLAIM_AT + 12)).toEqual({ id: draft });
  const words = BLOCKED.replace('The date format is yours to choose', 'You choose the date format');
  const redraft = idOf(report(store, workerIs('completed', { blocked: words }), CLAIM_AT + 20));
  expect(run(() => store.sentBackCount(redraft))).toBe(1);
  run(() => store.recordStyle({ id: redraft, style: { verdict: 'passes', reasons: [] }, at: CLAIM_AT + 21 }));
  run(() => store.recordPosted({ id: redraft, post: 'blocked', url: 'https://example.invalid/blocked', at: CLAIM_AT + 22 }));
  expect(report(store, workerIs('completed', { blocked: words.replace('stops here', 'waits') }), CLAIM_AT + 23)).toEqual({ refused: "this turn's Blocked post is already at https://example.invalid/blocked" });
  // The next turn's check-in has sends back of its own.
  const reopened = CLAIM_AT + 30;
  expect(report(store, workerIs('running', { run: 'run-2' }), reopened)).toHaveProperty('id');
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: reopened + HOUR })));
  const checkIn = idOf(report(store, workerIs('running', { run: 'run-2', progress: UPDATE }), reopened + HOUR + 1));
  expect(run(() => store.sentBackCount(checkIn))).toBe(0);
});

test('a check-in waits for the acknowledgement of its Claim to be posted, and answers nothing in the conversation', () => {
  const { store } = approvedPlan();
  const start = idOf(report(store, workerIs('running'), CLAIM_AT));
  run(() => store.askForProgress({ key: 'p', now: CLAIM_AT + HOUR }));
  const update = idOf(report(store, workerIs('running', { progress: UPDATE }), CLAIM_AT + HOUR + 1));
  expect(run(() => store.toPost(CLAIM_AT + 2 * HOUR))).toEqual([start]);
  run(() => store.recordPosted({ id: start, post: 'start', url: 'https://example.invalid/start', at: CLAIM_AT + HOUR + 2 }));
  expect(run(() => store.toPost(CLAIM_AT + 2 * HOUR))).toEqual([update]);
  run(() => store.recordPosted({ id: update, post: 'update', url: 'https://example.invalid/update', at: CLAIM_AT + HOUR + 3 }));
  expect(run(() => store.isAnswered('p'))).toBe(false);
});

test('no check-in is taken unasked, before the Claim, or for another request than the open one', () => {
  const { store } = approvedPlan();
  expect(report(store, workerIs('running', { progress: UPDATE }), CLAIM_AT - 1)).toEqual({ refused: 'report the running worker before its check-in' });
  claimed(store);
  expect(report(store, workerIs('running', { progress: UPDATE }), CLAIM_AT + 1)).toEqual({ refused: expect.stringContaining('no check-in is asked for now') });
  expect(run(() => store.toPost(CLAIM_AT + 2 * HOUR))).toEqual([]);
});

test('a check-in Check style sends back is redrafted for its hour, and the next hour has sends back of its own', () => {
  const { store } = approvedPlan();
  claimed(store);
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: CLAIM_AT + HOUR })));
  const draft = idOf(report(store, workerIs('running', { progress: UPDATE }), CLAIM_AT + HOUR + 10));
  run(() => store.recordStyle({ id: draft, style: { verdict: 'sent back', reasons: ['Bullet 1: rewrite this fragment as a complete sentence'] }, at: CLAIM_AT + HOUR + 13 }));
  expect(run(() => store.sentBackCount(draft))).toBe(1);
  const target = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  expect(run(() => store.sentBack(target))).toMatchObject([{ post: draft, update: Option.some('check-in'), reasons: ['Bullet 1: rewrite this fragment as a complete sentence'] }]);
  // The parent answered in time, so no check-in says it gave no update; its redraft stands for the same hour.
  expect(dueAt(store, CLAIM_AT + HOUR + WINDOW)).toEqual([]);
  const words = '- Done: I added the progress table, and its tests pass.\n- Remaining: CI is running on the branch now.';
  const redraft = idOf(report(store, workerIs('running', { progress: words }), CLAIM_AT + HOUR + 20));
  expect(run(() => store.post({ id: redraft, now: CLAIM_AT + HOUR + 20 }))).toMatchObject({ text: `🤖: 1 hour check-in:\n${words}`, refused: Option.none() });
  expect(report(store, workerIs('running', { progress: words }), CLAIM_AT + HOUR + 21)).toEqual({ id: redraft });
  expect(run(() => store.sentBackCount(redraft))).toBe(1);
  run(() => store.recordStyle({ id: redraft, style: { verdict: 'passes', reasons: [] }, at: CLAIM_AT + HOUR + 22 }));
  run(() => store.recordPosted({ id: redraft, post: 'redraft', url: 'https://example.invalid/redraft', at: CLAIM_AT + HOUR + 23 }));
  const nextAt = CLAIM_AT + HOUR + 20 + HOUR;
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: nextAt })));
  const next = idOf(report(store, workerIs('running', { progress: UPDATE }), nextAt + 1));
  expect(run(() => store.sentBackCount(next))).toBe(0);
});

test('the start message and a check-in for a parent that gave no update are the watch’s own words: neither judged nor timed', () => {
  const { store } = approvedPlan();
  const start = idOf(report(store, workerIs('running'), CLAIM_AT));
  expect(run(() => store.post({ id: start, now: CLAIM_AT }))).toMatchObject({ fixed: Option.some('fixed start message'), timed: false });
  run(() => store.askForProgress({ key: 'p', now: CLAIM_AT + HOUR }));
  const none = Option.getOrThrow(run(() => store.fallBackProgress({ key: 'p', tag: 'clanker', now: CLAIM_AT + HOUR + WINDOW })));
  expect(run(() => store.post({ id: none, now: CLAIM_AT + HOUR + WINDOW }))).toMatchObject({ fixed: Option.some('fixed check-in for a parent that gave no update'), timed: false });
  expect(run(() => store.replyTiming({ id: none, at: CLAIM_AT + HOUR + WINDOW + 1 }))).toEqual(Option.none());
});

test("a place no longer watched gets no more requests for that attempt, and a new attempt's Claim starts its hours again", () => {
  const { store } = approvedPlan();
  claimed(store);
  expect(dueAt(store, CLAIM_AT + HOUR)).toEqual(['p']);
  run(() => store.progress.stop({ key: 'p', attempt: 1, now: CLAIM_AT + HOUR }));
  run(() => store.progress.stop({ key: 'p', attempt: 1, now: CLAIM_AT + HOUR + 1 }));
  expect(dueAt(store, CLAIM_AT + 10 * HOUR)).toEqual([]);
  expect(report(store, workerIs('failed'), CLAIM_AT + 2 * HOUR)).toEqual({ waiting: 'recovery was queued for the owning thread' });
  const reclaimed = CLAIM_AT + 3 * HOUR;
  expect(report(store, workerIs('running', { attempt: 2 }), reclaimed)).toHaveProperty('id');
  expect(dueAt(store, reclaimed + HOUR - 1)).toEqual([]);
  expect(dueAt(store, reclaimed + HOUR)).toEqual(['p']);
  expect(run(() => store.progress.due({ key: 'p', now: reclaimed + HOUR }))).toEqual(Option.some({ due: 'ask', attempt: 2 }));
});

/** Makes the posts table again as 0.31.14 had it, its rows kept: a post is a reply, an acknowledgement or an edit. */
const postsAsBefore = (db: Database) => {
  db.transaction(() => {
    db.run('DROP VIEW comment_completions');
    db.run(`CREATE TABLE old_comment_posts (
      id TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES comments (key), purpose TEXT NOT NULL CHECK (purpose IN ('reply', 'acknowledgement', 'edit')), -- 'edit': a "Done in" from before 0.15.0, which edited the acknowledgement
      added_at REAL NOT NULL, posting_at REAL, there_before TEXT, posted_at REAL, posted_post TEXT, posted_url TEXT, refused TEXT
    )`);
    db.run('INSERT INTO old_comment_posts SELECT * FROM comment_posts ORDER BY rowid');
    db.run('DROP TABLE comment_posts');
    db.run('ALTER TABLE old_comment_posts RENAME TO comment_posts');
  })();
};

test.each([{ enforced: false }, { enforced: true }])('posts kept by 0.31.14 move whole into a table that allows an update on a plan’s work, with its index, view and trigger, once (foreign keys enforced: $enforced)', ({ enforced }) => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a'));
  const answer = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'an answer', at: 2 }));
  run(() => store.recordStyle({ id: answer, style: { verdict: 'passes', reasons: [] }, at: 3 }));
  const start = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'acknowledgement', text: 'started', at: 4 }));
  postsAsBefore(db);
  const keepUpdate = () => db.query("INSERT INTO comment_posts (id, key, purpose, added_at) VALUES ('u', 'a', 'progress', 5)").run();
  expect(keepUpdate).toThrow('CHECK constraint failed');
  upgrade(db, { foreignKeys: enforced });
  expect(db.query('SELECT id, purpose FROM comment_posts ORDER BY rowid').all()).toEqual([{ id: answer, purpose: 'reply' }, { id: start, purpose: 'acknowledgement' }]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (tbl_name = 'comment_posts' OR type = 'view') ORDER BY name").all()).toEqual([
    { name: 'comment_completions' }, { name: 'comment_posts' }, { name: 'comment_posts_by_key' }, { name: 'comment_posts_posted' }, { name: 'comment_run_answer' },
  ]);
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  keepUpdate();
  // Opening it again changes nothing.
  openStore(db, held);
  expect(db.query('SELECT id FROM comment_posts ORDER BY rowid').all()).toEqual([{ id: answer }, { id: start }, { id: 'u' }]);
});

/** Makes the comments table again as 0.31.35 had it, its rows kept: nothing found is a comment in a settled discussion. */
const commentsAsBefore = (db: Database) => {
  db.transaction(() => {
    db.run('DROP VIEW comment_completions');
    db.run(`CREATE TABLE old_comments (
      key TEXT PRIMARY KEY, source TEXT NOT NULL, found TEXT NOT NULL CHECK (found IN ('queued', 'before', 'agent')),
      kind TEXT NOT NULL, post TEXT NOT NULL, target_key TEXT NOT NULL, target TEXT NOT NULL, ref TEXT NOT NULL, url TEXT NOT NULL,
      opening TEXT, acknowledgement_line TEXT, found_at REAL NOT NULL, delivery TEXT
    )`);
    db.run('INSERT INTO old_comments SELECT * FROM comments ORDER BY rowid');
    db.run('DROP TABLE comments');
    db.run('ALTER TABLE old_comments RENAME TO comments');
  })();
};

test.each([{ enforced: false }, { enforced: true }])('comments kept by 0.31.35 move whole into a table that allows a comment in a settled discussion, with its indexes and view, once (foreign keys enforced: $enforced)', ({ enforced }) => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a', 'b'));
  const answer = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'an answer', at: 2 }));
  commentsAsBefore(db);
  const keepSettled = () => db.query("INSERT INTO comments (key, source, found, kind, post, target_key, target, ref, url, found_at) VALUES ('c', 's', 'settled', 'comment', 'p', 't', '{}', '{}', 'u', 3)").run();
  expect(keepSettled).toThrow('CHECK constraint failed');
  upgrade(db, { foreignKeys: enforced });
  expect(db.query('SELECT key, found FROM comments ORDER BY rowid').all()).toEqual([{ key: 'a', found: 'queued' }, { key: 'b', found: 'queued' }]);
  expect(db.query('SELECT id FROM comment_posts').all()).toEqual([{ id: answer }]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (tbl_name = 'comments' OR type = 'view') ORDER BY name").all()).toEqual([
    { name: 'comment_completions' }, { name: 'comments' }, { name: 'comments_latest_in_thread' }, { name: 'comments_undelivered' },
  ]);
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  keepSettled();
  // Opening it again changes nothing.
  openStore(db, held);
  expect(db.query('SELECT key FROM comments ORDER BY rowid').all()).toEqual([{ key: 'a' }, { key: 'b' }, { key: 'c' }]);
});

test('a delivered comment stays due through silence and restart, and a late answer cancels a prepared reminder', () => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'original', at: 1 }));
  run(() => store.recordTold({ id: original.id, at: 2 }));
  const pending = (now: number) => run(() => store.remindersDue(now, [source]));
  expect(pending(601)).toEqual([]);
  expect(run(() => store.remindersDue(602, [{ id: 'other', acceptsReminder: defaultAcceptsReminder }]))).toEqual([]);
  const ids = new Set([original.id]);
  for (let index = 1; index <= 5; index++) {
    const now = 2 + index * 600;
    expect(pending(now)).toEqual(['a']);
    const prompt = Option.getOrThrow(run(() => store.remind({ key: 'a', tag: Option.none(), sources: [source], now })));
    expect(ids.has(prompt.delivery)).toBeFalse();
    ids.add(prompt.delivery);
    expect(run(() => store.remind({ key: 'a', tag: Option.none(), sources: [source], now }))).toEqual(Option.none());
    expect(pending(now + 1200)).toEqual([]);
    const reopened = openStore(db, held);
    const before = Option.getOrThrow(run(() => reopened.untold(prompt.target)));
    expect(before.id).toBe(prompt.delivery);
    expect(before.message).toContain(original.id);
    expect(before.message).toContain('> the words of a');
    const notices = run(() => reopened.toPost(now));
    expect(notices).toHaveLength(index === 4 ? 1 : 0);
    if (index === 4) {
      const id = Option.getOrThrow(EffectArray.head(notices));
      expect(run(() => reopened.post({ id, now }))).toMatchObject({ purpose: 'delay', timed: false, fixed: Option.some('missing reply notice') });
      run(() => reopened.recordPosted({ id, post: 'notice', url: 'link', at: now }));
      expect(run(() => reopened.isAnswered('a'))).toBeFalse();
      expect(run(() => reopened.unansweredComments('s'))).toHaveLength(1);
    }
    expect(run(() => reopened.deliveryEvents(before.id)).map((e) => e.key)).toEqual(['a']);
    if (index < 5) {
      expect(run(() => reopened.cancelObsoleteReminder({ id: before.id, now, sources: [source] }))).toBeFalse();
      run(() => reopened.recordTold({ id: before.id, at: now }));
      continue;
    }
    const id = run(() => reopened.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'Here it is.', at: now + 1 }));
    expect(run(() => reopened.cancelObsoleteReminder({ id: before.id, now, sources: [source] }))).toBeTrue();
    expect(run(() => reopened.untold(prompt.target))).toEqual(Option.none());
    run(() => reopened.recordPosted({ id, post: 'answer', url: 'link', at: now + 2 }));
    expect(pending(now + 86400)).toEqual([]);
  }
});

test('a legacy receipt with no retained request keeps retrying privately across restarts', () => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'question', at: 1 }));
  run(() => store.recordTold({ id: original.id, at: 2 }));
  held.remove('event-a.json');
  for (const now of [602, 1202, 1802, 2402, 3002]) {
    const reopened = openStore(db, held);
    const prompt = Option.getOrThrow(run(() => reopened.remind({ key: 'a', tag: Option.none(), sources: [source], now })));
    expect(Option.getOrThrow(run(() => reopened.untold(prompt.target))).message).toContain(original.id);
    run(() => reopened.recordTold({ id: prompt.delivery, at: now }));
    expect(run(() => reopened.toPost(now))).toEqual([]);
  }
  expect(run(() => store.isAnswered('a'))).toBeFalse();
});

test('cancelled prompts do not count towards a notice and an answer overtaking the notice cancels it', () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a', 'b'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a', 'b'], sentBack: [], message: 'both', at: 1 }));
  run(() => store.recordTold({ id: original.id, at: 2 }));
  const ask = (now: number) => Option.getOrThrow(run(() => store.remind({ key: 'a', tag: Option.none(), sources: [source], now })));
  const stale = ask(602);
  expect(run(() => store.cancelObsoleteReminder({ id: stale.delivery, now: 603, sources: [] }))).toBeTrue();
  for (const now of [604, 1204, 1804]) {
    const prompt = ask(now);
    expect(Option.getOrThrow(run(() => store.untold(prompt.target))).message).not.toContain('the words of b');
    run(() => store.recordTold({ id: prompt.delivery, at: now }));
    expect(run(() => store.toPost(now))).toEqual([]);
  }
  ask(2404);
  const [notice] = run(() => store.toPost(2404));
  expect(notice).toBeDefined();
  const reply = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'answered', at: 2405 }));
  run(() => store.recordPosted({ id: reply, post: 'answer', url: 'link', at: 2406 }));
  expect(run(() => store.toPost(2407))).toEqual([]);
  expect(files.has('event-a.json')).toBeFalse();
  expect(files.has('event-b.json')).toBeTrue();
});

test('a fresh worker report resets unanswered reminders without repeating the start or completing the plan', () => {
  const { store, db } = approvedPlan();
  const sources = [{ id: 'discord', acceptsReminder: defaultAcceptsReminder }];
  const remind = (now: number) => {
    const prompt = Option.getOrThrow(run(() => store.remind({ key: 'p', tag: Option.none(), now, sources })));
    const pending = Option.getOrThrow(run(() => store.untold(prompt.target)));
    expect(pending.message).toContain('> the words of p');
    run(() => store.recordTold({ id: pending.id, at: now }));
  };
  remind(APPROVED_AT + 600);
  claimed(store);
  for (const n of [1, 2, 3]) {
    remind(CLAIM_AT + n * 600);
    expect(run(() => store.toPost(CLAIM_AT + n * 600))).toEqual([]);
  }
  remind(CLAIM_AT + 2400);
  expect(run(() => store.delayNotice('p', sources))).toBe('post');
  expect(run(() => store.delayNotice('p', []))).toBe('wait');
  const now = CLAIM_AT + 2401;
  expect(report(store, workerIs('running'), now)).toHaveProperty('id');
  expect(run(() => store.delayNotice('p', sources))).toBe('obsolete');
  expect(db.query('SELECT purpose FROM comment_posts ORDER BY rowid').all()).toEqual([{ purpose: 'acknowledgement' }, { purpose: 'delay' }]);
  expect(db.query('SELECT * FROM comment_completions').all()).toEqual([]);
  expect(run(() => store.remindersDue(now + 600, sources))).toEqual(['p']);
});

test('a live answer can stop a legacy reminder until a draft for that key needs correction', () => {
  const { store } = setUp();
  take(store, listing('1', 'a', 'b', 'c'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a', 'b', 'c'], sentBack: [], message: 'questions', at: 1 }));
  const sources = [{ id: source.id, acceptsReminder: (event: ReminderEvent) => !event.legacyComment }];
  expect(run(() => store.cancelObsoleteReminder({ id: original.id, now: 2, sources }))).toBeFalse();
  run(() => store.recordTold({ id: original.id, at: 3 }));
  expect(run(() => store.remindersDue(603, sources))).toEqual([]);
  expect(run(() => store.remind({ key: 'a', tag: Option.none(), now: 603, sources }))).toEqual(Option.none());
  const queued = Option.getOrThrow(run(() => store.remind({ key: 'a', tag: Option.none(), now: 603, sources: [source] })));
  expect(run(() => store.cancelObsoleteReminder({ id: queued.delivery, now: 604, sources }))).toBeTrue();

  const draft = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'fragment', at: 605 }));
  run(() => store.recordStyle({ id: draft, style: { verdict: 'not posted', reasons: ['rewrite'] }, at: 606 }));
  run(() => store.dispatch.refuseDraft({ key: 'b', delivery: original.id, reason: 'empty', at: 607 }));
  expect(run(() => store.remindersDue(1206, sources))).toEqual(['b', 'a']);
  const redraft = Option.getOrThrow(run(() => store.remind({ key: 'a', tag: Option.none(), now: 1206, sources })));
  expect(run(() => store.cancelObsoleteReminder({ id: redraft.delivery, now: 1207, sources }))).toBeFalse();
});

// Like the Google Doc source, which reads no request in the person's untagged answer `b`.
const answeredIn = (key: string) => [{ id: source.id, acceptsReminder: (event: ReminderEvent) => event.key !== key }];

test.each([
  { name: 'a newer request in its conversation reached its agent', tracked: false, newer: 'told', due: [] },
  { name: 'no newer request', tracked: false, newer: 'none', due: ['a'] },
  { name: 'the newer request has not reached its agent', tracked: false, newer: 'prepared', due: ['a'] },
  { name: 'a tracked comment whose newer request reached its agent', tracked: true, newer: 'told', due: ['a'] },
  { name: 'both reached its agent in one delivery', tracked: false, newer: 'together', due: ['a'] },
] as const)('a legacy comment stops waiting only once a newer request in its conversation is told ($name)', ({ tracked, newer, due }) => {
  const { store } = setUp();
  const together = newer === 'together' ? ['a', 'b'] : ['a'];
  take(store, listing('1', ...together));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: together, sentBack: [], message: 'question', at: 1 }));
  if (tracked) run(() => store.recordDispatch({ id: original.id, at: 2, exclusive: false }));
  run(() => store.recordTold({ id: original.id, at: 2 }));
  if (newer === 'prepared' || newer === 'told') {
    take(store, listing('2', 'b'), 3);
    const later = run(() => store.prepare({ queue: Option.none(), target: A, events: ['b'], sentBack: [], message: 'answer', at: 3 }));
    if (newer === 'told') run(() => store.recordTold({ id: later.id, at: 4 }));
  }
  expect(run(() => store.remindersDue(1000, answeredIn('b')))).toEqual([...due]);
});

test('a reminder of a legacy comment is cancelled once a newer request in its conversation is told', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'question', at: 1 }));
  run(() => store.recordTold({ id: original.id, at: 2 }));
  take(store, listing('2', 'b'), 3);
  const reminder = Option.getOrThrow(run(() => store.remind({ key: 'a', tag: Option.none(), now: 602, sources: answeredIn('b') })));
  const later = run(() => store.prepare({ queue: Option.none(), target: A, events: ['b'], sentBack: [], message: 'answer', at: 603 }));
  run(() => store.recordTold({ id: later.id, at: 604 }));
  expect(run(() => store.cancelObsoleteReminder({ id: reminder.delivery, now: 605, sources: answeredIn('b') }))).toBeTrue();
});

test('old final style refusals recover with reasons and no held files, but withdrawn work stays closed', () => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a', 'b'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a', 'b'], sentBack: [], message: 'both', at: 2 }));
  run(() => store.withdraw({ id: original.id, keys: ['b'], whole: false, at: 3 }));
  run(() => store.recordTold({ id: original.id, at: 4 }));
  expect(held.has('event-b.json')).toBeFalse();
  held.remove('event-a.json'); // Simulate a request delivered by a version that discarded its text.
  const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: 'fragment', at: 5 }));
  run(() => store.recordStyle({ id, style: { verdict: 'not posted', reasons: ['write a full sentence'] }, at: 8 }));
  const reopened = openStore(db, held);
  expect(run(() => reopened.remindersDue(607, [source]))).toEqual([]);
  expect(run(() => reopened.remindersDue(608, [source]))).toEqual(['a']);
  const prompt = Option.getOrThrow(run(() => reopened.remind({ key: 'a', tag: Option.none(), sources: [source], now: 608 })));
  const delivery = Option.getOrThrow(run(() => reopened.untold(prompt.target)));
  expect(delivery.message).toContain('write a full sentence');
  expect(delivery.message).toContain(event('a').url);
});

test('style returns follow the newest draft of each reply kind, even when corrections race preparation', () => {
  const { store, files, db, held } = setUp();
  take(store, listing('1', 'a'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'ask', at: 2 }));
  run(() => store.recordTold({ id: original.id, at: 3 }));
  const target = targetKey(A);
  const fail = (text: string) => {
    const id = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text, at: 4 }));
    run(() => store.recordStyle({ id, style: { verdict: 'sent back', reasons: ['rewrite'] }, at: 5 }));
    return id;
  };
  const first = fail('🤖: - First draft.');
  const plan = fail('🤖: **Plan**\n- Rename it.');
  const next = fail('🤖: - Second draft.');
  expect(run(() => store.sentBack(target)).map((s) => s.post)).toEqual([plan, next]);
  expect(fails(() => store.prepare({ queue: Option.none(), target: A, events: [], sentBack: [first], message: 'obsolete', at: 6 }))).toBe(true);
  const prepared = run(() => store.prepare({ queue: Option.none(), target: A, events: [], sentBack: [plan], message: 'redraft the plan', at: 7 }));
  const answer = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: - It works.', at: 8 }));
  expect(run(() => store.sentBack(target))).toEqual([]);
  run(() => store.recordPosted({ id: answer, post: 'answer', url: 'url', at: 9 }));
  const restarted = openStore(db, held);
  expect(Option.getOrThrow(run(() => restarted.untold(target)))).toEqual(prepared);
  expect(run(() => restarted.sentBack(target, Option.some(prepared.id)))).toMatchObject([{ post: plan, draft: '🤖: **Plan**\n- Rename it.' }]);
  run(() => restarted.recordTold({ id: prepared.id, at: 10 }));
  expect(run(() => restarted.toDeliver())).toEqual([]);
  expect([...files.keys()]).toEqual([]);
});

test('superseded check-ins and a Blocked draft from a previous worker turn never request redrafts', () => {
  const { store } = approvedPlan();
  claimed(store);
  const first = CLAIM_AT + HOUR;
  const reject = (id: string, at: number) => run(() => store.recordStyle({ id, style: { verdict: 'sent back', reasons: ['rewrite'] }, at }));
  const outstanding = () => run(() => store.sentBack(targetKey(PROJECT))).map((s) => s.post);
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: first })));
  const progress = idOf(report(store, workerIs('running', { progress: UPDATE }), first + 1));
  reject(progress, first + 2);
  expect(outstanding()).toEqual([progress]);
  const second = first + 1 + HOUR;
  Option.getOrThrow(run(() => store.askForProgress({ key: 'p', now: second })));
  expect(outstanding()).toEqual([]);
  const another = idOf(report(store, workerIs('running', { progress: UPDATE }), second + 1));
  reject(another, second + 2);
  expect(outstanding()).toEqual([another]);
  const blocked = idOf(report(store, workerIs('completed', { blocked: BLOCKED }), second + 3));
  reject(blocked, second + 4);
  expect(outstanding()).toEqual([blocked]);
  report(store, workerIs('running', { run: 'run-2' }), second + 5);
  expect(outstanding()).toEqual([]);
  expect(run(() => store.toDeliver())).toEqual([]);
});

test('a posted answer does not hide a separate plan still awaiting correction', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const original = run(() => store.prepare({ queue: Option.none(), target: A, events: ['a'], sentBack: [], message: 'both', at: 2 }));
  run(() => store.recordTold({ id: original.id, at: 3 }));
  const answer = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '- I checked it.', at: 4 }));
  run(() => store.recordPosted({ id: answer, post: 'answer', url: 'link', at: 5 }));
  const plan = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- I will change it.', at: 6 }));
  run(() => store.recordStyle({ id: plan, style: { verdict: 'sent back', reasons: ['include a link'] }, at: 7 }));
  expect(run(() => store.remindersDue(900, [source]))).toEqual([]);
  const back = run(() => store.prepare({ queue: Option.none(), target: A, events: [], sentBack: [plan], message: 'redraft', at: 901 }));
  run(() => store.recordTold({ id: back.id, at: 902 }));
  const prompt = Option.getOrThrow(run(() => store.remind({ key: 'a', tag: Option.none(), sources: [source], now: 1502 })));
  expect(Option.getOrThrow(run(() => store.untold(prompt.target))).message).toContain('Correct the plan');
  run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- I will change the title.', at: 1503 }));
  expect(run(() => store.cancelObsoleteReminder({ id: prompt.delivery, now: 1504, sources: [source] }))).toBeTrue();
});

test('heldFolderOption, unansweredOrders, and decidedPlan handle present and absent values cleanly', () => {
  const { held, store } = setUp();
  expect(heldFolderOption(held)).toEqual(Option.none());
  expect(heldFolderOption(heldIn('/tmp/comment-watch-held'))).toEqual(Option.some('/tmp/comment-watch-held'));

  const posts = [
    { post: 'p1', role: 'order' as const, text: '@clanker old request', reactions: [] },
    { post: 'p2', role: 'agent' as const, text: '🤖: - Answered.', reactions: [] },
    { post: 'p3', role: 'order' as const, text: '@clanker follow-up question', reactions: [] },
    { post: 'p4', role: 'agent' as const, text: '🤖: 👀', reactions: [] },
    { post: 'p5', role: 'order' as const, text: '@clanker APPROVED', reactions: [] },
    { post: 'p6', role: 'order' as const, text: '@clanker second follow-up', reactions: [] },
  ];
  expect([...unansweredOrders(posts, 'clanker')].sort()).toEqual(['p3', 'p6']);
  expect(posts.map((p) => p.post)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);

  expect(decidedPlan({ source: 'discord', ref: JSON.stringify({ channel: 'c', message: 'm' }) }))
    .toEqual(Option.some(JSON.stringify({ channel: 'c', message: 'm' })));
  expect(decidedPlan({ source: 'slack', ref: JSON.stringify({ team: 't', channel: 'c', message: 'm' }) }))
    .toEqual(Option.some(JSON.stringify({ team: 't', channel: 'c', plan: 'm' })));
  expect(decidedPlan({ source: 'slack', ref: JSON.stringify({ team: 't', channel: 'c', message: 'm', plan: 'p' }) }))
    .toEqual(Option.some(JSON.stringify({ team: 't', channel: 'c', plan: 'p' })));
  expect(decidedPlan({ source: 'slack', ref: JSON.stringify({ team: 't', channel: 'c' }) })).toEqual(Option.none());
  expect(decidedPlan({ source: 'github', ref: JSON.stringify({ channel: 'c', message: 'm' }) })).toEqual(Option.none());

  expect(run(() => store.settlements.isResolvedSince('missing'))).toBe(false);
  expect(run(() => store.settlements.nextResume(0))).toEqual(Option.none());
  expect(run(() => store.settlements.noticeOf({ key: 'missing', notice: 'resolving' }))).toEqual({
    maybeTried: Option.none(), maybePosted: Option.none(), maybeRefused: Option.none(),
  });
  expect(Result.isFailure(Effect.runSync(Effect.result(Effect.gen(() => store.images.reserve('post-id', '0123456789abcdef01234567', [])))))).toBe(true);
});
