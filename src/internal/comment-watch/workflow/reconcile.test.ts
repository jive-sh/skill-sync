import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { DispatchExperiment } from '../dispatch/experiment';
import { t3Only } from '../fakes/fake-t3.test';
import type { IHeld } from '../held';
import { targetKey } from '../key';
import { PROGRESS_EVERY_SECONDS } from '../progress';
import { ACKNOWLEDGEMENT, EYES_REPLY } from '../protocol';
import { Refused, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type SettleSignal, type SourceEvent, type ThreadPost, type ThreadSnapshot } from '../source/interface';
import { keptOpen } from '../source/kept-open';
import { untitled } from '../source/untitled';
import { emptyDatabase, openStore } from '../fakes/opened-store.test';
import type { ThreadRequest } from '../store/interface';
import type { WorkerReport } from '../worker';
import { missingTasks, reconcile, type MissingTask } from './reconcile';

const target = { kind: 'project', id: 'p' } as const;
const noValue = Option.getOrNull(Option.none());
const comment: SourceEvent = {
  key: 'question', kind: 'comment', post: 'asked', target, ref: '{}', url: 'https://example.invalid/asked', title: 'A title', text: 'clanker why?',
  where: noValue, conversation: noValue, opening: noValue, acknowledgementLine: noValue,
};
const approval: SourceEvent = { ...comment, key: 'approval', kind: 'plan approved', post: 'vote', text: '**Plan**\n- Fix it.' };
const complete: SettleSignal = { key: 'complete', discussion: 'thread', conversation: 'thread', ref: '{"read":1}', target, url: 'https://example.invalid', said: 'clanker COMPLETE' };

const post = (id: string, text: string, more: Partial<ThreadPost> = {}): ThreadPost => ({ ...THREAD_POST_DEFAULTS, post: id, text, url: `https://example.invalid/${id}`, author: 'someone', mine: false, ...more });
const bots = (id: string, words: string): ThreadPost => post(id, `🤖: ${words}`, { mine: true, author: 'the bot' });
const asked = post('asked', 'clanker why?');
const plan: ThreadPost = { ...bots('plan', '**Plan**\n- Fix it.'), approvalKey: Option.some('approval') };
const started = bots('started', ACKNOWLEDGEMENT);
const checkIn = bots('hour', '1 hour check-in:\n- Done: a part.\n- Remaining: the rest.');
const thread = (posts: ReadonlyArray<ThreadPost>, closed = false): ThreadSnapshot => ({ discussion: 'thread', conversation: 'thread', ref: '{"read":2}', posts, closed });

const request = (event: SourceEvent, more: Partial<ThreadRequest> = {}): ThreadRequest => ({
  conversation: 'thread', event: { ...event, source: 'slack' }, delivery: 'delivery', assignment: 't3', handedOver: 'told', replied: false, startMessageKept: true, checkInsStopped: false, ...more,
});

