import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { FakeSignIn, noSkillSyncService } from '../../../fakes/fake-fetch.test';
import { keyOf } from '../../key';
import { decodeSettings } from '../../settings';
import { watchingLines } from '../../watched';
import { HttpApi } from '../http-api';
import type { Listing } from '../interface';
import { sourcesOf } from '../sources';
import { emojiOf, threadsOf, type Comment } from './comments';
import { FakeFigma, FILE } from './fake-figma.test';
import { FIGMA_TOKEN, FigmaFileSource, ORIGIN } from './impl';
import { figmaFileKind } from './kind';
import { figmaFileLink, fileKeyOf, fileKeyOption } from './settings';

const NO_VALUE = Option.getOrNull(Option.none());
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));

/** A source on the fake's file, and a reader that lists it again and again, as Find does. */
const watching = (figma = new FakeFigma(), signIn = new FakeSignIn()) => {
  const source = new FigmaFileSource({ kind: 'figma', link: figma.link, tag: 'clanker' }, {
    api: new HttpApi({ client: figma.client(), service: 'Figma', origin: ORIGIN, ...FIGMA_TOKEN, headers: {}, signIn }),
  });
  let cursor: Option.Option<string> = Option.none();
  const read = async (): Promise<Listing> => {
    const listing = await run(() => source.newSince(cursor));
    cursor = Option.some(listing.cursor);
    return listing;
  };
  return { figma, source, read };
};

test.each([
  { given: 'https://www.figma.com/design/AbCdEf123456/Checkout-flow?node-id=1-2', link: Option.some('https://www.figma.com/design/AbCdEf123456') },
  { given: ' https://figma.com/file/AbCdEf123456 ', link: Option.some('https://www.figma.com/file/AbCdEf123456') },
  { given: 'https://www.figma.com/board/AbCdEf123456/Ideas/', link: Option.some('https://www.figma.com/board/AbCdEf123456') },
  { given: 'https://www.figma.com/design/AbCdEf123456/Checkout/more/parts', link: Option.none() },
  { given: 'https://evil.example/design/AbCdEf123456/Checkout', link: Option.none() },
  { given: 'http://www.figma.com/design/AbCdEf123456', link: Option.none() },
  { given: 'https://user:pass@www.figma.com/design/AbCdEf123456', link: Option.none() },
])('the Figma link $given is $link', ({ given, link }) => {
  expect(figmaFileLink(given)).toEqual(link);
});

test('emoji are read from the shortcodes Figma gives, skin tones and aliases included; others are left as they are', () => {
  expect([':eyes:', ':+1:', ':thumbsup:', ':+1::skin-tone-4:', ':-1::skin-tone-6:', ':white_check_mark:', ':heart:', 'nonsense'].map(emojiOf))
    .toEqual(['👀', '👍', '👍', '👍🏽', '👎🏿', '✅', ':heart:', 'nonsense']);
});

test('each top-level comment and its replies is one thread, oldest first, and a reply to no top-level comment is in none', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, s)).toISOString();
  const c = (id: string, parent: Option.Option<string>, s: number): Comment => ({ id, ...(Option.isSome(parent) ? { parent_id: parent.value } : {}), user: { id: 'u', handle: 'U' }, created_at: at(s), message: id, reactions: [] });
  const threads = threadsOf([c('b-reply-2', Option.some('b'), 9), c('b', Option.some(''), 5), c('a', Option.none(), 1), c('b-reply-1', Option.some('b'), 7), c('lost', Option.some('gone'), 3), { ...c('r', Option.none(), 2), parent_id: NO_VALUE, resolved_at: at(4) }]);
  expect(threads.map((t) => ({ posts: t.posts.map((p) => p.id), resolved: t.resolved }))).toEqual([
    { posts: ['a'], resolved: false }, { posts: ['r'], resolved: true }, { posts: ['b', 'b-reply-1', 'b-reply-2'], resolved: false },
  ]);
});

