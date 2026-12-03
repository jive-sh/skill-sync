import { expect, test } from 'bun:test';
import { Effect, Option, Result } from 'effect';
import { keyOf } from '../../key';
import type { Listing } from '../interface';
import { ChromeTab } from './chrome-tab';
import { DRAFT, FakeSite, ME, SITE, SOMEONE } from './fake-site.test';
import { ConfluencePageSource } from './impl';
import { storageToText, textToAdf, textToStorage } from './storage-text';

const PROJECT = 'a-project';
/** The recorded thread whose first post asks @clanker for a change. */
const FOX = '5748031525';
/** The recorded thread whose first post asks a question with no tag. */
const MINUTES = '5747638275';

const make = (site = FakeSite.recorded()) => ({ site, source: new ConfluencePageSource({ kind: 'confluence', site: SITE, pages: [{ page: DRAFT, project: PROJECT }], tag: 'clanker' }, { session: site }) });
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));
const list = (source: ConfluencePageSource, cursor: string | null): Promise<Listing> => run(() => source.newSince(Option.fromNullishOr(cursor)));
/** What a listing gives that an earlier one did not: a source gives each event again, and the store takes it once. */
const fresh = (listing: Listing, since: Listing) => listing.events.filter((e) => !since.events.some((s) => s.event.key === e.event.key)).map((e) => e.event);

test('the recorded draft reads as it is: its title, its editor link, and nothing new on the first listing', async () => {
  const { source } = make();
  const first = await list(source, null);
  expect(first.watched).toEqual([{
    id: SITE, kind: 'confluence', name: 'transcore.jira.com', link: `${SITE}/wiki`, missing: null,
    entries: [{ id: DRAFT, name: 'Comment loop test (delete me)', link: `${SITE}/wiki/spaces/MKTENG/pages/edit-v2/${DRAFT}?draftShareId=00000000-0000-0000-0000-000000005ae0`, missing: null, pulls: null }],
  }]);
  // Everything there when the page was first watched is from before.
  expect(first.events.every((e) => e.before)).toBe(true);
  // The two tagged comments of the reviewer's, never confluence-review-loop's "🤖 " replies that quote @clanker.
  expect(first.events.map((e) => e.event.text)).toEqual(['@clanker make this a slow red fox instead', 'Thanks. @Clanker also make the dog energetic rather than lazy']);
  const second = await list(source, first.cursor);
  expect(fresh(second, first)).toEqual([]);
  expect(second.events.map((e) => e.event.key)).toEqual(first.events.map((e) => e.event.key));
});

test('a new comment that tags the agent is one event, with its thread so far; one without the tag is none', async () => {
  const { site, source } = make();
  const first = await list(source, null);
  const asked = site.post({ page: DRAFT, parent: FOX, author: SOMEONE, text: 'Can @clanker say why the fox is red?' });
  site.post({ page: DRAFT, parent: MINUTES, text: 'A note to myself, for no one' });
  const [event, ...rest] = fresh(await list(source, first.cursor), first);
  expect(rest).toEqual([]);
  expect(event).toMatchObject({
    key: keyOf({ of: `confluence:${SITE}`, id: `${DRAFT}/${asked}` }), post: asked, kind: 'comment', title: 'Comment loop test (delete me)', where: 'quick brown fox',
    text: 'Can @clanker say why the fox is red?', target: { kind: 'project', id: PROJECT }, opening: null, acknowledgementLine: null,
    url: `${SITE}/wiki/pages/resumedraft.action?draftId=${DRAFT}&focusedCommentId=${asked}`,
  });
  expect(event!.conversation!.map((p) => p.author)).toEqual(['Alex Leung', 'agent', 'Alex Leung', 'agent', 'agent', 'Someone Else']);
});

