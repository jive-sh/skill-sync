import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import { keyOf } from '../../key';
import type { CommentWatchSettings } from '../../settings';
import { NO_NEW_SINCE_OPTIONS, type Listing } from '../interface';
import { ConfluenceApi } from './api';
import { ChromeTab } from './chrome-tab';
import { DRAFT, FakeSite, ME, SITE, SOMEONE } from './fake-site.test';
import { ConfluencePageSource } from './impl';
import { confluencePageKind } from './kind';
import { pageWebLink, threadOf } from './page';
import { ChromeSiteSession, type ISiteSession } from './session';
import { pageOfLink } from './settings';
import { KEPT_OPEN } from '../kept-open';
import { storageImages, storageToText, textToAdf, textToStorage } from './storage-text';

/** The recorded thread whose first post asks @clanker for a change. */
const FOX = '5748031525';
/** The recorded thread whose first post asks a question with no tag. */
const MINUTES = '5747638275';

const NO_VALUE = Option.getOrNull(Option.none());
const make = (site = FakeSite.recorded()) => ({ site, source: new ConfluencePageSource({ kind: 'confluence', site: SITE, pages: [DRAFT], tag: 'clanker' }, { session: site }) });
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));
const list = (source: ConfluencePageSource, cursor: Option.Option<string> = Option.none()): Promise<Listing> => run(() => source.newSince(cursor));
test('Confluence validates the parent page and acknowledges only the changed thread before reading its children', async () => {
  const { site, source } = make();
  const cursor = Option.some((await list(source)).cursor);
  const post = site.post({ page: DRAFT, parent: FOX, text: '@clanker check this' });
  site.requests.length = 0;
  const seen: number[] = [];
  const changed = await run(() => source.newSince(cursor, {
    ...NO_NEW_SINCE_OPTIONS,
    pickup: Option.some({
      notice: { type: 'commentEvent', id: 'a'.repeat(64), platform: 'confluence', tenant: SITE, resource: DRAFT,
        conversation: DRAFT, post, kind: 'comment', fallback: false },
      *eligible() { return true; }, requested: (_, at) => function* () { seen.push(at); expect(site.requests.some(r => r.path.includes('/children'))).toBe(false); },
    }),
  }));
  expect(seen).toHaveLength(1);
  expect(changed.events.some(e => e.event.post === post)).toBe(true);
  expect(site.requests.filter(r => r.path.includes('/children')).every(r => r.path.includes(FOX))).toBe(true);
});

/** What a listing gives that an earlier one did not: a source gives each event again, and the store takes it once. */
const fresh = (listing: Listing, since: Listing) => listing.events.filter((e) => !since.events.some((s) => s.event.key === e.event.key)).map((e) => e.event);

test('the recorded draft reads as it is: its title, its editor link, and nothing new on the first listing', async () => {
  const { source } = make();
  const first = await list(source);
  expect(first.watched).toEqual([{
    id: SITE, kind: 'confluence', name: 'transcore.jira.com', link: `${SITE}/wiki`, missing: NO_VALUE,
    entries: [{ id: DRAFT, name: 'Comment loop test (delete me)', link: `${SITE}/wiki/spaces/MKTENG/pages/edit-v2/${DRAFT}?draftShareId=00000000-0000-0000-0000-000000005ae0`, missing: NO_VALUE, pulls: NO_VALUE, coveredBy: NO_VALUE }],
  }]);
  // Everything there when the page was first watched is from before.
  expect(first.events.every((e) => e.before)).toBe(true);
  // The two tagged comments of the reviewer's, never confluence-review-loop's "🤖 " replies that quote @clanker.
  expect(first.events.map((e) => e.event.text)).toEqual(['@clanker make this a slow red fox instead', 'Thanks. @Clanker also make the dog energetic rather than lazy']);
  const second = await list(source, Option.some(first.cursor));
  expect(fresh(second, first)).toEqual([]);
  expect(second.events.map((e) => e.event.key)).toEqual(first.events.map((e) => e.event.key));
});