test('what the first read finds is from before; a later request is answered in its own thread, under its top-level comment, even when it is a reply', async () => {
  const { figma, source, read } = watching();
  const old = figma.comment({ text: '@clanker from before' });
  const first = await read();
  expect(first.events.map((e) => e.before)).toEqual([true]);
  figma.reply({ to: old.id, text: '@clanker and now this', by: 'a-reader' });
  figma.comment({ text: 'people talking' });
  const listing = await read();
  // Every request is listed again on each read, and none as from before: the store keeps what it took first.
  expect(listing.events.map((e) => [e.event.text, e.before])).toEqual([['@clanker from before', false], ['@clanker and now this', false]]);
  const event = Option.getOrThrow(EffectArray.get(listing.events, 1)).event;
  expect(event).toMatchObject({ kind: 'comment', title: 'Checkout flow', url: figma.link, text: '@clanker and now this', target: { kind: 'project' } });
  expect(event.conversation).toEqual([{ author: 'The owner', text: '@clanker from before' }, { author: 'a-reader', text: '@clanker and now this' }]);
  const posted = await run(() => source.reply(event, '🤖: - An answer.'));
  const made = Option.getOrThrow(EffectArray.findFirst(figma.comments, (c) => c.id === posted.post));
  expect([made.parent_id, made.message, made.user.id]).toEqual([old.id, '🤖: - An answer.', figma.owner.id]);
  expect((await run(() => source.thread(event))).map((p) => [p.text, p.mine])).toEqual([['@clanker from before', true], ['@clanker and now this', false], ['🤖: - An answer.', true]]);
  expect(listing.watched).toEqual([{ id: FILE, kind: 'figma', name: 'Checkout flow', link: figma.link, missing: NO_VALUE, entries: [] }]);
  expect(listing.threads.every((t) => t.closed)).toBeTrue();
});

test('every read and post sends the access token as `Authorization: Bearer`, and in no header of its own', async () => {
  const { figma, source, read } = watching();
  await read();
  figma.comment({ text: '@clanker a question' });
  const event = Option.getOrThrow(EffectArray.head((await read()).events)).event;
  await run(() => source.reply(event, '🤖: - An answer.'));
  await run(() => source.showReceived({ desired: function* () { return 'show' as const; }, requested: () => function* () { /* nothing to record */ } }));
  expect(new Set(figma.requests.map((r) => r.method))).toEqual(new Set(['GET', 'POST']));
  expect(figma.requests.every((r) => r.headers.get('authorization') === 'Bearer token-1' && !r.headers.has('x-figma-token'))).toBeTrue();
});

test("the account's own 👍 on the newest plan approves it, any skin tone, and its 👎 rejects it; anyone else's decides nothing, nor does the account's 👀", async () => {
  const { figma, read } = watching();
  await read();
  const plans = ['Do it.', 'Do that.', 'Do this.', 'Do these.', 'Do those.'].map((step) => {
    const asked = figma.comment({ text: `@clanker ${step}` });
    return figma.reply({ to: asked.id, text: `🤖: **Plan**\n- ${step}` });
  });
  const planAt = (index: number) => Option.getOrThrow(EffectArray.get(plans, index));
  figma.react({ on: planAt(0).id, emoji: ':+1::skin-tone-3:' });
  figma.react({ on: planAt(0).id, emoji: ':eyes:' });
  figma.react({ on: planAt(1).id, emoji: ':thumbsdown:' });
  // Someone who is not the account: their reactions are left alone, whatever they are.
  figma.react({ on: planAt(2).id, emoji: ':+1:', by: 'a-reader' });
  figma.react({ on: planAt(3).id, emoji: ':-1::skin-tone-5:', by: 'a-reader' });
  figma.react({ on: planAt(4).id, emoji: ':eyes:' });
  const verdicts = (await read()).events.filter((e) => e.event.kind !== 'comment').map((e) => ({ kind: e.event.kind, text: e.event.text }));
  expect(verdicts).toEqual([{ kind: 'plan approved', text: '🤖: **Plan**\n- Do it.' }, { kind: 'plan rejected', text: '🤖: **Plan**\n- Do that.' }]);
  expect(plans.map((p) => Option.getOrThrow(EffectArray.findFirst(figma.comments, (c) => c.id === p.id)).reactions.length)).toEqual([2, 1, 1, 1, 1]);
});

