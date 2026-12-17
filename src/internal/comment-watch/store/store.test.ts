import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option, Result } from 'effect';
import type { IHeld } from '../held';
import { keyOf } from '../key';
import type { Listing, SettleSignal, SourceEvent, Target } from '../source/interface';
import { timingFooter } from '../workflow/reply-timing';
import type { KeptSignal } from './interface';
import { titleKey } from '../title';
import { TRY_UNANSWERED_AFTER_SECONDS } from '../tries';
import type { DispatchFlag } from '../dispatch/flag';
import type { NamedPlace } from '../watching';
import { SqliteCommentStore } from './impl';

const A: Target = { kind: 'pull request', url: 'https://example.invalid/pull/1' };
const B: Target = { kind: 'project', id: 'https://example.invalid/pull/1' };
const event = (key: string, target: Target = A): SourceEvent => ({ key, kind: 'comment', post: `post ${key}`, target, ref: '{}', url: 'https://example.invalid', title: 'A title', text: `the words of ${key}`, where: null, conversation: null, opening: null, acknowledgementLine: null });
const place: NamedPlace = { id: 'd', kind: 'google-doc', name: 'A Doc', link: 'https://example.invalid/d', missing: null, entries: [{ id: 't.1', name: 'A tab', link: 'https://example.invalid/d/t.1', missing: null, pulls: null, coveredBy: null }] };
const settings: ReadonlyArray<NamedPlace> = [{ ...place, name: null, entries: place.entries.map((e) => ({ ...e, name: null })) }];
const source = { id: 's', settings };
const listing = (cursor: string, ...events: ReadonlyArray<SourceEvent | string>): Listing => ({ cursor, events: events.map((e) => ({ event: typeof e === 'string' ? event(e) : e, before: false, conversation: 'one' })), settles: [], watched: [place], notes: [] });
const setUp = (flag?: DispatchFlag) => {
  const files = new Map<string, string>();
  const held: IHeld = { write: ({ name, text }) => { files.set(name, text); }, read: (name) => { const t = files.get(name); if (t === undefined) throw new Error(`no ${name}`); return t; }, remove: (name) => { files.delete(name); } };
  const db = new Database(':memory:');
  return { db, held, files, store: new SqliteCommentStore(db, held, flag) };
};
const run = <A, E>(f: () => Effect.fn.Return<A, E>): A => Effect.runSync(Effect.gen(f));
const fails = <A, E>(f: () => Effect.fn.Return<A, E>): boolean => Result.isFailure(Effect.runSync(Effect.result(Effect.gen(f))));
const take = (store: SqliteCommentStore, l: Listing, at = 1) => run(() => store.take({ source: 's', listing: l, classify: () => 'queued', at }));
const keysOf = (store: SqliteCommentStore) => run(() => store.toDeliver()).flatMap((t) => run(() => store.undelivered(t)).map((u) => u.event.key));

test('a replay keeps the first dispatch and each reply keeps the times available at its first send', () => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a', 'b'), 3);
  const delivery = run(() => store.prepare({ target: A, events: ['a', 'b'], sentBack: [], message: 'both', at: 4 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 5 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 9 }));
  run(() => store.recordTold({ id: delivery.id, at: 10 }));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'first', at: 17 }));
  // No 👀 time: the clock starts when the comment was found, at 3 s, and Read is unknown.
  const expected = Option.some({ durations: { maybeRead: Option.none(), waiting: 2, agentic: 12, posting: 4, total: 18 } });
  expect(run(() => store.replyTiming({ id, at: 21 }))).toEqual(expected);
  run(() => store.recordPosting({ id, thereBefore: [], at: 21 }));
  run(() => store.recordRead({ key: 'a', messageAt: 0, eyesAt: 3 }));
  const restarted = new SqliteCommentStore(db, held);
  expect(run(() => restarted.replyTiming({ id, at: 120 }))).toEqual(expected);
  const second = run(() => restarted.addPost({ key: 'b', purpose: 'reply', text: 'second', at: 121 }));
  const read = { key: 'b', messageAt: 1, eyesAt: 4 };
  run(() => restarted.recordRead(read));
  run(() => restarted.recordRead({ ...read, eyesAt: 122 }));
  // From the comment at 1 s: Read 3 s to 👀 at 4 s, Waiting 1 s to the request at 5 s, Agentic 116 s to the draft, posting 2 s.
  expect(run(() => restarted.replyTiming({ id: second, at: 123 }))).toEqual(Option.some({
    durations: { maybeRead: Option.some(3), waiting: 1, agentic: 116, posting: 2, total: 122 },
  }));
});