test('a "yes" to a plan approves it, from the reviewer untagged or anyone tagged, and only the plan before it', async () => {
  const { site, source } = make();
  const first = await list(source, null);
  site.post({ page: DRAFT, parent: MINUTES, text: '@clanker make it every two minutes' });
  site.post({ page: DRAFT, parent: MINUTES, text: '🤖: **Plan** Change Section B to say every two minutes.' });
  const yes = site.post({ page: DRAFT, parent: MINUTES, text: 'yes' });
  const events = fresh(await list(source, first.cursor), first);
  expect(events.map((e) => [e.kind, e.text])).toEqual([['comment', '@clanker make it every two minutes'], ['plan approved', '🤖: **Plan** Change Section B to say every two minutes.']]);
  expect(events[1]!.post).toBe(yes);

  const other = make();
  const otherFirst = await list(other.source, null);
  other.site.post({ page: DRAFT, parent: MINUTES, text: '🤖: **Plan** Something else.' });
  other.site.post({ page: DRAFT, parent: MINUTES, author: SOMEONE, text: 'yes' });
  other.site.post({ page: DRAFT, parent: MINUTES, author: SOMEONE, text: '@clanker yes' });
  expect(fresh(await list(other.source, otherFirst.cursor), otherFirst).map((e) => [e.kind, e.text])).toEqual([['plan approved', '🤖: **Plan** Something else.']]);
});

test('a resolved thread is never answered', async () => {
  const { site, source } = make();
  const first = await list(source, null);
  const root = site.post({ page: DRAFT, text: '@clanker is this right?', selection: 'lazy dog' });
  site.comment(root)!.resolution = 'resolved';
  expect(fresh(await list(source, first.cursor), first)).toEqual([]);
});

test('footer comments are read and answered like inline ones', async () => {
  const { site, source } = make();
  const first = await list(source, null);
  const root = site.post({ page: DRAFT, location: 'footer', text: '@clanker summarize this page' });
  const [event] = fresh(await list(source, first.cursor), first);
  expect(event).toMatchObject({ post: root, where: null });
  const reply = await run(() => source.reply(event!, '🤖: It is a test page.'));
  expect(site.comment(reply.post)).toMatchObject({ parent: root, storage: '<p>🤖: It is a test page.</p>' });
  // A draft's comments are made through the GraphQL gateway, the way its editor makes them.
  expect(site.requests.at(-1)!.path).toBe('/gateway/api/graphql');
  expect(JSON.stringify(Option.getOrThrow(site.requests.at(-1)!.maybeBody))).toContain('createFooterComment');
});

test('👀 shows on each queued comment until its reply is recorded, and one never queued here is left alone', async () => {
  const { site, source } = make();
  const first = await list(source, null);
  const asked = site.post({ page: DRAFT, parent: FOX, text: '@clanker one more thing' });
  // Another automation on the account showed 👀 on a comment from before.
  site.reactions.set('5747802151', new Set(['1f440']));
  await list(source, first.cursor);
  const key = keyOf({ of: source.id, id: `${DRAFT}/${asked}` });
  const queued = new Set([key]);
  const answered = new Set<string>();
  const show = () => run(() => source.showReceived({ isQueued: (k) => queued.has(k), isAnswered: (k) => answered.has(k) }));
  expect(await show()).toEqual({ changed: 1, failed: [] });
  expect([...site.reactions.get(asked)!]).toEqual(['1f440']);
  expect(await show()).toEqual({ changed: 0, failed: [] });
  answered.add(key);
  expect(await show()).toEqual({ changed: 1, failed: [] });
  expect([...site.reactions.get(asked)!]).toEqual([]);
  expect([...site.reactions.get('5747802151')!]).toEqual(['1f440']);
});