test('a new comment that tags the agent is one event, with its thread so far; one without the tag is none', async () => {
  const { site, source } = make();
  const first = await list(source);
  const asked = site.post({ page: DRAFT, parent: FOX, author: SOMEONE, text: 'Can @clanker say why the fox is red?' });
  site.post({ page: DRAFT, parent: MINUTES, text: 'A note to myself, for no one' });
  const freshEvents = fresh(await list(source, Option.some(first.cursor)), first);
  expect(freshEvents).toHaveLength(1);
  const event = Option.getOrThrow(EffectArray.head(freshEvents));
  expect(event).toMatchObject({
    key: keyOf({ of: `confluence:${SITE}`, id: `${DRAFT}/${asked}` }), post: asked, kind: 'comment', title: 'Comment loop test (delete me)', where: 'quick brown fox',
    text: 'Can @clanker say why the fox is red?', target: { kind: 'project' }, opening: NO_VALUE, acknowledgementLine: NO_VALUE,
    url: `${SITE}/wiki/pages/resumedraft.action?draftId=${DRAFT}&focusedCommentId=${asked}`,
  });
  expect(Option.getOrThrow(Option.fromNullOr(event.conversation)).map((p) => p.author)).toEqual(['Alex Leung', 'agent', 'Alex Leung', 'agent', 'agent', 'Someone Else']);
});

test('a clanker APPROVED to a plan approves it, from the reviewer or anyone, and only the plan before it; a "yes", tagged or not, approves nothing', async () => {
  const { site, source } = make();
  const first = await list(source);
  site.post({ page: DRAFT, parent: MINUTES, text: '@clanker make it every two minutes' });
  site.post({ page: DRAFT, parent: MINUTES, text: '🤖: **Plan**\n- Change Section B to say every two minutes.' });
  // The reviewer's untagged "yes" is words for people, as anyone's is.
  site.post({ page: DRAFT, parent: MINUTES, text: 'yes' });
  const approved = site.post({ page: DRAFT, parent: MINUTES, text: 'clanker APPROVED' });
  const events = fresh(await list(source, Option.some(first.cursor)), first);
  expect(events.map((e) => [e.kind, e.text])).toEqual([['comment', '@clanker make it every two minutes'], ['plan approved', '🤖: **Plan**\n- Change Section B to say every two minutes.']]);
  expect(Option.getOrThrow(EffectArray.get(events, 1)).post).toBe(approved);

  const other = make();
  const otherFirst = await list(other.source);
  other.site.post({ page: DRAFT, parent: MINUTES, text: '🤖: **Plan**\n- I will change the timing.' });
  other.site.post({ page: DRAFT, parent: MINUTES, author: SOMEONE, text: 'yes' });
  other.site.post({ page: DRAFT, parent: MINUTES, author: SOMEONE, text: '@clanker yes' });
  other.site.post({ page: DRAFT, parent: MINUTES, author: SOMEONE, text: 'clanker APPROVED' });
  expect(fresh(await list(other.source, Option.some(otherFirst.cursor)), otherFirst).map((e) => [e.kind, e.text])).toEqual([
    ['comment', '@clanker yes'], ['plan approved', '🤖: **Plan**\n- I will change the timing.'],
  ]);
});

test('a resolved thread is never answered', async () => {
  const { site, source } = make();
  const first = await list(source);
  const root = site.post({ page: DRAFT, text: '@clanker is this right?', selection: 'lazy dog' });
  Option.getOrThrow(site.comment(root)).resolution = Option.some('resolved');
  expect(fresh(await list(source, Option.some(first.cursor)), first)).toEqual([]);
});