test('Agentic counts every draft, the ones sent back included, and Read, Waiting, Agentic and posting add up to Total', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'), 1);
  run(() => store.recordRead({ key: 'a', messageAt: 0, eyesAt: 3 }));
  const delivery = run(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'a', at: 4 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 5 }));
  run(() => store.recordTold({ id: delivery.id, at: 5 }));
  const draft = run(() => store.addPost({ key: 'a', purpose: 'reply', text: '🤖: - A draft.', at: 8 }));
  run(() => store.recordStyle({ id: draft, style: { verdict: 'sent back', reasons: ['x'] }, at: 9 }));
  const redraft = run(() => store.prepare({ target: A, events: [], sentBack: [draft], message: 'redraft', at: 11 }));
  run(() => store.recordDispatch({ id: redraft.id, at: 12 }));
  run(() => store.recordTold({ id: redraft.id, at: 12 }));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: '🤖: - The reply.', at: 20 }));
  const timing = run(() => store.replyTiming({ id, at: 23 }));
  // Read 3; Waiting 2 to the request and 4 from the draft sent back to the redraft's; Agentic 3 and 8, one a draft; posting 3.
  expect(timing).toEqual(Option.some({ durations: { maybeRead: Option.some(3), waiting: 6, agentic: 11, posting: 3, total: 23 } }));
  const frozen = Option.getOrThrow(timing);
  if (!('durations' in frozen)) throw new Error('a reply first tried now has its parts');
  const { maybeRead, waiting, agentic, posting, total } = frozen.durations;
  expect(Option.getOrThrow(maybeRead) + waiting + agentic + posting).toBe(total);
});

test('after an approval, Read runs from reading it to requesting its work, and is never unknown', () => {
  const { store } = setUp();
  take(store, listing('1', { ...event('approval'), kind: 'plan approved' }), 10);
  const delivery = run(() => store.prepare({ target: A, events: ['approval'], sentBack: [], message: 'approved', at: 12 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 14 }));
  run(() => store.recordTold({ id: delivery.id, at: 14 }));
  const id = run(() => store.addPost({ key: 'approval', purpose: 'reply', text: '🤖: - Done in https://example.invalid/commit. It is done.', at: 30 }));
  expect(run(() => store.replyTiming({ id, at: 31 }))).toEqual(Option.some({ durations: { maybeRead: Option.some(4), waiting: 0, agentic: 16, posting: 1, total: 21 } }));
});

test('a reply first tried before 0.31.10 keeps the three lines it was tried with, so a retry posts the same words', () => {
  const { store, db } = setUp();
  take(store, listing('1', 'a'), 3);
  const delivery = run(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'a', at: 4 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 5 }));
  run(() => store.recordTold({ id: delivery.id, at: 5 }));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: '🤖: - The reply.', at: 17 }));
  // As 0.31.9 froze it: the reply's dispatch and send time, and no parts.
  db.query('INSERT INTO comment_reply_times (id, delivery, read_key, sending_at) VALUES (?, ?, NULL, 21)').run(id, delivery.id);
  expect(run(() => store.replyTiming({ id, at: 99 }))).toEqual(Option.some({ threeLines: { maybeRead: Option.none(), maybeAgentic: Option.some(12), maybeTotal: Option.some(18) } }));
  expect(timingFooter(Option.getOrThrow(run(() => store.replyTiming({ id, at: 100 }))))).toBe('**Read**: unknown\n**Agentic**: 12s\n**Total**: 18s');
});

test('a settle signal is taken once with its listing, and its discussion is settled by one signal at most', () => {
  const { store } = setUp();
  const signal = (key: string): SettleSignal => ({ key, discussion: 'one', conversation: 'one', ref: '{}', target: A, url: 'https://example.invalid', said: '✅ on the Done', open: null });
  const signalled = (cursor: string, ...keys: ReadonlyArray<string>): Listing => ({ ...listing(cursor), settles: keys.map(signal) });
  take(store, signalled('1', 'first'));
  take(store, signalled('2', 'first', 'second'));
  expect(run(() => store.settlements.pending())).toEqual(['first', 'second']);
  const first = Option.getOrThrow(run(() => store.settlements.get('first')));
  expect(first).toEqual({ ...signal('first'), source: 's' });
  expect(run(() => store.settlements.settledBy(first))).toEqual(Option.none());
  run(() => store.settlements.finish({ key: 'first', outcome: 'closed it', settled: true, at: 3 }));
  expect(run(() => store.settlements.get('first'))).toEqual(Option.none());
  const second = Option.getOrThrow(run(() => store.settlements.get('second')));
  expect(run(() => store.settlements.settledBy(second))).toEqual(Option.some('closed it'));
  // Whatever runs or retries, the database holds a discussion to one settling signal.
  expect(fails(() => store.settlements.finish({ key: 'second', outcome: 'closed it again', settled: true, at: 4 }))).toBe(true);
  run(() => store.settlements.finish({ key: 'second', outcome: 'already settled: closed it', settled: false, at: 4 }));
  expect(run(() => store.settlements.pending())).toEqual([]);
});

test('a discussion stays open while an event in its conversation wants a reply and has none', () => {
  const { store } = setUp();
  const signal: KeptSignal = { key: 'k', source: 's', discussion: 'one', conversation: 'one', ref: '{}', target: A, url: 'u', said: '✅ on the Done', open: null };
  const other: Listing = { ...listing('2', 'elsewhere'), events: [{ event: event('elsewhere'), before: false, conversation: 'two' }] };
  take(store, listing('1', 'a', { ...event('approval'), kind: 'plan approved' }, { ...event('rejected'), kind: 'plan rejected' }));
  take(store, other);
  const answer = (key: string) => {
    const id = run(() => store.addPost({ key, purpose: 'reply', text: `🤖: - An answer to ${key}.`, at: 2 }));
    run(() => store.recordPosted({ id, post: `posted ${key}`, url: `https://example.invalid/${key}`, at: 3 }));
  };
  expect(run(() => store.settlements.unfinished(signal))).toEqual(Option.some('https://example.invalid has no answer yet'));
  answer('a');
  expect(Option.isSome(run(() => store.settlements.unfinished(signal)))).toBe(true);
  const acknowledged = run(() => store.addPost({ key: 'approval', purpose: 'acknowledgement', text: '🤖: Plan is approved, working on it...', at: 2 }));
  run(() => store.recordPosted({ id: acknowledged, post: 'ack', url: 'https://example.invalid/ack', at: 3 }));
  expect(Option.isSome(run(() => store.settlements.unfinished(signal)))).toBe(true);
  answer('approval');
  // A rejected plan wants no reply, and an unanswered comment in another conversation is not this one's.
  expect(run(() => store.settlements.unfinished(signal))).toEqual(Option.none());
});