test.each<{ name: string; posts: ReadonlyArray<ThreadPost>; request: ThreadRequest; settled?: boolean; closed?: boolean; tasks: ReadonlyArray<MissingTask['task']> }>([
  { name: 'a request with nothing after it', posts: [asked], request: request(comment), tasks: ['report'] },
  { name: 'a request with only a 👀 and a person’s words after it', posts: [asked, post('eyes', EYES_REPLY, { mine: true }), post('more', 'any news?')], request: request(comment), tasks: ['report'] },
  { name: 'a request answered after it', posts: [asked, bots('answer', '- Because.')], request: request(comment), tasks: [] },
  { name: 'a request with an answer only before it', posts: [bots('answer', '- Because.'), asked], request: request(comment), tasks: ['report'] },
  { name: 'a request someone else’s 🤖: answers', posts: [asked, post('answer', '🤖: - Because.')], request: request(comment), tasks: ['report'] },
  { name: 'a request with a reply kept that the read is too old to show', posts: [asked], request: request(comment, { replied: true }), tasks: [] },
  { name: 'a request the thread does not show', posts: [post('other', 'hello')], request: request(comment), tasks: [] },
  { name: 'a comment withdrawn before it was sent', posts: [asked], request: request(comment, { handedOver: 'never sent' }), tasks: [] },
  { name: 'an unanswered comment in a settled discussion', posts: [asked], request: request(comment), settled: true, tasks: ['fixed reply'] },
  { name: 'an unanswered comment in a settled discussion that is closed', posts: [asked], request: request(comment), settled: true, closed: true, tasks: [] },
  { name: 'an approval in a settled discussion', posts: [plan], request: request(approval), settled: true, tasks: [] },
  { name: 'an approved plan nothing says is started', posts: [plan], request: request(approval, { startMessageKept: false }), tasks: ['start message', 'report'] },
  { name: 'an approved plan whose start message is shown', posts: [plan, started], request: request(approval, { startMessageKept: false }), tasks: ['report'] },
  { name: 'an approved plan underway with its check-ins stopped', posts: [plan, started, checkIn], request: request(approval, { checkInsStopped: true }), tasks: ['check-in', 'report'] },
  { name: 'an approved plan with its check-ins stopped, where the bot said nothing yet', posts: [plan], request: request(approval, { checkInsStopped: true }), tasks: ['report'] },
  { name: 'an approved plan that is done', posts: [plan, started, checkIn, bots('done', '- Done in a commit.')], request: request(approval, { checkInsStopped: true }), tasks: [] },
  { name: 'an approval withdrawn before it was sent', posts: [plan], request: request(approval, { handedOver: 'never sent' }), tasks: ['delivery'] },
  { name: 'an approval withdrawn after it was sent', posts: [plan], request: request(approval, { handedOver: 'withdrawn' }), tasks: ['report'] },
  { name: 'an approval of a plan another approval stands for now', posts: [{ ...plan, approvalKey: Option.some('another') }], request: request(approval), tasks: [] },
  { name: 'an approval of a plan without an approval key', posts: [bots('plan', '**Plan**\n- Fix it.')], request: request(approval), tasks: [] },
])('$name still needs: $tasks', ({ posts, request, settled = false, closed = false, tasks }) => {
  expect<ReadonlyArray<MissingTask['task']>>(missingTasks({ thread: thread(posts, closed), settled, requests: [request] }).map(({ task }) => task)).toEqual(tasks);
});

const run = <A, E>(f: () => Effect.fn.Return<A, E>): A => Effect.runSync(Effect.gen(f));
const TOLD_AT = 3;
const NOW = 100;

/** A store with `event` found in the thread, and polls of that thread as `posts` have it. */
const setUp = ({ event, authorize = Option.none(), harness = 't3' }: { readonly event: SourceEvent; readonly authorize?: ICommentSource['authorize']; readonly harness?: 't3' | 'custom' }) => {
  const files = new Map<string, string>();
  const held: IHeld = {
    has: (name) => files.has(name),
    read: (name) => Option.getOrThrow(Option.fromUndefinedOr(files.get(name))), write: ({ name, text }) => { files.set(name, text); }, remove: (name) => { files.delete(name); },
  };
  const experiment = harness === 't3' ? t3Only : new DispatchExperiment({ flags: { *variant() { return harness; } }, variants: new Set(['t3', harness]) });
  const store = openStore(emptyDatabase(), held, experiment);
  const source: ICommentSource = {
    ...SOURCE_DEFAULTS, ...untitled, ...keptOpen, settings: [], id: 'slack', maxPostBytes: Option.none(),
    authorize,
    *newSince() { return { events: [], cursor: '', notes: [], watched: [], settles: [], threads: [] }; },
    *showReceived() { return { changed: 0, failed: [] }; },
    *removeNotices() { return { removed: 0, failed: [] }; },
    *thread() { return []; },
    *reply() { return yield* Effect.fail(new Refused({ service: 'example', status: Option.some(403), plain: 'no', reason: 'no' })); },
  };
  const listing = { cursor: '1', events: [{ event, before: false, reopens: false, conversation: 'thread' }], settles: [], threads: [], watched: [], notes: [] };
  run(() => store.take({ source: source.id, listing, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(), at: 1 }));
  return {
    store, source,
    prepare: () => run(() => store.prepare({ queue: Option.none(), target, events: [event.key], sentBack: [], message: 'the request', at: 2 })).id,
    tell(id: string) {
      run(() => store.recordDispatch({ id, at: TOLD_AT, exclusive: false }));
      run(() => store.recordTold({ id, at: TOLD_AT }));
    },
    signal: () => run(() => store.take({ source: source.id, listing: { ...listing, events: [], settles: [complete] }, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(), at: 4 })),
    poll: (snapshot: ThreadSnapshot, now = NOW) => Effect.runSync(reconcile({ store, source, threads: [snapshot], tag: 'clanker', now: () => now })),
    dueReports: (now = NOW) => run(() => store.remindersDue(now, [source])),
  };
};
const working = (state: WorkerReport['worker']['state']): WorkerReport => ({
  worker: { attempt: 1, owner: 'owner', task: 'task', node: 'node', provider: 'provider', thread: 'worker-thread', run: 'run', state }, firstRun: 'run',
});