test("each thread is given whole on every read: a published page's inline thread is open until it is resolved and again once it is reopened, a footer thread and a draft's are closed", async () => {
  const { site, source } = make();
  Option.getOrThrow(Option.fromUndefinedOr(site.pages.get(DRAFT))).status = 'current';
  const first = await list(source);
  const root = site.post({ page: DRAFT, author: SOMEONE, text: '@clanker rename it', selection: 'the text' });
  const plan = site.post({ page: DRAFT, parent: root, text: '🤖: **Plan**\n- I will rename it.' });
  const approved = site.post({ page: DRAFT, parent: root, author: SOMEONE, text: 'clanker APPROVED' });
  const footer = site.post({ page: DRAFT, location: 'footer', text: '@clanker summarize this page' });
  const threadOf = (listing: Listing, conversation: string) => listing.threads.filter((t) => t.conversation === conversation);
  const inline = `${DRAFT}/inline/${root}`;
  const read = await list(source, Option.some(first.cursor));
  const matching = threadOf(read, inline);
  expect(matching).toHaveLength(1);
  const thread = Option.getOrThrow(EffectArray.head(matching));
  expect(thread).toMatchObject({ discussion: inline, ref: JSON.stringify({ page: DRAFT, root, location: 'inline' }), closed: false });
  expect(thread.posts.map(({ post, mine, text, approvalKey }) => ({ post, mine, text, approvalKey }))).toEqual([
    { post: root, mine: false, text: '@clanker rename it', approvalKey: Option.none() },
    { post: plan, mine: true, text: '🤖: **Plan**\n- I will rename it.', approvalKey: Option.some(Option.getOrThrow(EffectArray.findFirst(read.events, (e) => e.event.kind === 'plan approved')).event.key) },
    { post: approved, mine: false, text: 'clanker APPROVED', approvalKey: Option.none() },
  ]);
  expect(threadOf(read, `${DRAFT}/footer/${footer}`).map((t) => t.closed)).toEqual([true]);
  const closed = async () => threadOf(await list(source, Option.some(read.cursor)), inline).map((t) => t.closed);
  expect(await closed()).toEqual([false]);
  Option.getOrThrow(site.comment(root)).resolution = Option.some('resolved');
  expect(await closed()).toEqual([true]);
  Option.getOrThrow(site.comment(root)).resolution = Option.some('reopened');
  expect(await closed()).toEqual([false]);
  Option.getOrThrow(Option.fromUndefinedOr(site.pages.get(DRAFT))).status = 'draft';
  expect(await closed()).toEqual([true]);
});

test('footer comments are read and answered like inline ones', async () => {
  const { site, source } = make();
  const first = await list(source);
  const root = site.post({ page: DRAFT, location: 'footer', text: '@clanker summarize this page' });
  const event = Option.getOrThrow(EffectArray.head(fresh(await list(source, Option.some(first.cursor)), first)));
  expect(event).toMatchObject({ post: root, where: NO_VALUE });
  const reply = await run(() => source.reply(event, '🤖: - It is a test page.'));
  expect(Option.getOrThrow(site.comment(reply.post))).toMatchObject({ parent: Option.some(root), storage: '<p>🤖: - It is a test page.</p>' });
  // A draft's comments are made through the GraphQL gateway, the way its editor makes them.
  const lastRequest = Option.getOrThrow(EffectArray.last(site.requests));
  expect(lastRequest.path).toBe('/gateway/api/graphql');
  expect(JSON.stringify(Option.getOrThrow(lastRequest.maybeBody))).toContain('createFooterComment');
});