test('legacy delivery and posting records cannot supply missing timestamps', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'), 1);
  const delivery = run(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'old', at: 2 }));
  run(() => store.recordTold({ id: delivery.id, at: 3 }));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'original', at: 4 }));
  expect(run(() => store.replyTiming({ id, at: 5 }))).toEqual(Option.none());
  run(() => store.recordPosting({ id, thereBefore: [], at: 5 }));
  run(() => store.recordDispatch({ id: delivery.id, at: 2 }));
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
  expect(fails(() => store.take({ source: 's', listing: listing('2', 'b', 'c'), classify: ({ event: e }) => { if (e.key === 'c') throw new Error('cut off'); return 'queued'; }, at: 2 }))).toBe(true);
  expect(keysOf(store)).toEqual(['a']);
  expect(run(() => store.cursorOf('s'))).toEqual(Option.some('1'));
});

test('why something was first found stands, whatever a later listing says', () => {
  const { store } = setUp();
  for (const found of ['before', 'agent'] as const) {
    run(() => store.take({ source: 's', listing: listing('1', found), classify: () => found, at: 1 }));
    expect(take(store, listing('2', found), 2)).toEqual([]);
    expect(store.isQueued(found)).toBe(false);
  }
  expect(keysOf(store)).toEqual([]);
});

test('what is delivered to a target is only what is queued there', () => {
  const { store } = setUp();
  run(() => store.take({ source: 's', listing: listing('1', 'a', 'was there before', 'an agent wrote it'), classify: ({ event: e }) => (e.key === 'a' ? 'queued' : e.key === 'an agent wrote it' ? 'agent' : 'before'), at: 1 }));
  expect(keysOf(store)).toEqual(['a']);
});

test('a source failing is recorded from its first failure, once, until it is read again', () => {
  const { store, db } = setUp();
  const since = () => (db.query('SELECT failing_since, failure FROM comment_sources').get() as { failing_since: number | null; failure: string | null });
  expect(run(() => store.listingFailed({ source, why: 'one', plain: 'one', at: 1 }))).toBe(true);
  expect(run(() => store.listingFailed({ source, why: 'two', plain: 'two', at: 2 }))).toBe(false);
  expect(since()).toEqual({ failing_since: 1, failure: 'two' });
  expect(run(() => store.cursorOf('s'))).toEqual(Option.none());
  take(store, listing('1'), 3);
  expect(since()).toEqual({ failing_since: null, failure: null });
  expect(run(() => store.listingFailed({ source, why: 'three', plain: 'three', at: 4 }))).toBe(true);
  expect(run(() => store.cursorOf('s'))).toEqual(Option.some('1'));
});

test('what is watched is kept with the read that found it, and outlives the store that kept it', () => {
  const { store, db, held } = setUp();
  expect(run(() => store.watched(source))).toMatchObject([{ name: null, readAt: null, failing: null, entries: [{ id: 't.1', name: null, readAt: null, missing: null }] }]);
  take(store, listing('1'), 10);
  run(() => store.listingFailed({ source, why: 'HTTP 500', plain: 'it is at fault', at: 20 }));
  run(() => store.listingFailed({ source, why: 'HTTP 500', plain: 'it is at fault', at: 30 }));
  const again = new SqliteCommentStore(db, held);
  expect(run(() => again.watched(source))).toMatchObject([{ name: 'A Doc', readAt: 10, failing: { since: 20, reason: 'it is at fault' }, entries: [{ name: 'A tab', readAt: 10, missing: null }] }]);
  take(again, listing('2'), 40);
  expect(run(() => again.watched(source))).toMatchObject([{ readAt: 40, failing: null }]);
});

test('each target has its own, and one delivery of what it has not been told', () => {
  const { store } = setUp();
  take(store, listing('1', event('a'), event('b', B), event('c')));
  const [a, b] = run(() => store.toDeliver());
  expect(run(() => store.undelivered(a!)).map((u) => u.event.key)).toEqual(['a', 'c']);
  expect(run(() => store.undelivered(b!)).map((u) => u.event.key)).toEqual(['b']);
  const delivery = run(() => store.prepare({ target: A, events: ['a', 'c'], sentBack: [], message: 'words', at: 2 }));
  expect(run(() => store.undelivered(a!))).toEqual([]);
  expect(run(() => store.untold(a!))).toEqual(Option.some(delivery));
  take(store, listing('2', event('d')), 3);
  expect(run(() => store.undelivered(a!)).map((u) => u.event.key)).toEqual(['d']);
  run(() => store.recordTold({ id: delivery.id, at: 4 }));
  expect(run(() => store.untold(a!))).toEqual(Option.none());
  expect(run(() => store.toDeliver())).toEqual([b!, a!]);
});