test('a reply and its edit go where the page takes them: GraphQL on a draft, REST v2 once published', async () => {
  for (const status of ['draft', 'current'] as const) {
    const { site, source } = make();
    site.pages.get(DRAFT)!.status = status;
    const first = await list(source, null);
    site.post({ page: DRAFT, parent: FOX, text: '@clanker please' });
    const [event] = fresh(await list(source, first.cursor), first);
    const made = await run(() => source.reply(event!, '🤖: Plan is approved, working on it...'));
    expect(made.mine).toBe(true);
    const thread = await run(() => source.thread(event!));
    expect(thread.at(-1)).toMatchObject({ post: made.post, text: '🤖: Plan is approved, working on it...', mine: true, author: 'this account' });
    await run(() => source.edit(event!, made.post, '🤖: Done in https://example.invalid/commit'));
    expect(storageToText(site.comment(made.post)!.storage)).toBe('🤖: Done in https://example.invalid/commit');
    expect(site.requests.filter((r) => r.method !== 'GET').map((r) => (r.path === '/gateway/api/graphql' ? 'graphql' : `${r.method} ${r.path}`)))
      .toEqual(status === 'draft' ? ['graphql', 'graphql'] : ['POST /wiki/api/v2/inline-comments', `PUT /wiki/api/v2/inline-comments/${made.post}`]);
  }
});

test('a page that is not there is named missing, and what it holds once it is there is from before', async () => {
  const site = FakeSite.recorded();
  const page = site.pages.get(DRAFT)!;
  site.pages.delete(DRAFT);
  const { source } = make(site);
  const first = await list(source, null);
  expect(first.watched[0]!.entries).toEqual([{ id: DRAFT, name: null, link: `${SITE}/wiki/pages/viewpage.action?pageId=${DRAFT}`, missing: "the page is not there, or this account can't see it", pulls: null }]);
  site.pages.set(DRAFT, page);
  const second = await list(source, first.cursor);
  expect(second.events.length).toBe(2);
  expect(second.events.every((e) => e.before)).toBe(true);
});

test('a session that ran out says to sign in again in Chrome, and a refusal is final', async () => {
  const { site, source } = make();
  site.failWith = 401;
  const signedOut = await Effect.runPromise(Effect.result(Effect.gen(() => source.newSince(Option.none()))));
  expect(Result.isFailure(signedOut) && signedOut.failure).toMatchObject({ _tag: 'SignInExpired', plain: `Confluence needs signing in again: sign in to ${SITE} in Google Chrome` });
  site.failWith = 403;
  const refused = await Effect.runPromise(Effect.result(Effect.gen(() => source.newSince(Option.none()))));
  expect(Result.isFailure(refused) && refused.failure._tag).toBe('Refused');
  site.failWith = 503;
  const down = await Effect.runPromise(Effect.result(Effect.gen(() => source.newSince(Option.none()))));
  expect(Result.isFailure(down) && down.failure._tag).toBe('ServiceUnavailable');
});

test('off macOS, Chrome is not driven at all and the source says why', async () => {
  const tab = new ChromeTab({ origin: SITE, service: 'Confluence', home: '/nowhere', platform: 'linux' });
  const ran = await Effect.runPromise(Effect.result(Effect.gen(() => tab.run('return 1;'))));
  expect(Result.isFailure(ran) && ran.failure).toMatchObject({ _tag: 'ServiceUnavailable', plain: 'Confluence is reached through Google Chrome on macOS, and this machine runs linux' });
});

test.each([
  { name: 'paragraphs and line breaks', text: 'one\ntwo\n\nthree' },
  { name: 'characters storage format escapes', text: 'a < b & c > d' },
  { name: 'a plan', text: '🤖: **Plan** Change it.\n\nThen say so.' },
])('$name read back as posted', ({ text }) => {
  expect(storageToText(textToStorage(text))).toBe(text);
  expect(textToAdf(text).content.length).toBe(text.split(/\n{2,}/).length);
});

test('a recorded reply decodes to its words', () => {
  expect(storageToText('<p>🤖 Done. Section A now reads &quot;The slow red fox jumps over the lazy dog&quot;. The rest of the sentence is unchanged.</p>'))
    .toBe('🤖 Done. Section A now reads "The slow red fox jumps over the lazy dog". The rest of the sentence is unchanged.');
  expect(ME).not.toBe(SOMEONE);
});