test('👀 shows on each queued comment until its reply is recorded, and one never queued here is left alone', async () => {
  const { site, source } = make();
  const first = await list(source);
  const asked = site.post({ page: DRAFT, parent: FOX, text: '@clanker one more thing' });
  // Another automation on the account showed 👀 on a comment from before.
  site.reactions.set('5747802151', new Set(['1f440']));
  await list(source, Option.some(first.cursor));
  const key = keyOf({ of: source.id, id: `${DRAFT}/${asked}` });
  const queued = new Set([key]);
  const answered = new Set<string>();
  const show = () => run(() => source.showReceived({ *desired(k) { return !queued.has(k) ? 'ignore' : answered.has(k) ? 'clear' : 'show'; }, requested: () => function* () {} }));
  expect(await show()).toEqual({ changed: 1, failed: [] });
  expect([...Option.getOrThrow(Option.fromUndefinedOr(site.reactions.get(asked)))]).toEqual(['1f440']);
  expect(await show()).toEqual({ changed: 0, failed: [] });
  answered.add(key);
  expect(await show()).toEqual({ changed: 1, failed: [] });
  expect([...Option.getOrThrow(Option.fromUndefinedOr(site.reactions.get(asked)))]).toEqual([]);
  expect([...Option.getOrThrow(Option.fromUndefinedOr(site.reactions.get('5747802151')))]).toEqual(['1f440']);
});

test('a reply goes where the page takes it: GraphQL on a draft, REST v2 once published', async () => {
  for (const status of ['draft', 'current'] as const) {
    const { site, source } = make();
    Option.getOrThrow(Option.fromUndefinedOr(site.pages.get(DRAFT))).status = status;
    const first = await list(source);
    site.post({ page: DRAFT, parent: FOX, text: '@clanker please' });
    const event = Option.getOrThrow(EffectArray.head(fresh(await list(source, Option.some(first.cursor)), first)));
    const made = await run(() => source.reply(event, '🤖: Plan is approved, working on it...'));
    expect(made.mine).toBe(true);
    const thread = await run(() => source.thread(event));
    expect(thread.at(-1)).toMatchObject({ post: made.post, text: '🤖: Plan is approved, working on it...', mine: true, author: 'this account' });
    expect(site.requests.filter((r) => r.method !== 'GET').map((r) => (r.path === '/gateway/api/graphql' ? 'graphql' : `${r.method} ${r.path}`)))
      .toEqual(status === 'draft' ? ['graphql'] : ['POST /wiki/api/v2/inline-comments']);
  }
});

test('a page that is not there is named missing, and what it holds once it is there is from before', async () => {
  const site = FakeSite.recorded();
  const page = Option.getOrThrow(Option.fromUndefinedOr(site.pages.get(DRAFT)));
  site.pages.delete(DRAFT);
  const { source } = make(site);
  const first = await list(source);
  expect(Option.getOrThrow(EffectArray.head(first.watched)).entries).toEqual([{ id: DRAFT, name: NO_VALUE, link: `${SITE}/wiki/pages/viewpage.action?pageId=${DRAFT}`, missing: "the page is not there, or this account can't see it", pulls: NO_VALUE, coveredBy: NO_VALUE }]);
  site.pages.set(DRAFT, page);
  const second = await list(source, Option.some(first.cursor));
  expect(second.events.length).toBe(2);
  expect(second.events.every((e) => e.before)).toBe(true);
});

test('a session that ran out says to sign in again in Chrome, and a refusal is final', async () => {
  const { site, source } = make();
  site.failWith = Option.some(401);
  const signedOut = await Effect.runPromise(Effect.result(Effect.gen(() => source.newSince(Option.none()))));
  expect(Result.isFailure(signedOut) && signedOut.failure).toMatchObject({ _tag: 'SignInExpired', plain: `Confluence needs signing in again: sign in to ${SITE} in Google Chrome` });
  site.failWith = Option.some(403);
  const refused = await Effect.runPromise(Effect.result(Effect.gen(() => source.newSince(Option.none()))));
  expect(Result.isFailure(refused) && refused.failure._tag).toBe('Refused');
  site.failWith = Option.some(503);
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
  { name: 'a plan', text: '🤖: **Plan**\n- Change it.\n\n- Then say so.' },
])('$name read back as posted', ({ text }) => {
  expect(storageToText(textToStorage(text))).toBe(text);
  expect(textToAdf(text).content.length).toBe(text.split(/\n{2,}/).length);
});

