import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import type { Assignment } from '../dispatch/experiment';
import { emptyDatabase, openStore } from '../fakes/opened-store.test';
import type { IHeld } from '../held';
import { targetKey } from '../key';
import type { SourceEvent } from '../source/interface';
import type { SqliteCommentStore } from './impl';
import { ADD_POST_DEFAULTS } from './interface';
import { REMINDER_INTERVAL_SECONDS } from './reminders';

const run = <A, E>(effect: () => Effect.fn.Return<A, E>) => Effect.runSync(Effect.gen(effect));
const target = { kind: 'project', id: 'project' } as const;
const harness = 'slack:reviewer';
const NULL = Option.getOrNull(Option.none());
const event = (key: string, kind: SourceEvent['kind'], root = 'root'): SourceEvent => ({
  key, kind, post: key, target, ref: JSON.stringify({ team: 't', bot: 'b', channel: 'c', root, thread: root, message: key }),
  url: 'https://example.invalid', title: '', text: 'Review the changes.', where: NULL, conversation: NULL,
  opening: NULL, acknowledgementLine: NULL,
});

const setup = (source = 'slack', assignment: Assignment = harness) => {
  const db = emptyDatabase();
  const files = new Map<string, string>();
  const held: IHeld = {
    has: name => files.has(name), read: name => Option.getOrThrow(Option.fromUndefinedOr(files.get(name))),
    write: ({ name, text }) => { files.set(name, text); }, remove: name => { files.delete(name); },
  };
  const open = (choice: Assignment) => openStore(db, held, { *assignmentOf() { return choice; } });
  const store = open(assignment);
  const take = (watch: SqliteCommentStore, ...events: SourceEvent[]) => run(() => watch.take({
    source, at: 1, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(),
    listing: { cursor: '1', notes: [], watched: [], settles: [], threads: [], events: events.map(event => ({ event, before: false, reopens: false, conversation: event.ref })) },
  }));
  const sources = [{ id: source, acceptsReminder: () => true }];
  return { db, store, take, open, sources };
};

const prepare = (store: SqliteCommentStore, queue: string, events: string[], sentBack: string[] = []) =>
  run(() => store.prepare({ target, queue: Option.some(queue), events, sentBack, message: '', at: 2 }));
const original = (store: SqliteCommentStore, id: string) => Option.getOrThrow(run(() => store.dispatch.original(id)));

test.each(['slack', 'discord'])('%s decisions keep the named conversation across a split change', source => {
  const { store, take, open, sources } = setup(source);
  take(store, event('request', 'comment'));
  const queue = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  expect(queue).not.toBe(targetKey(target));
  const first = prepare(store, queue, ['request']);
  const session = original(store, first.id).session;
  run(() => store.recordTold({ id: first.id, at: 3 }));
  const next = open('t3');
  take(next, event('approve', 'plan approved'), event('reject', 'plan rejected'));
  expect(run(() => next.toDeliver())).toEqual([queue]);
  for (const key of ['approve', 'reject']) {
    expect(run(() => next.dispatch.assignmentFor(key))).toEqual(Option.some(harness));
    const { id } = prepare(next, queue, [key]);
    expect(original(next, id)).toMatchObject({ key, assignment: harness, session, queue });
    run(() => next.recordTold({ id, at: 4 }));
  }
  expect(run(() => next.remindersDue(1000, sources))).not.toContain('reject');
});

test('a verdict seen first binds the harness and a refusal or style redraft can only request a report', () => {
  const { store, take, sources } = setup();
  take(store, event('approve', 'plan approved'));
  const queue = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  const { id } = prepare(store, queue, ['approve']);
  const { session } = original(store, id);
  run(() => store.recordDispatch({ id, at: 3, exclusive: true }));
  run(() => store.dispatch.refuseDraft({ delivery: id, key: 'approve', reason: 'missing bullets', at: 4 }));
  run(() => store.recordTold({ id, at: 5 }));
  expect(run(() => store.remindersDue(5, sources))).toEqual(['approve']);
  const reminder = Option.getOrThrow(run(() => store.remind({ key: 'approve', now: 5, tag: Option.none(), sources })));
  expect(reminder.target).toBe(queue);
  expect(original(store, reminder.delivery)).toMatchObject({ assignment: harness, reminder: true, session, queue });
  const { message } = Option.getOrThrow(run(() => store.untold(queue)));
  expect(message).toContain('missing bullets');
  expect(message).toContain('Do not start');
  expect(message).not.toMatch(/t3_thread|delegate_task|Claim|worker/);
  run(() => store.recordDispatch({ id: reminder.delivery, at: 6, exclusive: true }));
  const post = run(() => store.addPost({ ...ADD_POST_DEFAULTS, key: 'approve', text: '- A report.', at: 7, purpose: 'reply' }));
  run(() => store.recordTold({ id: reminder.delivery, at: 8 }));
  run(() => store.recordStyle({ id: post, at: 9, style: { verdict: 'sent back', reasons: ['unclear'] } }));
  expect(run(() => store.remindersDue(1000, sources))).toEqual([]);
  expect(run(() => store.sentBack(queue))).toMatchObject([{ post, reasons: ['unclear'] }]);
  const correction = prepare(store, queue, [], [post]);
  expect(original(store, correction.id)).toMatchObject({ assignment: harness, key: 'approve', session, queue });
});