test('an event is in one delivery: preparing it again is refused, with nothing else in it taken', () => {
  const { store } = setUp();
  take(store, listing('1', 'a', 'b'));
  run(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'x', at: 2 }));
  expect(fails(() => store.prepare({ target: A, events: ['b', 'a'], sentBack: [], message: 'y', at: 3 }))).toBe(true);
  expect(run(() => store.undelivered(run(() => store.toDeliver())[0]!)).map((u) => u.event.key)).toEqual(['b']);
});

test('a prepare that loses its race leaves no words of its own behind; the delivery it lost to keeps its own', () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a', 'b'));
  run(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'x', at: 2 }));
  expect(fails(() => store.prepare({ target: A, events: ['b', 'a'], sentBack: [], message: 'y', at: 3 }))).toBe(true);
  expect([...files.keys()].filter((name) => name.startsWith('delivery-')).map((name) => files.get(name))).toEqual(['x']);
  // The same again loses too, and the words of the one it is keep.
  expect(fails(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'x', at: 4 }))).toBe(true);
  expect([...files.keys()].filter((name) => name.startsWith('delivery-')).map((name) => files.get(name))).toEqual(['x']);
});

test('an approval whose acknowledgement was refused is not delivered, and its target has nothing waiting', () => {
  const { store } = setUp();
  take(store, listing('1', { ...event('approved'), kind: 'plan approved' }, { ...event('approved too'), kind: 'plan approved' }));
  const refused = run(() => store.addPost({ key: 'approved', purpose: 'acknowledgement', text: 'ack', at: 2 }));
  run(() => store.addPost({ key: 'approved too', purpose: 'acknowledgement', text: 'ack', at: 2 }));
  run(() => store.recordRefused({ id: refused, why: 'the plan is gone' }));
  expect(keysOf(store)).toEqual(['approved too']);
  run(() => store.prepare({ target: A, events: ['approved too'], sentBack: [], message: 'x', at: 3 }));
  run(() => store.recordTold({ id: Option.getOrThrow(run(() => store.untold(run(() => store.toDeliver())[0]!))).id, at: 4 }));
  expect(run(() => store.toDeliver())).toEqual([]);
});

test("an event is answered once a reply to it is posted: another's reply or an acknowledgement is not", () => {
  const { store } = setUp();
  take(store, listing('1', 'a', 'b', { ...event('c'), kind: 'plan approved' }));
  const reply = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'words', at: 2 }));
  expect(store.isAnswered('a')).toBe(false);
  run(() => store.recordPosted({ id: reply, post: 'p1', url: 'u', at: 3 }));
  const ack = run(() => store.addPost({ key: 'c', purpose: 'acknowledgement', text: 'ack', at: 3 }));
  run(() => store.recordPosted({ id: ack, post: 'p2', url: 'u', at: 3 }));
  expect(['a', 'b', 'c'].map((key) => store.isAnswered(key))).toEqual([true, false, false]);
  const done = run(() => store.addPost({ key: 'c', purpose: 'reply', text: 'done', at: 4 }));
  run(() => store.recordPosted({ id: done, post: 'p3', url: 'u', at: 4 }));
  expect(store.isAnswered('c')).toBe(true);
});

test('a conversation stands rejected from a 👎 until they write there again; another conversation does not', () => {
  const { store } = setUp();
  const at = (key: string, ref: string, kind: SourceEvent['kind'] = 'comment'): SourceEvent => ({ ...event(key), ref, kind });
  take(store, listing('1', at('asked', 'here'), at('elsewhere', 'there'), at('rejected', 'here', 'plan rejected')));
  expect(['asked', 'rejected', 'elsewhere'].map((key) => store.standsRejected(key))).toEqual([true, true, false]);
  take(store, listing('2', at('asked again', 'here')), 2);
  expect(['asked', 'rejected', 'asked again'].map((key) => store.standsRejected(key))).toEqual([false, false, false]);
});

test('only what is queued takes a post: what was there before, or an agent wrote, has none to give', () => {
  const { store } = setUp();
  run(() => store.take({ source: 's', listing: listing('1', 'a', 'b'), classify: ({ event: e }) => (e.key === 'a' ? 'before' : 'agent'), at: 1 }));
  for (const key of ['a', 'b', 'nothing']) expect(fails(() => store.addPost({ key, purpose: 'reply', text: 'x', at: 2 }))).toBe(true);
});