test('a recorded reply decodes to its words', () => {
  expect(storageToText('<p>🤖 Done. Section A now reads &quot;The slow red fox jumps over the lazy dog&quot;. The rest of the sentence is unchanged.</p>'))
    .toBe('🤖 Done. Section A now reads "The slow red fox jumps over the lazy dog". The rest of the sentence is unchanged.');
  expect(ME).not.toBe(SOMEONE);
});

const DONE = '🤖: - Done in https://github.com/o/r/commit/0123. I renamed it.';

test.each(['inline', 'footer'] as const)("a COMPLETE settles a published page's %s discussion once, with no Done: an inline comment is resolved, a footer one only marked", async (location) => {
  const { site, source } = make();
  Option.getOrThrow(Option.fromUndefinedOr(site.pages.get(DRAFT))).status = 'current';
  const first = await list(source);
  const root = site.post({ page: DRAFT, location, text: '@clanker rename it', selection: 'the text' });
  site.post({ page: DRAFT, location, parent: root, text: '🤖: **Plan**\n- I will rename it.' });
  const planned = await list(source, Option.some(first.cursor));
  expect(planned.settles).toEqual([]);
  site.post({ page: DRAFT, location, parent: root, author: SOMEONE, text: 'Clanker COMPLETE' });
  const { settles } = await list(source, Option.some(planned.cursor));
  expect(settles.map(({ said, discussion, conversation }) => ({ said, discussion, conversation }))).toEqual([
    { said: 'clanker COMPLETE', discussion: `${DRAFT}/${location}/${root}`, conversation: `${DRAFT}/${location}/${root}` },
  ]);
  const writes = () => site.requests.filter((r) => r.method !== 'GET' && r.path !== '/gateway/api/graphql').map((r) => `${r.method} ${r.path}`);
  const signal = Option.getOrThrow(EffectArray.head(settles));
  expect(await run(() => source.settle(signal))).toEqual({ settled: location === 'inline' ? 'resolved the inline comment' : KEPT_OPEN });
  expect(Option.getOrThrow(site.comment(root)).resolution).toEqual(location === 'inline' ? Option.some('resolved') : Option.none());
  expect(writes()).toEqual(location === 'inline' ? [`PUT /wiki/api/v2/inline-comments/${root}`] : []);
  if (location === 'inline') {
    expect(await run(() => source.settle(signal))).toEqual({ settled: 'the inline comment was resolved already' });
    expect(writes()).toHaveLength(1);
  }
});

test('an inline comment this account may not resolve stays open, naming the permission it needs, and takes no notice once it is resolved', async () => {
  const { site, source } = make();
  Option.getOrThrow(Option.fromUndefinedOr(site.pages.get(DRAFT))).status = 'current';
  const first = await list(source);
  const root = site.post({ page: DRAFT, text: '@clanker rename it', selection: 'the text' });
  site.post({ page: DRAFT, parent: root, text: 'clanker COMPLETE' });
  const signal = Option.getOrThrow(EffectArray.head((await list(source, Option.some(first.cursor))).settles));
  const place = () => run(() => source.noticePlace(signal));
  expect(await place()).toEqual(Option.some({ ref: signal.ref, opening: Option.none() }));
  site.refusesResolving = true;
  expect(await run(() => source.settle(signal))).toEqual({ missing: {
    permission: 'permission to comment on content in this space for the account posting this',
    grant: 'have a space admin open the space’s settings, select Users and give that account a role that can comment on content',
  } });
  expect(Option.getOrThrow(site.comment(root)).resolution).toEqual(Option.some('open'));
  site.refusesResolving = false;
  expect(await run(() => source.settle(signal))).toEqual({ settled: 'resolved the inline comment' });
  expect(await place()).toEqual(Option.none());
});