test("✅ on the first comment or on the agent's Done, `clanker COMPLETE` and a person's resolve each settle a thread, and settling leaves it open in Figma", async () => {
  const { figma, source, read } = watching();
  await read();
  const checked = figma.comment({ text: '@clanker one' });
  figma.react({ on: checked.id, emoji: ':white_check_mark:', by: 'a-reader' });
  const done = figma.comment({ text: '@clanker two' });
  figma.react({ on: figma.reply({ to: done.id, text: '🤖: - Done in https://example.invalid/commit. I did it.' }).id, emoji: ':white_check_mark:' });
  const completed = figma.comment({ text: '@clanker three' });
  figma.reply({ to: completed.id, text: 'clanker COMPLETE' });
  const resolved = figma.comment({ text: '@clanker four' });
  resolved.resolved_at = '2026-12-01T10:00:00.000Z';
  figma.comment({ text: '@clanker five' }).reactions.push({ user: { id: 'x', handle: 'X', img_url: '' }, emoji: ':heart:', created_at: '2026-12-01T10:00:00.000Z' });
  const listing = await read();
  expect(listing.settles.map((s) => [s.discussion, s.said])).toEqual([
    [checked.id, '✅ on the first post'], [done.id, '✅ on the Done'], [completed.id, 'clanker COMPLETE'], [resolved.id, 'resolved by a person'],
  ]);
  // A resolved thread takes no request.
  expect(listing.events.map((e) => e.event.text)).not.toContain('@clanker four');
  const first = Option.getOrThrow(EffectArray.get(listing.settles, 0));
  const byPerson = Option.getOrThrow(EffectArray.get(listing.settles, 3));
  const writes = figma.requests.filter((r) => r.method !== 'GET').length;
  expect(await run(() => source.settle(first))).toEqual({ settled: "marked settled; the conversation stays open: Figma's API has no way to resolve a comment" });
  expect(await run(() => source.noticePlace(first))).toEqual(Option.some({ ref: first.ref, opening: Option.none() }));
  expect(await run(() => source.settle(byPerson))).toEqual({ settled: 'the comment was resolved already' });
  expect(await run(() => source.noticePlace(byPerson))).toEqual(Option.none());
  figma.comments.splice(figma.comments.indexOf(checked), 1);
  expect(await run(() => source.settle(first))).toEqual({ settled: 'the comment is gone already' });
  expect(figma.requests.filter((r) => r.method !== 'GET').length).toBe(writes);
});

test('👀 is added once to a queued comment, never again while it shows, and taken off once it is answered; one on a comment never queued is left alone', async () => {
  const { figma, source, read } = watching();
  await read();
  const asked = figma.comment({ text: '@clanker a question' });
  const other = figma.comment({ text: '@clanker another' });
  figma.react({ on: other.id, emoji: ':eyes:' });
  let state: 'show' | 'clear' | 'ignore' = 'show';
  const confirmed: string[] = [];
  const untracked = keyOf({ of: source.id, id: other.id });
  const receipts = { desired: function* (key: string) { return key === untracked ? 'ignore' as const : state; }, requested: () => function* (key: string) { confirmed.push(key); } };
  for (let i = 0; i < 2; i++) {
    await read();
    await run(() => source.showReceived(receipts));
  }
  expect([figma.eyesOn(asked.id), figma.eyesOn(other.id), confirmed.length]).toEqual([1, 1, 1]);
  state = 'clear';
  await read();
  expect(await run(() => source.showReceived(receipts))).toEqual({ changed: 1, failed: [] });
  expect([figma.eyesOn(asked.id), figma.eyesOn(other.id)]).toEqual([0, 1]);
});

test("a 👀 Figma refuses is said with why and doesn't fail the listing", async () => {
  const { figma, source, read } = watching();
  await read();
  figma.comment({ text: '@clanker a question' });
  figma.faults.push({ on: (r) => r.method === 'POST' && new URL(r.url).pathname.endsWith('/reactions'), does: { answer: () => Response.json({ error: true, status: 400, message: 'The specified emoji is not valid' }, { status: 400 }) } });
  await read();
  const shown = await run(() => source.showReceived({ desired: function* () { return 'show' as const; }, requested: () => function* () { /* nothing to record */ } }));
  expect(shown.changed).toBe(0);
  expect(shown.failed[0]).toStartWith('👀 could not be added: HTTP 400');
});

/** Why a listing failed, by its kind and its plain words; none where it did not. */
const whyNot = async (source: FigmaFileSource, cursor: Option.Option<string>) => {
  const listed = await Effect.runPromise(Effect.result(Effect.gen(() => source.newSince(cursor))));
  return listed._tag === 'Success' ? Option.none() : Option.some({ tag: listed.failure._tag, plain: 'plain' in listed.failure ? listed.failure.plain : '' });
};

test('a token Figma no longer takes needs signing in again, though it was read before, until a new one is there; a file this account may not see is refused, signed in as it is', async () => {
  const signIn = new FakeSignIn();
  const { figma, source } = watching(new FakeFigma(), signIn);
  const { cursor } = await run(() => source.newSince(Option.none()));
  figma.tokens.clear();
  const signInAgain = { tag: 'SignInExpired' as const, plain: 'Figma needs signing in again: run `skill-sync figma-login` on this computer' };
  expect(await whyNot(source, Option.some(cursor))).toEqual(Option.some(signInAgain));
  expect(await whyNot(watching(figma).source, Option.none())).toEqual(Option.some(signInAgain));
  // Figma's 403 has the sign-in asked for a fresh token, as a 401 does elsewhere.
  figma.tokens.add('token-2');
  signIn.newest = 'token-2';
  expect(await whyNot(source, Option.some(cursor))).toEqual(Option.none());
  figma.tokens.add('token-1');
  // With no newer token there, a 403 is not asked again.
  figma.faults.push({ on: (r) => new URL(r.url).pathname.endsWith('/meta'), does: { answer: () => Response.json({ status: 403, err: 'Forbidden' }, { status: 403 }) } });
  expect(await whyNot(source, Option.some(cursor))).toEqual(Option.some({ tag: 'Refused', plain: "the signed-in account isn't allowed to" }));
  expect(await whyNot(source, Option.some(cursor))).toEqual(Option.none());
});