test('the same words are one post however often they are handed over; a message gets one answer, one plan and one addendum', () => {
  const { store } = setUp();
  const pending = 'https://example.invalid/plan';
  take(store, listing('1', { ...event('a'), discordPlan: pending }, 'b', { ...event('liked'), kind: 'reaction' }));
  const add = (key: string, text: string, purpose: 'reply' | 'acknowledgement' = 'reply') => run(() => store.addPost({ key, purpose, text, at: 2 }));
  /** Why other words of a kind the message has are not kept; none where they are. */
  const refusal = (key: string, text: string) => {
    const kept = Effect.runSync(Effect.result(Effect.gen(() => store.addPost({ key, purpose: 'reply', text, at: 2 }))));
    return Result.isFailure(kept) && kept.failure._tag === 'ReplyKindTaken' ? kept.failure.plain : null;
  };
  const answer = add('a', 'x');
  const plan = add('a', '🤖: **Plan**\n- I will rename it.');
  const addendum = add('a', `🤖: - For [this plan](${pending}), I will rename it to y.`);
  expect([add('a', 'x'), add('a', '🤖: **Plan**\n- I will rename it.'), add('a', `🤖: - For [this plan](${pending}), I will rename it to y.`)]).toEqual([answer, plan, addendum]);
  expect(new Set([answer, plan, addendum, add('b', 'x')]).size).toBe(4);
  expect(refusal('a', 'y')).toBe('this comment already has an answer waiting to be posted');
  expect(refusal('a', '🤖: **Plan**\n- I will remove it.')).toBe('this comment already has a plan waiting to be posted');
  // An addendum stays one, under a **Plan** line too.
  expect(refusal('a', `🤖: **Plan**\n- For [this plan](${pending}), I will rename it to z.`)).toBe('this comment already has an addendum waiting to be posted');
  run(() => store.recordPosted({ id: answer, post: 'p1', url: 'https://example.invalid/answer', at: 3 }));
  expect(refusal('a', 'y')).toBe('this comment already has an answer at https://example.invalid/answer');
  // Another plan's opening, or one where the message had no pending plan, adds to nothing: it is an answer.
  expect(refusal('a', '🤖: - For [this plan](https://example.invalid/another), I will rename it.')).toBe('this comment already has an answer at https://example.invalid/answer');
  expect(refusal('b', `🤖: - For [this plan](${pending}), I will rename it.`)).toBe('this comment already has an answer waiting to be posted');
  // A like gets one reply of any kind.
  const liked = add('liked', 'thanks');
  expect(refusal('liked', '🤖: **Plan**\n- I will rename it.')).toBe('this comment already has a reply waiting to be posted');
  expect(add('liked', 'thanks')).toBe(liked);
  expect(add('a', 'one', 'acknowledgement')).toBe(add('a', 'another', 'acknowledgement'));
  expect(run(() => store.toPost(10))).toEqual([plan, addendum, add('b', 'x'), liked]);
});

test('reply kinds kept by 0.31.3 to 0.31.8 move whole into a table that allows an addendum, once', () => {
  const { store, db, held } = setUp();
  const pending = 'https://example.invalid/plan';
  take(store, listing('1', { ...event('a'), discordPlan: pending }));
  const answer = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'an answer', at: 2 }));
  const plan = run(() => store.addPost({ key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- I will rename it.', at: 2 }));
  // As 0.31.8 left it: a kind is an answer or a plan.
  db.run('DROP TABLE comment_reply_kinds');
  db.run(`CREATE TABLE comment_reply_kinds (
    id TEXT PRIMARY KEY REFERENCES comment_posts (id), kind TEXT NOT NULL CHECK (kind IN ('answer', 'plan'))
  )`);
  db.query('INSERT INTO comment_reply_kinds (id, kind) VALUES (?, ?)').run(answer, 'answer');
  db.query('INSERT INTO comment_reply_kinds (id, kind) VALUES (?, ?)').run(plan, 'plan');
  expect(() => db.query('INSERT INTO comment_reply_kinds (id, kind) VALUES (?, ?)').run('another', 'addendum')).toThrow('CHECK constraint failed');
  const kinds = () => db.query('SELECT id, kind FROM comment_reply_kinds ORDER BY rowid').all();

  const reopened = new SqliteCommentStore(db, held);
  expect(kinds()).toEqual([{ id: answer, kind: 'answer' }, { id: plan, kind: 'plan' }]);
  const addendum = run(() => reopened.addPost({ key: 'a', purpose: 'reply', text: `🤖: - For [this plan](${pending}), I propose seconds.`, at: 3 }));
  expect(kinds()).toEqual([{ id: answer, kind: 'answer' }, { id: plan, kind: 'plan' }, { id: addendum, kind: 'addendum' }]);
  // Opening it again changes nothing.
  new SqliteCommentStore(db, held);
  expect(kinds()).toHaveLength(3);
});

test('a post tried a moment ago is not one to make, until its conversation is sure to show it or the service said it would not', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'x', at: 100 }));
  expect(run(() => store.toPost(100))).toEqual([id]);
  run(() => store.recordPosting({ id, thereBefore: ['p0'], at: 100 }));
  expect([run(() => store.toPost(159)), run(() => store.post({ id, now: 159 })).mayHaveJustLanded]).toEqual([[], true]);
  expect([run(() => store.toPost(160)), run(() => store.post({ id, now: 160 })).mayHaveJustLanded]).toEqual([[id], false]);
  // What was there before its first try stands through every other.
  run(() => store.recordPosting({ id, thereBefore: ['p0', 'p1'], at: 200 }));
  expect(run(() => store.post({ id, now: 300 })).thereBefore).toEqual(['p0']);
  run(() => store.recordNotPosted(id));
  expect(run(() => store.toPost(201))).toEqual([id]);
  expect(run(() => store.post({ id, now: 201 })).thereBefore).toBeNull();
});