test("a draft's inline discussion is only marked settled, and a ✅ settles nothing until the reaction query is shown to give counts", async () => {
  const { site, source } = make();
  const first = await list(source);
  const root = site.post({ page: DRAFT, text: '@clanker rename it', selection: 'the text' });
  const done = site.post({ page: DRAFT, parent: root, text: DONE });
  await list(source, Option.some(first.cursor));
  site.reactions.set(done, new Set(['2705']));
  site.reactions.set(root, new Set(['2705']));
  const later = await list(source, Option.some(first.cursor));
  expect(later.settles).toEqual([]);
  site.post({ page: DRAFT, parent: root, text: 'clanker COMPLETE' });
  const { settles } = await list(source, Option.some(later.cursor));
  const signal = Option.getOrThrow(EffectArray.head(settles));
  expect(await run(() => source.settle(signal))).toEqual({ settled: `${KEPT_OPEN}: the page is an unpublished draft, whose inline comments this watch does not resolve` });
  expect(Option.getOrThrow(site.comment(root)).resolution).toEqual(Option.some('open'));
  expect(site.requests.some((r) => r.method === 'PUT')).toBe(false);
});

test('showReceived before any listing makes no requests and changes nothing', async () => {
  const { site, source } = make();
  expect(await run(() => source.showReceived({ *desired() { return 'show'; }, requested: () => function* () {} }))).toEqual({ changed: 0, failed: [] });
  expect(site.requests).toEqual([]);
});

test('ConfluenceApi classifies GraphQL error status codes and missing extensions cleanly', async () => {
  const ask = (errors: ReadonlyArray<{ readonly message: string; readonly extensions?: { readonly statusCode?: number } }>) => {
    const session: ISiteSession = {
      *request() {
        return { status: 200, json: { data: NO_VALUE, errors }, text: JSON.stringify({ errors }) };
      },
    };
    const api = new ConfluenceApi({ session, site: SITE });
    return Effect.runPromise(Effect.result(Effect.gen(() => api.graphql({ query: 'query { ok }', variables: {}, data: Schema.Struct({ ok: Schema.Boolean }) }))));
  };

  const serverFault = await ask([{ message: 'gateway timeout', extensions: { statusCode: 503 } }]);
  expect(Result.isFailure(serverFault) && serverFault.failure._tag).toBe('ServiceUnavailable');

  const signedOut = await ask([{ message: 'expired session', extensions: { statusCode: 401 } }]);
  expect(Result.isFailure(signedOut) && signedOut.failure).toMatchObject({ _tag: 'SignInExpired', plain: `Confluence needs signing in again: sign in to ${SITE} in Google Chrome` });

  const refused = await ask([{ message: 'bad input' }]);
  expect(Result.isFailure(refused) && refused.failure).toMatchObject({ _tag: 'Refused', status: Option.none(), reason: 'bad input' });
});

test('ChromeSiteSession refuses attachments over 64 KiB before driving Chrome', async () => {
  const tab = new ChromeTab({ origin: SITE, service: 'Confluence', home: '/nowhere', platform: 'linux' });
  const session = new ChromeSiteSession({ tab, service: 'Confluence' });
  const result = await Effect.runPromise(Effect.result(Effect.gen(() => session.request({
    method: 'POST',
    path: '/wiki/rest/api/content/1/child/attachment',
    maybeBody: Option.none(),
    file: { path: '/tmp/big.png', alt: 'Big', after: 1, digest: 'abc', name: 'big.png', mime: 'image/png', bytes: Buffer.alloc(64 * 1024 + 1) },
  }))));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'Refused', status: Option.none(), plain: 'This Chrome session accepts attachments up to 64 KiB.' });
});

test('pageOfLink parses published, editor, and query-param Confluence links and rejects invalid ones', () => {
  expect(pageOfLink(`${SITE}/wiki/spaces/ENG/pages/123456/Design`)).toEqual(Option.some({ site: SITE, page: '123456' }));
  expect(pageOfLink(`${SITE}/wiki/spaces/ENG/pages/edit-v2/654321?draftShareId=abc`)).toEqual(Option.some({ site: SITE, page: '654321' }));
  expect(pageOfLink(`${SITE}/wiki/pages/resumedraft.action?draftId=777`)).toEqual(Option.some({ site: SITE, page: '777' }));
  expect(pageOfLink(`${SITE}/wiki/pages/viewpage.action?pageId=888`)).toEqual(Option.some({ site: SITE, page: '888' }));
  expect(pageOfLink('http://transcore.jira.com/wiki/spaces/ENG/pages/123456')).toEqual(Option.none());
  expect(pageOfLink(`${SITE}/wiki/x/abc123`)).toEqual(Option.none());
  expect(pageOfLink('not a url')).toEqual(Option.none());
});