test("Figma's limit on requests is waited out where it says to wait 30 seconds or less, and fails the read where it says longer", async () => {
  const { figma, source } = watching();
  const { cursor } = await run(() => source.newSince(Option.none()));
  figma.comment({ text: '@clanker a question' });
  const limited = (seconds: number) => ({ on: (r: Request) => new URL(r.url).pathname.endsWith('/comments'), does: { answer: () => Response.json({ status: 429, err: 'Rate limit exceeded' }, { status: 429, headers: { 'retry-after': String(seconds) } }) } });
  figma.faults.push(limited(0));
  expect((await run(() => source.newSince(Option.some(cursor)))).events).toHaveLength(1);
  figma.faults.push(limited(60));
  expect(await whyNot(source, Option.some(cursor))).toEqual(Option.some({ tag: 'ServiceUnavailable', plain: "Figma's limit on requests is reached" }));
});

test("a Figma file in the settings is one source by its key, named once whatever kind its link names, watched and unwatched by its link", async () => {
  const settings = Effect.runSync(decodeSettings({ harness: 't3', sources: [{ kind: 'figma', link: `https://www.figma.com/design/${FILE}` }] }));
  expect(sourcesOf({ settings, client: new FakeFigma().client(), signIn: () => new FakeSignIn(), home: '/nowhere', skillSync: noSkillSyncService }).map((s) => s.id)).toEqual([`figma:${FILE}`]);
  const twice = await Effect.runPromise(Effect.flip(decodeSettings({ harness: 't3', sources: [{ kind: 'figma', link: `https://www.figma.com/design/${FILE}` }, { kind: 'figma', link: `https://www.figma.com/file/${FILE}` }] })));
  expect(twice).toBe(`Figma file ${FILE} is named twice`);
  expect(await Effect.runPromise(Effect.flip(decodeSettings({ harness: 't3', sources: [{ kind: 'figma', link: `https://www.figma.com/design/${FILE}/Name` }] })))).toContain('expected a Figma file link');
  const watched = figmaFileKind.change({ settings, change: { action: 'watch', kind: 'figma', link: `https://www.figma.com/file/${FILE}` } });
  expect(watched).toBe(settings);
  const added = figmaFileKind.change({ settings, change: { action: 'watch', kind: 'figma', link: 'https://www.figma.com/board/Other1' } });
  expect(added.sources).toEqual([...settings.sources, { kind: 'figma', link: 'https://www.figma.com/board/Other1' }]);
  expect(figmaFileKind.change({ settings: added, change: { action: 'unwatch', kind: 'figma', link: `https://www.figma.com/file/${FILE}` } }).sources).toEqual([{ kind: 'figma', link: 'https://www.figma.com/board/Other1' }]);
  const place = figmaFileKind.watched({ id: FILE, kind: 'figma', name: 'Checkout flow', link: `https://www.figma.com/design/${FILE}`, entries: [], readAt: 0, failing: NO_VALUE });
  expect(watchingLines({ state: 'watching', places: [place] }, () => 'then')).toEqual([`Checkout flow  read then  https://www.figma.com/design/${FILE}`]);
  const unnamed = figmaFileKind.watched({ id: FILE, kind: 'figma', name: NO_VALUE, link: `https://www.figma.com/design/${FILE}`, entries: [], readAt: 0, failing: NO_VALUE });
  expect(watchingLines({ state: 'watching', places: [unnamed] }, () => 'then')).toEqual([`a Figma file  read then  https://www.figma.com/design/${FILE}`]);
});

test('fileKeyOption extracts the key from valid Figma links and returns none for malformed links; showReceived before listing is a no-op', async () => {
  expect(fileKeyOption(`https://www.figma.com/design/${FILE}`)).toEqual(Option.some(FILE));
  expect(fileKeyOf(`https://www.figma.com/design/${FILE}`)).toBe(FILE);
  expect(fileKeyOption('not-a-url')).toEqual(Option.none());
  expect(fileKeyOption('https://www.figma.com/design/')).toEqual(Option.none());
  expect(emojiOf(':+1::skin-tone-9:')).toBe(':+1::skin-tone-9:');
  expect(emojiOf('::')).toBe('::');
  const { source } = watching();
  expect(await run(() => source.showReceived({ desired: function* () { return 'show' as const; }, requested: () => function* () { /* unused */ } }))).toEqual({ changed: 0, failed: [] });
});