test('a post is recorded once, a refused one is not made, and an acknowledgement is never one to make', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'x', at: 2 }));
  run(() => store.recordPosted({ id, post: 'p1', url: 'u', at: 3 }));
  run(() => store.recordPosted({ id, post: 'p2', url: 'u', at: 4 }));
  expect(run(() => store.post({ id, now: 5 })).posted).toEqual(Option.some({ post: 'p1', url: 'u' }));
  expect([store.postedHere({ source: 's', post: 'p1' }), store.postedHere({ source: 's', post: 'p2' }), store.postedHere({ source: 'another', post: 'p1' })]).toEqual([true, false, false]);
  const refused = run(() => store.addPost({ key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- y', at: 6 }));
  run(() => store.recordRefused({ id: refused, why: 'no' }));
  expect([run(() => store.post({ id: refused, now: 7 })).refused, run(() => store.toPost(1000))]).toEqual(['no', []]);
  run(() => store.addPost({ key: 'a', purpose: 'acknowledgement', text: 'z', at: 8 }));
  expect(run(() => store.toPost(1000))).toEqual([]);
});

test('words are kept only while they wait: none in the database, and none in a file once they are told or posted', () => {
  const { store, db, files } = setUp();
  take(store, listing('1', 'a'));
  const [target] = run(() => store.toDeliver());
  const delivery = run(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'the words of a message', at: 2 }));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'the words of a reply', at: 3 }));
  expect(files.size).toBe(3);
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as ReadonlyArray<{ name: string }>) expect(JSON.stringify(db.query(`SELECT * FROM ${name}`).all())).not.toContain('the words of');
  run(() => store.recordTold({ id: delivery.id, at: 4 }));
  run(() => store.recordPosted({ id, post: 'p1', url: 'u', at: 5 }));
  expect([...files.keys()]).toEqual([]);
  expect(run(() => store.untold(target!))).toEqual(Option.none());
  // The same words handed over again find what was posted, with nothing kept of them.
  expect(run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'the words of a reply', at: 6 }))).toBe(id);
  expect([...files.keys()]).toEqual([]);
});

test("a reply sent back leaves the posts to make, waits for its target's next delivery with its words and why, and its words go once that is told; the comment's stay until it is answered", () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a'));
  const told = run(() => store.prepare({ target: A, events: ['a'], sentBack: [], message: 'm', at: 2 }));
  run(() => store.recordTold({ id: told.id, at: 3 }));
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: '🤖: a draft', at: 4 }));
  run(() => store.recordStyle({ id, style: { verdict: 'sent back', reasons: ['too long'] }, at: 5 }));
  expect(run(() => store.toPost(1000))).toEqual([]);
  expect(run(() => store.post({ id, now: 6 }))).toMatchObject({ text: '', style: { verdict: 'sent back', reasons: ['too long'] }, refused: null });
  expect(run(() => store.sentBackCount('a'))).toBe(1);
  const [target] = run(() => store.toDeliver());
  expect(run(() => store.sentBack(target!))).toMatchObject([{ post: id, event: { key: 'a' }, draft: '🤖: a draft', reasons: ['too long'] }]);
  const delivery = run(() => store.prepare({ target: A, events: [], sentBack: [id], message: 'sent back', at: 6 }));
  expect(run(() => store.sentBack(target!))).toEqual([]);
  // In one delivery, it is in no other.
  expect(fails(() => store.prepare({ target: A, events: [], sentBack: [id], message: 'again', at: 7 }))).toBe(true);
  run(() => store.recordTold({ id: delivery.id, at: 8 }));
  expect([...files.keys()]).toEqual(['event-a.json']);
  expect(run(() => store.toDeliver())).toEqual([]);
});

test('a style refusal leaves the comment unanswered until a reply is posted', () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a'));
  const passes = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'passes', at: 2 }));
  run(() => store.recordStyle({ id: passes, style: { verdict: 'passes', reasons: [] }, at: 3 }));
  expect(run(() => store.toPost(1000))).toEqual([passes]);
  expect(run(() => store.post({ id: passes, now: 4 }))).toMatchObject({ text: 'passes', style: { verdict: 'passes', reasons: [] } });
  expect(store.isAnswered('a')).toBe(false);
  const fails3 = run(() => store.addPost({ key: 'a', purpose: 'reply', text: '🤖: **Plan**\n- fails', at: 5 }));
  run(() => store.recordStyle({ id: fails3, style: { verdict: 'not posted', reasons: ['sent back twice', 'too long'] }, at: 6 }));
  expect(run(() => store.post({ id: fails3, now: 7 }))).toMatchObject({ refused: 'sent back twice; too long', style: { verdict: 'not posted' } });
  expect(store.isAnswered('a')).toBe(false);
  expect(run(() => store.sentBackCount('a'))).toBe(0);
  expect([...files.keys()].filter((name) => name.startsWith('post-'))).toEqual([`post-${passes}.md`]);
  // A verdict, once recorded, stands.
  run(() => store.recordStyle({ id: passes, style: { verdict: 'sent back', reasons: ['x'] }, at: 8 }));
  expect(run(() => store.post({ id: passes, now: 9 })).style).toEqual({ verdict: 'passes', reasons: [] });
  run(() => store.recordPosted({ id: passes, post: 'reply', url: 'u', at: 10 }));
  expect(store.isAnswered('a')).toBe(true);
});