test('pageWebLink, threadOf, storageImages, and storageToText handle absent optional fields cleanly', () => {
  expect(pageWebLink({ site: SITE, page: { id: '1', title: 'Draft', status: 'draft', _links: { webui: '/spaces/ENG/pages/1' } } }))
    .toBe(`${SITE}/wiki/spaces/ENG/pages/1`);
  const thread = threadOf({
    site: SITE,
    location: 'inline',
    fallbackLink: `${SITE}/wiki/fallback`,
    root: {
      id: '10',
      version: { number: 2, authorId: SOMEONE, createdAt: '2026-12-01T00:00:00Z' },
      body: { storage: { value: '<p>Keep &bogus; entity</p>' } },
      _links: {},
    },
    replies: [],
  });
  expect(thread.maybeWhere).toEqual(Option.none());
  expect(thread.posts).toEqual([{
    id: '10',
    authorId: SOMEONE,
    text: 'Keep &bogus; entity',
    version: 2,
    maybeCreatedAt: Option.none(),
    maybeFiles: Option.none(),
    link: `${SITE}/wiki/fallback`,
  }]);
  expect(storageImages('<p>Before</p><ac:image><ri:url ri:value="https://example.com/a.png" /></ac:image>')).toEqual([{
    after: 1,
    remote: '',
    alt: '',
  }]);
  expect(storageToText('<p>Unknown &bogus; stays</p>')).toBe('Unknown &bogus; stays');
});

test('confluencePageKind renders unnamed pages and applies watch/unwatch changes', () => {
  const rendered = confluencePageKind.lines({
    place: {
      kind: 'confluence',
      site: SITE,
      link: `${SITE}/wiki`,
      lastRead: NO_VALUE,
      failing: NO_VALUE,
      pages: [
        { title: NO_VALUE, link: `${SITE}/wiki/pages/viewpage.action?pageId=1`, lastRead: NO_VALUE, failing: NO_VALUE },
        { title: 'Architecture', link: `${SITE}/wiki/pages/viewpage.action?pageId=2`, lastRead: NO_VALUE, failing: NO_VALUE },
      ],
    },
    line: ({ depth, name }) => `${'  '.repeat(depth)}${name}`,
  });
  expect(rendered).toEqual([`Confluence at ${SITE}`, '  a page', '  Architecture']);

  const initial: CommentWatchSettings = { tag: 'clanker', sources: [] };
  const watchedOne = confluencePageKind.change({ settings: initial, change: { action: 'watch', kind: 'page', site: SITE, page: '100' } });
  const watchedTwo = confluencePageKind.change({ settings: watchedOne, change: { action: 'watch', kind: 'page', site: SITE, page: '200' } });
  expect(confluencePageKind.change({ settings: watchedTwo, change: { action: 'watch', kind: 'page', site: SITE, page: '200' } })).toBe(watchedTwo);
  expect(watchedTwo.sources).toEqual([{ kind: 'confluence', site: SITE, pages: ['100', '200'] }]);

  const afterOneRemoved = confluencePageKind.change({ settings: watchedTwo, change: { action: 'unwatch', kind: 'page', page: '100' } });
  expect(afterOneRemoved.sources).toEqual([{ kind: 'confluence', site: SITE, pages: ['200'] }]);

  const afterAllRemoved = confluencePageKind.change({ settings: afterOneRemoved, change: { action: 'unwatch', kind: 'page', site: SITE, page: '200' } });
  expect(afterAllRemoved.sources).toEqual([]);
});
