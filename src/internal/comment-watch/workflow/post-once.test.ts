/** Making one post, without the workflow around it: what decides whether it is made, found made, or tried again. */
import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import type { IHeld } from '../held';
import { pullsPlace } from '../fakes/places.test';
import { t3Only } from '../fakes/fake-t3.test';
import { emptyDatabase, openStore } from '../fakes/opened-store.test';
import { NO_NEW_SINCE_OPTIONS, THREAD_POST_DEFAULTS } from '../source/interface';
import { ADD_POST_DEFAULTS, THREAD_SHOWS_A_POST_AFTER_SECONDS } from '../store/interface';
import { postOnce } from './post-once';
import { postParts } from './post-parts';

const setUp = async () => {
  const place = pullsPlace();
  const source = place.source();
  await Effect.runPromise(Effect.gen(() => source.newSince(Option.none(), NO_NEW_SINCE_OPTIONS)));
  place.later();
  place.comment('a question');
  const listing = await Effect.runPromise(Effect.gen(() => source.newSince(Option.none(), NO_NEW_SINCE_OPTIONS)));
  const files = new Map<string, string>();
  const held: IHeld = { has: (name) => files.has(name), write: ({ name, text }) => { files.set(name, text); }, read: (name) => Option.getOrThrow(Option.fromUndefinedOr(files.get(name))), remove: (name) => { files.delete(name); } };
  const store = openStore(emptyDatabase(), held, t3Only);
  const noValue = Option.getOrNull(Option.none());
  const event = { key: 'a'.repeat(24), kind: 'line comment' as const, post: 'line:102', target: { kind: 'pull request' as const, url: 'u' }, ref: JSON.stringify({ repository: 'some-owner/some-repo', pull: 1, thread: String(Option.getOrThrow(EffectArray.findFirst(place.github.notes, (n) => n.body.includes('a question'))).id) }), url: 'u', title: 't', text: 'x', where: noValue, conversation: noValue, opening: noValue, acknowledgementLine: noValue };
  Effect.runSync(Effect.gen(() => store.take({ source: source.id, listing: { ...listing, events: [{ event, before: false, reopens: false, conversation: event.ref }] }, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(), at: 0 })));
  let now = 1000;
  const id = Effect.runSync(Effect.gen(() => store.addPost({ ...ADD_POST_DEFAULTS, key: event.key, purpose: 'acknowledgement', text: '🤖: an answer', at: now })));
  const make = () => Effect.runPromise(Effect.result(postOnce({ sources: [source], store, now: () => now })(id)));
  return { ...place, store, id, now: () => now, make, pass: (seconds: number) => { now += seconds; }, thread: Number(JSON.parse(event.ref).thread) };
};
const outcome = (r: Awaited<ReturnType<Awaited<ReturnType<typeof setUp>>['make']>>) => (Result.isSuccess(r) ? r.success.outcome : r.failure._tag);

test('a post that was recorded is not made, or looked for, again', async () => {
  const { make, service, holding } = await setUp();
  expect(outcome(await make())).toBe('posted');
  const requests = service.requests.length;
  expect(outcome(await make())).toBe('already there');
  expect([service.requests.length, holding('🤖: an answer').length]).toEqual([requests, 1]);
});

test("another account's post with the same words is not it", async () => {
  const { make, pass, github, pull, thread, service, isReply } = await setUp();
  service.faults.push({ on: isReply, does: 'unreachable' });
  expect(outcome(await make())).toBe('OutsideServiceUnavailable');
  github.note({ on: pull, text: '🤖: an answer', kind: 'line', thread, by: 'a-reader' });
  pass(THREAD_SHOWS_A_POST_AFTER_SECONDS + 1);
  expect(outcome(await make())).toBe('posted');
  expect(github.notes.filter((n) => n.body === '🤖: an answer').map((n) => n.user)).toEqual(['a-reader', 'the-account']);
});

test('a try that met an expired sign-in made nothing, and is tried again at once', async () => {
  const { make, service, isReply, holding } = await setUp();
  for (let i = 0; i < 2; i++) service.faults.push({ on: isReply, does: { answer: () => Response.json({ message: 'Bad credentials' }, { status: 401 }) } });
  expect(outcome(await make())).toBe('OutsideServiceUnavailable');
  expect(outcome(await make())).toBe('posted');
  expect(holding('🤖: an answer').length).toBe(1);
});

test('a try whose answer was lost is held until the conversation is sure to show it', async () => {
  const { make, pass, service, isReply, holding } = await setUp();
  service.faults.push({ on: isReply, does: 'lost' });
  expect(outcome(await make())).toBe('OutsideServiceUnavailable');
  pass(THREAD_SHOWS_A_POST_AFTER_SECONDS - 1);
  expect(outcome(await make())).toBe('held');
  pass(2);
  expect(outcome(await make())).toBe('already there');
  expect(holding('🤖: an answer').length).toBe(1);
});

test('a post whose source is no longer watched is refused', async () => {
  const { store, id, now } = await setUp();
  const result = await Effect.runPromise(Effect.result(postOnce({ sources: [], store, now })(id)));
  expect(Result.isSuccess(result) && result.success).toMatchObject({ outcome: 'refused', why: expect.stringContaining('no longer watches') });
});

test('postParts fails with ServiceUnavailable when given no parts or image files without a verification thread', async () => {
  const { store, id, now } = await setUp();
  const post = Effect.runSync(Effect.gen(() => store.post({ id, now: now() })));
  const prepared = {
    parts: () => [],
    *send(text: string) { return { ...THREAD_POST_DEFAULTS, post: 'p-1', text, url: 'https://example.invalid/p-1', author: 'the-account', mine: true }; },
  };
  const emptyParts = Effect.runSync(Effect.result(Effect.gen(() => postParts({ store, post, posts: [], prepared, parts: [], now }))));
  expect(Result.isFailure(emptyParts) && emptyParts.failure._tag).toBe('ServiceUnavailable');
  const missingThread = Effect.runSync(Effect.result(Effect.gen(() => postParts({ store, post, posts: [], prepared, parts: ['hello'], files: [[]], now }))));
  expect(Result.isFailure(missingThread) && missingThread.failure._tag).toBe('ServiceUnavailable');
});