test('titles kept in the Discord tables of 0.29.2 to 0.31.3 move whole into the tables every source shares, once', () => {
  const { store, db, held } = setUp();
  const discord = (key: string, post: string, thread: string): SourceEvent => ({ ...event(key, B), post, ref: JSON.stringify({ channel: 'C', message: post, thread }) });
  run(() => store.take({ source: 'discord', listing: { cursor: '1', events: [discord('starter', 'T1', 'T1'), discord('later', 'M2', 'T1'), discord('older', 'T2', 'T2')].map((e) => ({ event: e, before: false, conversation: e.post })), settles: [], watched: [], notes: [] }, classify: () => 'queued', at: 1 }));
  const posted = (key: string, text: string, post: string) => {
    const id = run(() => store.addPost({ key, purpose: 'reply', text, at: 2 }));
    run(() => store.recordPosted({ id, post, url: `https://example.invalid/${post}`, at: 3 }));
    return id;
  };
  const first = posted('starter', '🤖: - The starter answer.', 'R1');
  const second = posted('later', '🤖: - The later answer.', 'R2');
  const draft = run(() => store.addPost({ key: 'older', purpose: 'reply', text: '🤖: - A draft with a long title.', at: 2 }));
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
  db.query('INSERT INTO discord_title_suggestions VALUES (?, ?, ?, ?, ?, ?)').run('still-pending', second, 0, 'Read time', null, null);
  db.query('INSERT INTO discord_bot_titles VALUES (?, ?)').run('T1', legacy('T1', 'Reply timing'));
  const before = {
    suggestions: db.query('SELECT id, post_id, attempt, suggestion, finished_at, outcome FROM discord_title_suggestions ORDER BY rowid').all(),
    overflows: db.query('SELECT post_id, words FROM discord_overlong_titles').all(),
  };

  const reopened = new SqliteCommentStore(db, held);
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
  expect(run(() => reopened.post({ id: draft, now: 5 }))).toMatchObject({ overlongTitleWords: 5 });
  // Opening it again changes nothing.
  new SqliteCommentStore(db, held);
  expect(all('SELECT id FROM comment_title_suggestions ORDER BY rowid')).toEqual([{ id: 'renamed-once' }, { id: 'still-pending' }]);
  expect(run(() => reopened.titles.pending())).toEqual(['still-pending']);
});

// ------------------------------------------------------------------------------------------------- handing over again

/** A delivery of the comments `keys`, prepared, dispatched and told at `at`. */
const toldAt = (store: SqliteCommentStore, keys: ReadonlyArray<string>, at: number) => {
  const delivery = run(() => store.prepare({ target: A, events: keys, sentBack: [], message: `the delivery of ${keys.join(', ')}`, at }));
  run(() => store.recordDispatch({ id: delivery.id, at }));
  run(() => store.recordTold({ id: delivery.id, at }));
  return delivery.id;
};
const triesOf = (store: SqliteCommentStore, key: string) => Option.map(run(() => store.openComment(key)), (open) => open.tries);

test('a comment told the first time is open, its words kept, until a reply to it is posted; an approval never is', () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a', { ...event('b'), kind: 'plan approved' }));
  toldAt(store, ['a', 'b'], 2);
  expect([...files.keys()]).toEqual(['event-a.json']);
  expect([triesOf(store, 'a'), triesOf(store, 'b')]).toEqual([Option.some(1), Option.none()]);
  expect(Option.getOrThrow(run(() => store.openComment('a'))).event).toMatchObject({ key: 'a', text: 'the words of a' });
  const id = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'an answer', at: 3 }));
  run(() => store.recordPosted({ id, post: 'p', url: 'u', at: 4 }));
  expect([...files.keys()]).toEqual([]);
  expect(triesOf(store, 'a')).toEqual(Option.none());
});

test('a comment is due a minute after its newest request stalls, not before; a draft, a try not yet told or a reply waiting to be posted holds it back', () => {
  const { store } = setUp();
  take(store, listing('1', 'a', 'b'));
  toldAt(store, ['a', 'b'], 10);
  // b's run gave a draft, sent back: its redraft is asked for in a delivery not told yet.
  const draft = run(() => store.addPost({ key: 'b', purpose: 'reply', text: 'a draft', at: 20 }));
  run(() => store.recordStyle({ id: draft, style: { verdict: 'sent back', reasons: ['too long'] }, at: 21 }));
  const due = 10 + TRY_UNANSWERED_AFTER_SECONDS;
  expect(run(() => store.toHandOverAgain(due - 1))).toEqual([]);
  expect(run(() => store.toHandOverAgain(due))).toEqual(['a']);
  // Its next try is a delivery of its own, the same however often it is prepared.
  const again = Option.getOrThrow(run(() => store.handOverAgain({ key: 'a', try: 2, message: 'a again', at: due })));
  expect(run(() => store.handOverAgain({ key: 'a', try: 2, message: 'a again', at: due }))).toEqual(Option.some(again));
  expect(run(() => store.handOverAgain({ key: 'a', try: 3, message: 'a again', at: due }))).toEqual(Option.none());
  // Until it is told, it holds the comment back, however long that takes.
  expect(run(() => store.toHandOverAgain(due + 10_000))).toEqual([]);
  const [target] = run(() => store.toDeliver());
  expect(run(() => store.untold(target!))).toEqual(Option.some({ id: again, target: A, message: 'a again' }));
  expect(run(() => store.deliveryEvents(again)).map((e) => e.key)).toEqual(['a']);
  run(() => store.recordDispatch({ id: again, at: due + 2 }));
  run(() => store.recordTold({ id: again, at: due + 2 }));
  expect(triesOf(store, 'a')).toEqual(Option.some(2));
  expect(run(() => store.toHandOverAgain(due + 2 + TRY_UNANSWERED_AFTER_SECONDS - 1))).toEqual([]);
  expect(run(() => store.toHandOverAgain(due + 2 + TRY_UNANSWERED_AFTER_SECONDS))).toEqual(['a']);
  // A reply handed over just before the try was sent, and waiting to be posted, holds it back too.
  run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'a late reply', at: due + 1 }));
  expect(run(() => store.toHandOverAgain(due + 2 + TRY_UNANSWERED_AFTER_SECONDS + 1000))).toEqual([]);
});