test('a request a harness was handed that nothing answers has its report asked for once, however often the thread is read', () => {
  const { store, prepare, tell, poll, dueReports } = setUp({ event: comment, harness: 'custom' });
  tell(prepare());
  expect(dueReports()).toEqual([]);
  expect(poll(thread([asked]))).toEqual(['1 missing report queued']);
  expect(dueReports()).toEqual(['question']);
  expect(poll(thread([asked]))).toEqual([]);
  expect(dueReports()).toEqual(['question']);
  expect(run(() => store.toPost(NOW))).toEqual([]);
});

test('a settled discussion whose thread is not closed is queued to settle once, with what its source needs now; a closed one is not', () => {
  const { store, signal, poll } = setUp({ event: comment });
  signal();
  run(() => store.settlements.finish({ key: complete.key, outcome: 'resolved', settled: true, at: 5 }));
  const pending = () => run(() => store.settlements.pending(Option.some(NOW)));
  expect(poll(thread([], true))).toEqual([]);
  expect(pending()).toEqual([]);
  expect(poll(thread([]))).toEqual(['1 missing settle queued']);
  expect(pending()).toEqual(['complete']);
  expect(Option.getOrThrow(run(() => store.settlements.get('complete', Option.none()))).ref).toBe('{"read":2}');
  expect(poll(thread([]))).toEqual([]);
  expect(pending()).toEqual(['complete']);
});

test('an approved plan handed over with nothing saying so gets one start message', () => {
  const { store, prepare, tell, poll } = setUp({ event: approval });
  tell(prepare());
  const toPost = () => run(() => store.toPost(NOW));
  expect(toPost()).toEqual([]);
  expect(poll(thread([plan]))).toEqual(['1 missing start message queued']);
  const queued = toPost();
  expect(queued).toHaveLength(1);
  expect(run(() => store.post({ id: Option.getOrThrow(EffectArray.head(queued)), now: NOW }))).toMatchObject({ fixed: Option.some('fixed start message'), text: `🤖: ${ACKNOWLEDGEMENT}` });
  expect(poll(thread([plan]))).toEqual([]);
  expect(toPost()).toEqual(queued);
});

test('a comment handed to an agent before its discussion was settled, with no answer, gets one fixed reply', () => {
  const { store, prepare, tell, signal, poll } = setUp({ event: comment });
  tell(prepare());
  signal();
  expect(poll(thread([asked]))).toEqual(['1 missing fixed reply queued']);
  const queued = run(() => store.toPost(NOW));
  expect(queued).toHaveLength(1);
  expect(run(() => store.post({ id: Option.getOrThrow(EffectArray.head(queued)), now: NOW }))).toMatchObject({ fixed: Option.some('fixed reply in a settled discussion') });
  expect(poll(thread([asked]))).toEqual([]);
  expect(run(() => store.toPost(NOW))).toEqual(queued);
});

test('a plan its thread shows underway, with its check-ins stopped, has them asked for again', () => {
  const { store, prepare, tell, poll } = setUp({ event: approval });
  tell(prepare());
  const claim = run(() => store.reportWorker({ key: 'approval', report: working('running'), tag: 'clanker', at: 10 }));
  if (!('id' in claim)) throw new Error(JSON.stringify(claim));
  run(() => store.recordPosted({ id: claim.id, post: 'started', url: 'https://example.invalid/started', at: 10 }));
  run(() => store.progress.stop({ key: 'approval', attempt: 1, now: 20 }));
  const overdue = 10 + PROGRESS_EVERY_SECONDS;
  const pending = () => run(() => store.progress.pending(overdue));
  expect(pending()).toEqual([]);
  expect(poll(thread([plan, started]), overdue)).toEqual(['1 missing check-in queued']);
  expect(pending()).toEqual(['approval']);
  expect(poll(thread([plan, started]), overdue)).toEqual([]);
  expect(pending()).toEqual(['approval']);
});