test.each(['native', 'custom', 't3'] as const)('a %s drafting assignment keeps worker approvals', choice => {
  const { store, take, sources } = setup('slack', choice);
  take(store, event('request', 'comment'), event('approve', 'plan approved'));
  expect(run(() => store.dispatch.assignmentFor('approve'))).toEqual(Option.none());
  const { id } = prepare(store, targetKey(target), ['approve']);
  run(() => store.recordTold({ id, at: 5 }));
  const now = REMINDER_INTERVAL_SECONDS + 5;
  const reminder = Option.getOrThrow(run(() => store.remind({ key: 'approve', now, tag: Option.none(), sources })));
  expect(reminder.target).toBe(targetKey(target));
  expect(Option.getOrThrow(run(() => store.untold(reminder.target))).message).toContain('t3_thread_send');
});

test.each(['queued', 'prepared', 'ambiguous', 'told'] as const)('legacy %s decisions recover without replaying a possible handoff', state => {
  const { db, store, take, open, sources } = setup();
  take(store, event('approve', 'plan approved'));
  const queue = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  db.run("DELETE FROM comment_routes WHERE key = 'approve'");
  db.run("UPDATE comments SET target_key = ? WHERE key = 'approve'", [targetKey(target)]);
  const prepared: Option.Option<ReturnType<typeof prepare>> = state === 'queued' ? Option.none() : Option.some(prepare(store, targetKey(target), ['approve']));
  if (Option.isSome(prepared) && (state === 'told' || state === 'ambiguous')) run(() => store.recordDispatch({ id: prepared.value.id, at: 3, exclusive: false }));
  if (Option.isSome(prepared) && state === 'told') {
    run(() => store.recordTold({ id: prepared.value.id, at: 4 }));
    expect(Option.isSome(run(() => store.remind({ key: 'approve', now: 1000, tag: Option.none(), sources })))).toBe(true);
  }
  open('t3');
  const next = open('t3');
  expect(run(() => next.dispatch.assignmentFor('approve'))).toEqual(Option.some(harness));
  if (state === 'queued' || state === 'prepared') {
    expect(run(() => next.toDeliver())).toEqual([queue]);
    const { id } = Option.getOrElse(prepared, () => prepare(next, queue, ['approve']));
    expect(original(next, id)).toMatchObject({ assignment: harness, queue, dispatched: NULL });
  } else {
    expect(run(() => next.toDeliver())).toEqual([]);
    if (state === 'told') {
      expect(run(() => next.remindersDue(1001, sources))).toEqual([]);
      const plan = event('approve', 'plan approved');
      const request = Option.getOrThrow(EffectArray.head(run(() => next.threadRequests('slack', plan.ref))));
      expect(run(() => next.requestReport(request, plan.text, 1001))).toBeTrue();
    }
    expect(run(() => next.remindersDue(1001, sources))).toEqual(['approve']);
    const { delivery } = Option.getOrThrow(run(() => next.remind({ key: 'approve', now: 1001, tag: Option.none(), sources })));
    expect(original(next, delivery)).toMatchObject({ assignment: harness, queue, reminder: true });
    expect(Option.getOrThrow(run(() => next.untold(queue))).message).toContain('Do not start');
    expect(db.query('SELECT told_at FROM comment_deliveries WHERE id = ?').get(Option.getOrThrow(prepared).id))
      .toEqual({ told_at: state === 'told' ? 4 : NULL });
  }
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('a prepared legacy batch separates named decisions without losing other work or reopening a withdrawal', () => {
  const { db, store, take, open } = setup();
  take(store, event('approve', 'plan approved'));
  const queue = Option.getOrThrow(EffectArray.head(run(() => store.toDeliver())));
  // A pre-upgrade instance prepared other comments in the same target batch.
  const fallback = open('t3');
  take(fallback, event('other', 'comment', 'second'), event('withdrawn', 'comment', 'third'));
  db.run("DELETE FROM comment_routes WHERE key = 'approve'");
  db.run("UPDATE comments SET target_key = ? WHERE key = 'approve'", [targetKey(target)]);
  const { id } = prepare(fallback, targetKey(target), ['approve', 'other', 'withdrawn']);
  run(() => fallback.withdraw({ id, keys: ['withdrawn'], whole: false, at: 3 }));
  const next = open('t3');
  expect(new Set(run(() => next.toDeliver()))).toEqual(new Set([queue, targetKey(target)]));
  expect(run(() => next.undelivered(targetKey(target))).map(item => item.event.key)).toEqual(['other']);
  expect(run(() => next.undelivered(queue)).map(item => item.event.key)).toEqual(['approve']);
  const named = prepare(next, queue, ['approve']);
  expect(original(next, named.id).assignment).toBe(harness);
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('a worker already bound to an approval keeps its task during legacy recovery', () => {
  const { db, store, take, open } = setup();
  take(store, event('approve', 'plan approved'));
  db.run("DELETE FROM comment_routes WHERE key = 'approve'");
  db.run("UPDATE comments SET target_key = ? WHERE key = 'approve'", [targetKey(target)]);
  const { id } = prepare(store, targetKey(target), ['approve']);
  run(() => store.recordDispatch({ id, at: 3, exclusive: false }));
  run(() => store.recordTold({ id, at: 4 }));
  db.run(`INSERT INTO discord_attempts (key, attempt, owner, task, node, provider, thread, run, state, reported_at)
    VALUES ('approve', 1, 'owner', 'task', 'node', 'provider', 'thread', 'run', 'running', 5)`);
  const next = open('t3');
  expect(run(() => next.dispatch.assignmentFor('approve'))).toEqual(Option.none());
  expect(run(() => next.toDeliver())).toEqual([]);
  expect(db.query('SELECT task FROM discord_attempts').get()).toEqual({ task: 'task' });
});

test('assignmentFor returns Some for routed keys and None for unrouted keys', () => {
  const { store, take } = setup();
  take(store, event('request', 'comment'));
  expect(run(() => store.dispatch.assignmentFor('request'))).toEqual(Option.some(harness));
  expect(run(() => store.dispatch.assignmentFor('missing'))).toEqual(Option.none());
});