test('after the last try the note is kept once, closes the comment and answers nothing: a reply after it is taken and posted', () => {
  const { store, files } = setUp();
  take(store, listing('1', 'a'));
  toldAt(store, ['a'], 10);
  const due = 10 + TRY_UNANSWERED_AFTER_SECONDS;
  expect(run(() => store.noteNoReply({ key: 'a', text: '🤖: no reply', at: due - 1 }))).toEqual(Option.none());
  const note = Option.getOrThrow(run(() => store.noteNoReply({ key: 'a', text: '🤖: no reply', at: due })));
  expect(run(() => store.noteNoReply({ key: 'a', text: '🤖: no reply', at: due + 5 }))).toEqual(Option.some(note));
  expect([...files.keys()]).toEqual([`post-${note}.md`]);
  expect([triesOf(store, 'a'), run(() => store.toHandOverAgain(due + 10_000))]).toEqual([Option.none(), []]);
  expect(run(() => store.toPost(due))).toEqual([note]);
  expect(run(() => store.post({ id: note, now: due }))).toMatchObject({ purpose: 'note', text: '🤖: no reply' });
  run(() => store.recordPosted({ id: note, post: 'p1', url: 'u1', at: due + 1 }));
  expect([store.isAnswered('a'), store.unansweredComments('s').length]).toEqual([false, 1]);
  const reply = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'an answer', at: due + 2 }));
  run(() => store.recordPosted({ id: reply, post: 'p2', url: 'u2', at: due + 3 }));
  expect(store.isAnswered('a')).toBe(true);
});

test('a comment in a conversation of the dispatch experiment gets no try: its turns are never repeated', () => {
  const { store, files } = setUp({ evaluate: () => Effect.succeed('native' as const) });
  take(store, listing('1', 'a'));
  const [queue] = run(() => store.toDeliver());
  const delivery = run(() => store.prepare({ queue: queue!, target: A, events: ['a'], sentBack: [], message: 'm', at: 2 }));
  run(() => store.recordTold({ id: delivery.id, at: 3 }));
  expect([triesOf(store, 'a'), run(() => store.toHandOverAgain(10_000)), [...files.keys()]]).toEqual([Option.none(), [], []]);
});

test('what the sweep finds is taken once, as a listing takes it, and moves no cursor', () => {
  const { store } = setUp();
  take(store, listing('1', 'a'));
  const found = (key: string) => ({ event: event(key), before: false, conversation: 'one' });
  const sweep = () => run(() => store.takeMissed({ source: 's', events: [found('a'), found('b')], classify: () => 'queued', at: 2 }));
  expect(sweep()).toEqual(['b']);
  expect(sweep()).toEqual([]);
  expect(run(() => store.cursorOf('s'))).toEqual(Option.some('1'));
  expect([store.isKnown('a'), store.isKnown('b'), store.isKnown('c')]).toEqual([true, true, false]);
  expect(keysOf(store)).toEqual(['a', 'b']);
});

/** Makes the posts table again as 0.31.11 had it, its rows kept: a post is a reply, an acknowledgement or an edit. */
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

test.each([{ enforced: false }, { enforced: true }])('posts kept by 0.31.11 move whole into a table that allows a note, with its index, view and trigger, once (foreign keys enforced: $enforced)', ({ enforced }) => {
  const { store, db, held } = setUp();
  take(store, listing('1', 'a'));
  const answer = run(() => store.addPost({ key: 'a', purpose: 'reply', text: 'an answer', at: 2 }));
  run(() => store.recordStyle({ id: answer, style: { verdict: 'passes', reasons: [] }, at: 3 }));
  const start = run(() => store.addPost({ key: 'a', purpose: 'acknowledgement', text: 'started', at: 4 }));
  postsAsBefore(db);
  const keepNote = () => db.query("INSERT INTO comment_posts (id, key, purpose, added_at) VALUES ('n', 'a', 'note', 5)").run();
  expect(keepNote).toThrow('CHECK constraint failed');
  db.run(`PRAGMA foreign_keys = ${enforced ? 'ON' : 'OFF'}`);
  new SqliteCommentStore(db, held);
  expect(db.query('SELECT id, purpose FROM comment_posts ORDER BY rowid').all()).toEqual([{ id: answer, purpose: 'reply' }, { id: start, purpose: 'acknowledgement' }]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (tbl_name = 'comment_posts' OR type = 'view') ORDER BY name").all()).toEqual([
    { name: 'comment_completions' }, { name: 'comment_posts' }, { name: 'comment_posts_posted' }, { name: 'comment_run_answer' },
  ]);
  expect([db.query('PRAGMA foreign_keys').get(), db.query('PRAGMA foreign_key_check').all()]).toEqual([{ foreign_keys: enforced ? 1 : 0 }, []]);
  keepNote();
  // Opening it again changes nothing.
  new SqliteCommentStore(db, held);
  expect(db.query('SELECT id FROM comment_posts ORDER BY rowid').all()).toEqual([{ id: answer }, { id: start }, { id: 'n' }]);
});