test('an approved plan whose handoff was withdrawn before it was sent is delivered again, once, only while its place takes it', () => {
  let allowed = false;
  const { store, prepare, poll } = setUp({
    event: approval,
    authorize: Option.some(function* () { if (!allowed) return yield* Effect.fail(new Refused({ service: 'example', status: Option.some(403), plain: 'no', reason: 'no' })); }),
  });
  const id = prepare();
  run(() => store.withdraw({ id, keys: ['approval'], whole: true, at: 3 }));
  const deliverable = () => run(() => store.toDeliver());
  expect(deliverable()).toEqual([]);
  expect(poll(thread([plan]))).toEqual([]);
  expect(deliverable()).toEqual([]);
  allowed = true;
  expect(poll(thread([plan]))).toEqual(['1 missing delivery queued']);
  expect(deliverable()).toEqual([targetKey(target)]);
  expect(run(() => store.undelivered(targetKey(target), Option.none())).map(({ event }) => event)).toMatchObject([{ key: 'approval', text: plan.text }]);
  expect(poll(thread([plan]))).toEqual([]);
  expect(deliverable()).toEqual([targetKey(target)]);
});

test('a thread that says work is underway whose worker turn was cut off has its owner asked for a report once', () => {
  const { store, prepare, tell, poll, dueReports } = setUp({ event: approval });
  tell(prepare());
  const claim = run(() => store.reportWorker({ key: 'approval', report: working('running'), tag: 'clanker', at: 10 }));
  if (!('id' in claim)) throw new Error(JSON.stringify(claim));
  run(() => store.recordPosted({ id: claim.id, post: 'started', url: 'https://example.invalid/started', at: 10 }));
  expect(poll(thread([plan, started]))).toEqual([]);
  run(() => store.reportWorker({ key: 'approval', report: working('cancelled'), tag: 'clanker', at: 20 }));
  expect(dueReports()).toEqual([]);
  expect(poll(thread([plan, started]))).toEqual(['1 missing report queued']);
  expect(dueReports()).toEqual(['approval']);
  expect(poll(thread([plan, started]))).toEqual([]);
  expect(dueReports()).toEqual(['approval']);
});

test('reconcile preserves the source receiver when calling authorize', () => {
  const { store, prepare, source } = setUp({ event: approval });
  class BoundSource implements ICommentSource {
    readonly id = source.id;
    readonly settings = source.settings;
    readonly maxPostBytes = source.maxPostBytes;
    readonly replyFormat = source.replyFormat;
    readonly acceptsReminder = source.acceptsReminder;
    readonly awaitsListing = source.awaitsListing;
    readonly clearReceived = source.clearReceived;
    readonly images = source.images;
    readonly removeDeletedImage = source.removeDeletedImage;
    readonly prepareReply = source.prepareReply;
    readonly allow = true;
    readonly authorize = Option.some(function* (this: BoundSource) {
      if (!this.allow) return yield* Effect.fail(new Refused({ service: 'example', status: Option.some(403), plain: 'no', reason: 'no' }));
    });
    titleContext = source.titleContext;
    applyTitle = source.applyTitle;
    settle = source.settle;
    noticePlace = source.noticePlace;
    newSince = source.newSince;
    showReceived = source.showReceived;
    removeNotices = source.removeNotices;
    thread = source.thread;
    reply = source.reply;
  }
  const bound: ICommentSource = new BoundSource();
  const id = prepare();
  run(() => store.withdraw({ id, keys: ['approval'], whole: true, at: 3 }));
  expect(Effect.runSync(reconcile({ store, source: bound, threads: [thread([plan])], tag: 'clanker', now: () => NOW }))).toEqual(['1 missing delivery queued']);
});
