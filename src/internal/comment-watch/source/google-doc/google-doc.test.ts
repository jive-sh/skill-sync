/**
 * What only a Google Doc has: tabs, anchors, approval by reply alone, and 👀 as a reply. The owner's comments count only where
 * they tag the agent, as anyone else's do.
 */
import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import { FakeSignIn } from '../../../fakes/fake-fetch.test';
import type { FakeGoogleDoc } from '../../fakes/fake-docs.test';
import { docPlace, TAG } from '../../fakes/places.test';
import { keyOf } from '../../key';
import { NO_NEW_SINCE_OPTIONS, type ICommentSource, type Listing, type SourceEvent } from '../interface';
import { GoogleDocSource } from './impl';

const NO_VALUE = Option.getOrNull(Option.none());
const list = (source: ICommentSource, cursor: Option.Option<string> = Option.none()): Promise<Listing> => Effect.runPromise(Effect.gen(() => source.newSince(cursor, NO_NEW_SINCE_OPTIONS)));
/** The events a reply was recorded for, as the store keeps them: what `showReceived` is told is answered. */
const answered = new WeakMap<FakeGoogleDoc, Set<string>>();
const answeredIn = (doc: FakeGoogleDoc) => { const keys = Option.getOrElse(Option.fromUndefinedOr(answered.get(doc)), () => new Set<string>()); answered.set(doc, keys); return keys; };
const sourceDoc = new WeakMap<ICommentSource, FakeGoogleDoc>();
const reply = async (source: ICommentSource, e: SourceEvent, text: string) => {
  const made = await Effect.runPromise(Effect.gen(() => source.reply(e, text, [])));
  answeredIn(Option.getOrThrow(Option.fromUndefinedOr(sourceDoc.get(source)))).add(e.key);
  return made;
};
const thread = (source: ICommentSource, e: SourceEvent) => Effect.runPromise(Effect.gen(() => source.thread(e)));
const show = (source: ICommentSource, isQueued: (key: string) => boolean = () => true) => {
  const keys = answeredIn(Option.getOrThrow(Option.fromUndefinedOr(sourceDoc.get(source))));
  return Effect.runPromise(Effect.gen(() => source.showReceived({ *desired(key) { return !isQueued(key) ? 'ignore' : keys.has(key) ? 'clear' : 'show'; }, requested: () => function* () {} })));
};
const texts = (l: Listing) => l.events.filter((e) => !e.before).map((e) => e.event.text);
const given = (l: Listing) => l.events.map((e) => e.event.text);
const on = (doc: FakeGoogleDoc, ...tabs: readonly [string, ...string[]]) => {
  const source = new GoogleDocSource({ kind: 'google-doc', document: doc.document, tabs, tokenCommand: ['unused'], tag: TAG }, { client: doc.client(), signIn: new FakeSignIn(), now: () => doc.now });
  sourceDoc.set(source, doc);
  return source;
};
/** Reads a Doc again and again, as Find does. */
const reader = (source: ICommentSource, from: Option.Option<string> = Option.none()) => { let cursor = from; return async () => { const l = await list(source, cursor); cursor = Option.some(l.cursor); return l; }; };

test('a Doc notification leaves the receipts in every other thread alone', async () => {
  const { doc } = docPlace();
  const source = on(doc, 't.1');
  const cursor = Option.some((await list(source)).cursor);
  const other = doc.comment({ tab: 't.1', text: '@clanker another request' });
  doc.replyTo(other, { text: '🤖: 👀' });
  const changed = doc.comment({ tab: 't.1', text: '@clanker check my edit' });
  const listing = await Effect.runPromise(Effect.gen(() => source.newSince(cursor, {
    ...NO_NEW_SINCE_OPTIONS,
    pickup: Option.some({
      notice: { type: 'commentEvent', id: '1'.repeat(64), platform: 'google-doc', resource: doc.document, tenant: 'org',
        conversation: changed.commentId, post: changed.commentId, kind: 'comment', fallback: false },
      *eligible() { return true; }, requested: () => function* () {},
    }),
  })));
  await show(source, key => key === Option.getOrThrow(EffectArray.head(listing.events)).event.key);
  expect(texts(listing)).toEqual(['@clanker check my edit']);
  expect(other.replies).toHaveLength(1);
  expect(changed.replies).toHaveLength(1);
});

test('a comment is on the tab holding its anchor, however deep that tab is', async () => {
  const { doc } = docPlace();
  doc.tab('t.1a', { under: 't.1' });
  doc.tab('t.1aa', { under: 't.1a' });
  doc.tab('t.2a', { under: 't.2' });
  const read = reader(on(doc, 't.1'));
  await read();
  for (const tab of ['t.1', 't.1a', 't.1aa', 't.2', 't.2a']) doc.comment({ tab, text: `@clanker on ${tab}` });
  // Nothing on a tab under no listed top-level tab is given at all.
  expect((await read()).events.map((e) => e.event.text)).toEqual(['@clanker on t.1', '@clanker on t.1a', '@clanker on t.1aa']);
});

test("a comment or reply counts only where it tags the agent, theirs as much as anyone else's, once; an agent's never", async () => {
  const { doc, source } = docPlace();
  const read = reader(source());
  await read();
  // Their own words that don't tag the agent are them talking to people: a comment, and a reply in the agent's own thread.
  const mine = doc.comment({ tab: 't.1', text: 'a question' });
  doc.replyTo(mine, { text: '@clanker and another' });
  doc.replyTo(mine, { text: 'theirs', by: 'A reader' });
  doc.replyTo(mine, { text: 'a reader asks too, @Clanker', by: 'A reader' });
  // An agent's posts are never for it; in a thread of their own, they answer nothing above.
  const agents = doc.comment({ tab: 't.1', text: 'a note', by: 'A reader' });
  doc.replyTo(agents, { text: '🤖: - I received your message.' });
  doc.replyTo(agents, { text: '🤖: @clanker an answer that names the tag' });
  doc.replyTo(agents, { text: '🤖: @clanker an agent of a reader', by: 'A reader' });
  const theirs = doc.comment({ tab: 't.1', text: '@clanker from a reader', by: 'A reader' });
  doc.replyTo(theirs, { text: 'and from the owner' });
  doc.replyTo(theirs, { text: 'and from the owner, @Clanker' });
  doc.comment({ tab: 't.1', text: '> @clanker quoted by a reader', by: 'A reader' });
  expect(texts(await read())).toEqual(['@clanker and another', 'a reader asks too, @Clanker', '@clanker from a reader', 'and from the owner, @Clanker']);
});

test('an event holds what its answer needs: the Doc and tab, the text it is on, its conversation, and who answers', async () => {
  const { doc } = docPlace();
  doc.title = 'A plan';
  Option.getOrThrow(EffectArray.head(doc.tabs)).title = 'This week';
  const read = reader(on(doc, 't.1'));
  await read();
  const t = doc.comment({ tab: 't.1', text: '@clanker a question', quote: 'some words' });
  doc.replyTo(t, { text: '🤖: - I received your message.' });
  doc.replyTo(t, { text: '🤖: 👀' });
  doc.replyTo(t, { text: 'from a reader', by: 'A reader' });
  doc.replyTo(t, { text: '@clanker another' });
  // "a question" has an answer: only "another" waits.
  expect((await read()).events.map((e) => e.event.text)).toEqual(['@clanker another']);
  expect(Option.getOrThrow(EffectArray.head((await read()).events)).event).toMatchObject({
    kind: 'comment', title: 'A plan › This week', where: 'some words', target: { kind: 'project' }, url: 'https://docs.google.com/document/d/doc-1/edit?tab=t.1', opening: NO_VALUE,
    conversation: [{ author: 'The owner', text: '@clanker a question' }, { author: 'agent', text: '🤖: - I received your message.' }, { author: 'A reader', text: 'from a reader' }, { author: 'The owner', text: '@clanker another' }],
  });
});

test.each([
  { name: 'a clanker APPROVED after a plan', posts: ['🤖: **Plan**\n- Do it.', 'clanker APPROVED'], kinds: ['plan approved'] },
  { name: 'a tagged 👍 after a plan', posts: ['🤖: **Plan**\n- Do it.', '@clanker 👍🏽'], kinds: ['plan approved'] },
  { name: 'a clanker APPROVED after a plan with a 👀 between', posts: ['🤖: **Plan**\n- Do it.', '🤖: 👀', 'Clanker APPROVED'], kinds: ['plan approved'] },
  { name: 'a clanker APPROVED after a plan with another automation\'s "..." between', posts: ['🤖: **Plan**\n- Do it.', '...', 'clanker APPROVED'], kinds: ['plan approved'] },
  { name: 'a bare "yes" after a plan approves nothing', posts: ['🤖: **Plan**\n- Do it.', 'yes'], kinds: [] },
  { name: 'an untagged 👍 after a plan approves nothing', posts: ['🤖: **Plan**\n- Do it.', '👍'], kinds: [] },
  { name: 'a tagged "yes" after a plan is a comment', posts: ['🤖: **Plan**\n- Do it.', '@clanker yes'], kinds: ['comment'] },
  { name: 'a clanker APPROVED after an answer', posts: ['🤖: - The test passed.', 'clanker APPROVED'], kinds: ['comment'] },
  { name: 'a clanker APPROVED with no agent before it', posts: ['clanker APPROVED'], kinds: ['comment', 'comment'] },
  { name: 'a tagged "no" after a plan', posts: ['🤖: **Plan**\n- Do it.', '@clanker no'], kinds: ['comment'] },
  { name: 'a second clanker APPROVED to one plan', posts: ['🤖: **Plan**\n- Do it.', 'clanker APPROVED', 'clanker APPROVED'], kinds: ['plan approved', 'comment'] },
  { name: 'a clanker APPROVED after the plan was acknowledged', posts: ['🤖: **Plan**\n- Do it.', 'clanker APPROVED', '🤖: Plan is approved, working on it...', 'clanker APPROVED'], kinds: ['comment'] },
  { name: 'a clanker APPROVED to the next plan', posts: ['🤖: **Plan**\n- Do it.', '@clanker rename it', '🤖: **Plan**\n- Do that.', 'clanker APPROVED'], kinds: ['plan approved'] },
])('$name', async ({ posts, kinds }) => {
  const { doc, source } = docPlace();
  const read = reader(source());
  await read();
  const t = doc.comment({ tab: 't.1', text: '@clanker change this' });
  for (const text of posts) doc.replyTo(t, { text });
  const { events } = await read();
  expect(events.map((e) => e.event.kind)).toEqual([...kinds] as never);
  for (const { event } of events.filter((e) => e.event.kind === 'plan approved')) expect(event.text).toStartWith('🤖: **Plan**');
});

test('a reply that is exactly "..." is an agent\'s: it is no order, and no conversation it is in shows it', async () => {
  const { doc, source } = docPlace();
  const read = reader(source());
  await read();
  const t = doc.comment({ tab: 't.1', text: '@clanker a question' });
  for (const text of [' ... ', '@clanker and this?', '... and more @clanker', '.... @clanker']) doc.replyTo(t, { text });
  const { events } = await read();
  expect(events.map((e) => e.event.text)).toEqual(['@clanker a question', '@clanker and this?', '... and more @clanker', '.... @clanker']);
  expect(Option.getOrThrow(Option.fromNullOr(Option.getOrThrow(EffectArray.get(events, 1)).event.conversation)).map((p) => p.text)).toEqual(['@clanker a question', '@clanker and this?']);
});

test("a reply goes in the comment's own thread, and that thread is all a reply is looked for in", async () => {
  const { doc } = docPlace();
  const s = on(doc, 't.1');
  const read = reader(s);
  await read();
  const asked = doc.comment({ tab: 't.1', text: '@clanker a question' });
  doc.comment({ tab: 't.1', text: '@clanker another' });
  const c = Option.getOrThrow(EffectArray.head((await read()).events));
  const made = await reply(s, c.event, '🤖: - The test passed.');
  expect(doc.posts(asked)).toEqual(['@clanker a question', '🤖: - The test passed.']);
  expect((await thread(s, c.event)).map((p) => ({ text: p.text, post: p.post, mine: p.mine }))).toEqual([{ text: '@clanker a question', post: `${asked.commentId}/${asked.headPost.postId}`, mine: true }, { text: '🤖: - The test passed.', post: made.post, mine: true }]);
});

test.each([
  { name: "someone else's untagged yes approves nothing", posts: [{ text: 'yes', by: 'A reader' }], kinds: [] },
  { name: 'an untagged yes of theirs approves nothing', posts: [{ text: 'yes' }], kinds: [] },
  { name: "someone else's tagged yes approves nothing: it is a comment", posts: [{ text: '@clanker yes', by: 'A reader' }], kinds: ['comment'] },
  { name: 'a tagged yes of theirs approves nothing: it is a comment', posts: [{ text: '@Clanker, yes!' }], kinds: ['comment'] },
  { name: "someone else's clanker APPROVED approves it", posts: [{ text: 'clanker APPROVED', by: 'A reader' }], kinds: ['plan approved'] },
  { name: "someone else's clanker APPROVED after it was approved is a comment", posts: [{ text: 'clanker APPROVED' }, { text: 'clanker APPROVED', by: 'A reader' }], kinds: ['plan approved', 'comment'] },
  { name: "someone else's tagged more than a yes is a comment", posts: [{ text: '@clanker yes, but rename it', by: 'A reader' }], kinds: ['comment'] },
])('$name', async ({ posts, kinds }) => {
  const { doc, source } = docPlace();
  const read = reader(source());
  await read();
  const t = doc.comment({ tab: 't.1', text: '@clanker change this' });
  doc.replyTo(t, { text: '🤖: **Plan**\n- Do it.' });
  for (const post of posts) doc.replyTo(t, post);
  expect((await read()).events.map((e) => e.event.kind)).toEqual([...kinds] as never);
});

test('a comment on the whole Doc is on no tab: it is not given, and the listing says so', async () => {
  const { doc, source } = docPlace();
  const read = reader(source());
  await read();
  doc.comment({ text: '@clanker on the Doc' });
  const next = await read();
  expect([texts(next), next.notes]).toEqual([[], ['1 comment is on no tab']]);
});

test('a reply in a thread whose text was deleted, its anchor with it, is still on the tab it was on', async () => {
  const { doc, source } = docPlace();
  const read = reader(source());
  const c = doc.comment({ tab: 't.1', text: '@clanker first' });
  await read();
  Option.getOrThrow(EffectArray.head(doc.tabs)).anchors.clear();
  for (const text of ['@clanker and then', '@clanker and again']) {
    doc.replyTo(c, { text });
    expect(texts(await read())).toContain(text);
  }
});

test('a comment no agent has replied to is given, however long it was there before the watch; one replied to is not', async () => {
  const { doc } = docPlace();
  doc.tab('t.1a', { under: 't.1' });
  doc.comment({ tab: 't.1a', text: '@clanker waiting since before the watch' });
  const answered = doc.comment({ tab: 't.1a', text: '@clanker answered before the watch' });
  doc.replyTo(answered, { text: '🤖: - I received your message.' });
  const shown = doc.comment({ tab: 't.1a', text: '@clanker only a 👀 so far' });
  doc.replyTo(shown, { text: '🤖: 👀' });
  // The first read of all: nothing there is from before.
  expect(given(await list(on(doc, 't.1')))).toEqual([
    '@clanker waiting since before the watch',
    '@clanker only a 👀 so far',
  ]);
});

test('a reply in a thread whose first comment was answered is given, and a clanker APPROVED to its plan is an approval', async () => {
  const { doc } = docPlace();
  const t = doc.comment({ tab: 't.1', text: '@clanker make a logo' });
  doc.replyTo(t, { text: '🤖: **Plan**\n- Draw it.' });
  const read = reader(on(doc, 't.1'));
  expect(given(await read())).toEqual([]);
  doc.replyTo(t, { text: 'clanker APPROVED' });
  const { events } = await read();
  expect(events.map((e) => ({ kind: e.event.kind, text: e.event.text }))).toEqual([{ kind: 'plan approved', text: '🤖: **Plan**\n- Draw it.' }]);
});
test('a deleted post and a bare resolve hold no words and are not given', async () => {
  const { doc, source } = docPlace();
  const c = doc.comment({ tab: 't.1', text: '@clanker kept' });
  doc.replyTo(c, { text: '@clanker removed' }).deleted = true;
  doc.replyTo(c, { text: '' }).commentAction = 'RESOLVE';
  expect((await list(source())).events.map((e) => e.event.text)).toEqual(['@clanker kept']);
});

test('a tab the Doc does not have is said to be missing, and holds up no other', async () => {
  const { doc } = docPlace();
  const read = reader(on(doc, 't.1', 't.9'));
  await read();
  doc.comment({ tab: 't.1', text: '@clanker a question' });
  const next = await read();
  expect(texts(next)).toEqual(['@clanker a question']);
  expect(next.notes).toEqual(['the Doc has no tab t.9']);
  expect(Option.getOrThrow(EffectArray.head(next.watched)).entries.map((e) => ({ name: e.name, missing: e.missing }))).toEqual([{ name: 'Tab t.1', missing: NO_VALUE }, { name: NO_VALUE, missing: 'the Doc has no such subtab' }]);
  // Once it is there, what it holds is given like anything else no agent has replied to.
  doc.tab('t.9');
  doc.comment({ tab: 't.9', text: '@clanker there when it first was' });
  expect(texts(await read())).toContain('@clanker there when it first was');
});
test('a tab that goes and comes back is the same tab: nothing on it is given again, nor left out', async () => {
  const { doc, source } = docPlace();
  const read = reader(source());
  const tab = Option.getOrThrow(EffectArray.head(doc.tabs));
  doc.comment({ tab: 't.1', text: '@clanker there all along' });
  // Each read lists what is there; its key is what the store takes once.
  const keys = async () => (await read()).events.map((e) => e.event.key);
  const first = await keys();
  doc.tabs.splice(0, 1);
  expect(await keys()).toEqual(first);
  doc.tabs.unshift(tab);
  for (let i = 0; i < 3; i++) expect(await keys()).toEqual(first);
});

test('a comment left on a tab while it was gone is found when it is back', async () => {
  const { doc, source } = docPlace();
  const read = reader(source());
  const tab = Option.getOrThrow(EffectArray.head(doc.tabs));
  await read();
  doc.tabs.splice(0, 1);
  await read();
  doc.tabs.unshift(tab);
  doc.comment({ tab: 't.1', text: '@clanker while it was gone' });
  expect(texts(await read())).toEqual(['@clanker while it was gone']);
});

test('each subtab is named by the titles of the tabs it is under and its own, as they are now', async () => {
  const { doc } = docPlace();
  doc.title = 'A plan';
  Option.getOrThrow(EffectArray.head(doc.tabs)).title = 'This week';
  doc.tab('t.1a', { under: 't.1' }).title = 'Questions';
  const read = reader(on(doc, 't.1', 't.2'));
  expect((await read()).watched).toMatchObject([{ name: 'A plan', link: 'https://docs.google.com/document/d/doc-1/edit', entries: [
    { name: 'This week', link: 'https://docs.google.com/document/d/doc-1/edit?tab=t.1', missing: NO_VALUE, coveredBy: NO_VALUE },
    { name: 'This week › Questions', link: 'https://docs.google.com/document/d/doc-1/edit?tab=t.1a', missing: NO_VALUE, coveredBy: 't.1' },
    { name: 'Tab t.2', coveredBy: NO_VALUE },
  ] }]);
  Option.getOrThrow(EffectArray.head(doc.tabs)).title = 'Next week';
  expect(Option.getOrThrow(EffectArray.get(Option.getOrThrow(EffectArray.head((await read()).watched)).entries, 1)).name).toBe('Next week › Questions');
});

// ------------------------------------------------------------------------------------------- a top-level tab and everything underneath

test('every tab under a listed top-level tab, at any depth, is watched', async () => {
  const { doc } = docPlace();
  doc.tab('t.1a', { under: 't.1' });
  doc.tab('t.1aa', { under: 't.1a' });
  const read = reader(on(doc, 't.1'));
  await read();
  for (const tab of ['t.1', 't.1a', 't.1aa']) doc.comment({ tab, text: `@clanker on ${tab}` });
  expect(given(await read())).toEqual(['t.1', 't.1a', 't.1aa'].map((tab) => `@clanker on ${tab}`));
});

test('a listed tab that is not top-level is refused, says which to list, and watches nothing', async () => {
  const { doc } = docPlace();
  Option.getOrThrow(EffectArray.head(doc.tabs)).title = 'chaine';
  doc.tab('t.1a', { under: 't.1' });
  doc.comment({ tab: 't.1a', text: '@clanker on a subtab' });
  const { events, watched, notes } = await list(on(doc, 't.1a'));
  expect(events).toEqual([]);
  expect(Option.getOrThrow(EffectArray.head(watched)).entries.map((e) => ({ id: e.id, missing: e.missing }))).toEqual([{ id: 't.1a', missing: 'it is not a top-level tab: list the top-level tab it is under, chaine, and every tab underneath that is watched' }]);
  expect(notes).toEqual(['not top-level, so not watched: t.1a']);
});

test('a tab made under a listed tab after the watch started is watched from the next read, on the same source', async () => {
  const { doc } = docPlace();
  doc.tab('t.1a', { under: 't.1' });
  const read = reader(on(doc, 't.1'));
  await read();
  // Made, and commented on, between two reads: nothing restarts.
  doc.tab('t.1ab', { under: 't.1a' });
  doc.comment({ tab: 't.1ab', text: '@clanker on a new tab' });
  const next = await read();
  expect(given(next)).toEqual(['@clanker on a new tab']);
  expect(Option.getOrThrow(EffectArray.head(next.watched)).entries.map((e) => ({ id: e.id, coveredBy: e.coveredBy }))).toEqual([
    { id: 't.1', coveredBy: NO_VALUE }, { id: 't.1a', coveredBy: 't.1' }, { id: 't.1ab', coveredBy: 't.1' },
  ]);
});

test('a tab under no listed top-level tab is not watched, nor any tab under it', async () => {
  const { doc } = docPlace();
  doc.tab('t.2a', { under: 't.2' });
  const watching = on(doc, 't.1');
  const read = reader(watching);
  await read();
  doc.tab('t.2b', { under: 't.2' });
  for (const tab of ['t.2', 't.2a', 't.2b']) doc.comment({ tab, text: `@clanker on ${tab}` });
  const next = await read();
  expect(next.events).toEqual([]);
  expect(Option.getOrThrow(EffectArray.head(next.watched)).entries.map((e) => e.id)).toEqual(['t.1']);
  // So nothing on it shows 👀.
  expect(await show(watching)).toEqual({ changed: 0, failed: [] });
});

test('a Doc that comes back without its comments fails the listing', async () => {
  const { doc, source } = docPlace();
  doc.faults.push({ on: () => true, does: { answer: () => Response.json({ tabs: [], commentsViewMode: 'COMMENTS_VIEW_MODE_OMITTED' }) } });
  const got = await Effect.runPromise(Effect.result(Effect.gen(() => source().newSince(Option.none(), NO_NEW_SINCE_OPTIONS))));
  expect(Result.isFailure(got) && got.failure._tag).toBe('ServiceUnavailable');
});

test('a reply Google did not say it saved is not known to be posted', async () => {
  const { doc, source } = docPlace();
  const s = source();
  const read = reader(s);
  await read();
  doc.comment({ tab: 't.1', text: '@clanker a question' });
  const c = Option.getOrThrow(EffectArray.head((await read()).events));
  doc.faults.push({ on: (r) => r.method === 'POST', does: { answer: () => Response.json({ commentUpdateState: 'ALL_FAILED_UNKNOWN_REASON', replies: [{ addCommentReply: { post: { postId: 'p9' } } }] }) } });
  const got = await Effect.runPromise(Effect.result(Effect.gen(() => s.reply(c.event, '🤖: - The test passed.', []))));
  expect(Result.isFailure(got) && got.failure._tag).toBe('ServiceUnavailable');
});

test('the project the Docs API counts reads against is named where the settings name one', async () => {
  const { doc, signIn } = docPlace();
  await list(new GoogleDocSource({ kind: 'google-doc', document: doc.document, tabs: ['t.1'], tokenCommand: ['unused'], quotaProject: 'a-project', tag: TAG }, { client: doc.client(), signIn }));
  expect(Option.getOrThrow(EffectArray.head(doc.requests)).headers.get('x-goog-user-project')).toBe('a-project');
});

// ----------------------------------------------------------------------------------------------- 👀 in a thread

/** The comment that starts each thread here: the owner's, for the agent. */
const ASKED = '@clanker a question';

const inThread = async (...posts: ReadonlyArray<string>) => {
  const place = docPlace();
  const source = on(place.doc, 't.1');
  const read = reader(source);
  await read();
  const t = place.doc.comment({ tab: 't.1', text: ASKED });
  for (const text of posts) place.doc.replyTo(t, { text });
  const find = async () => { await read(); return show(source); };
  /** A reply to the thread's post at `i`, 0 for the comment that starts it, is recorded. */
  const answer = (i: number) => answeredIn(place.doc).add(keyOf({ of: source.id, id: `${t.commentId}/${Option.getOrThrow(EffectArray.get([t.headPost, ...t.replies], i)).postId}` }));
  return { ...place, source, t, find, answer, said: () => place.doc.posts(t) };
};

test('one Google Docs receipt confirms only the newly acknowledged posts, with one request time', async () => {
  const { t, source, said } = await inThread('🤖: 👀', '@clanker second', '@clanker third');
  Object.assign(Option.getOrThrow(EffectArray.get(t.replies, 1)), { createTime: '2026-01-05T09:00:01Z' });
  Object.assign(Option.getOrThrow(EffectArray.get(t.replies, 2)), { createTime: '2026-01-05T09:00:02Z' });
  await list(source);
  const confirmed: Array<[string, number]> = [];
  let requests = 0;
  await Effect.runPromise(Effect.gen(() => source.showReceived({
    *desired() { return 'show'; },
    requested: () => {
      requests++;
      expect(said()).toHaveLength(4);
      return function* (key, messageAt) {
        expect(said()).toHaveLength(5);
        confirmed.push([key, messageAt]);
      };
    },
  })));
  expect(requests).toBe(1);
  expect(confirmed).toEqual([1, 2].map((i) => [
    keyOf({ of: source.id, id: `${t.commentId}/${Option.getOrThrow(EffectArray.get(t.replies, i)).postId}` }),
    Date.parse('2026-01-05T09:00:00Z') / 1000 + i,
  ]));
});

test('a Google Docs receipt for an ignored comment stays in place', async () => {
  const { source, said } = await inThread('🤖: 👀');
  await list(source);
  expect(await show(source, () => false)).toEqual({ changed: 0, failed: [] });
  expect(said()).toEqual([ASKED, '🤖: 👀']);
});

test('an older ignored post does not keep the receipt on a completed Google Docs request', async () => {
  const { source, said, t } = await inThread('@clanker second', '🤖: 👀');
  await list(source);
  const key = keyOf({ of: source.id, id: `${t.commentId}/${Option.getOrThrow(EffectArray.head(t.replies)).postId}` });
  await Effect.runPromise(Effect.gen(() => source.showReceived({
    *desired(id) { return id === key ? 'clear' : 'ignore'; },
    requested: () => { throw new Error('unexpected add'); },
  })));
  expect(said()).toEqual([ASKED, '@clanker second']);
});

test('a refused Google Docs receipt releases its claim without confirming a read', async () => {
  const { source, doc, t } = await inThread();
  await list(source);
  doc.faults.push({ on: (r) => r.method === 'POST', does: { answer: () => Response.json({ error: { code: 400 } }, { status: 400 }) } });
  const calls: string[] = [];
  const result = await Effect.runPromise(Effect.gen(() => source.showReceived({
    *desired() { return 'show'; },
    *claimReply(id) { calls.push('claim ' + id); return true; },
    *releaseReply(id) { calls.push('release ' + id); },
    requested: () => { calls.push('request'); return function* () { calls.push('confirm'); }; },
  })));
  expect(result.failed).toHaveLength(1);
  expect(calls).toEqual(['claim ' + t.commentId, 'request', 'release ' + t.commentId]);
});

test('👀 is one reply in the comment, deleted once a reply to it is recorded; the reply stays a post of its own', async () => {
  const { doc, t, find, said, answer } = await inThread();
  for (let i = 0; i < 3; i++) await find();
  expect(said()).toEqual([ASKED, '🤖: 👀']);
  doc.replyTo(t, { text: '🤖: - The test passed.' });
  answer(0);
  for (let i = 0; i < 3; i++) await find();
  expect(said()).toEqual([ASKED, '🤖: - The test passed.']);
});

test.each([
  { name: 'a comment a reply was recorded for gets none', posts: ['🤖: - The test passed.'], answered: [0], left: [ASKED, '🤖: - The test passed.'] },
  { name: 'an answer with no reply recorded for the comment answers nothing', posts: ['🤖: - The test passed.'], answered: [], left: [ASKED, '🤖: - The test passed.', '🤖: 👀'] },
  { name: 'a reply to a later comment answers no earlier one', posts: ['@clanker and this?', '🤖: - The test passed.'], answered: [1], left: [ASKED, '@clanker and this?', '🤖: - The test passed.', '🤖: 👀'] },
  { name: 'a second comment before the answer gets its own', posts: ['🤖: 👀', '@clanker and this?'], answered: [], left: [ASKED, '🤖: 👀', '@clanker and this?', '🤖: 👀'] },
  { name: 'one after both shows for both', posts: ['@clanker and this?'], answered: [], left: [ASKED, '@clanker and this?', '🤖: 👀'] },
  { name: 'their reply that does not tag the agent, after its answer, gets none', posts: ['🤖: - The test passed.', 'thanks, that works'], answered: [0], left: [ASKED, '🤖: - The test passed.', 'thanks, that works'] },
  { name: 'one too many is deleted', posts: ['🤖: 👀', '🤖: 👀'], answered: [], left: [ASKED, '🤖: 👀'] },
  { name: 'one left behind by an answer is deleted', posts: ['🤖: 👀', '🤖: - The test passed.'], answered: [0], left: [ASKED, '🤖: - The test passed.'] },
  { name: 'an acknowledgement answers nothing', posts: ['🤖: **Plan**\n- Do it.', 'clanker APPROVED', '🤖: Plan is approved, working on it...', '@clanker and this?'], answered: [0], left: [ASKED, '🤖: **Plan**\n- Do it.', 'clanker APPROVED', '🤖: Plan is approved, working on it...', '@clanker and this?', '🤖: 👀'] },
  { name: 'an approval gets none', posts: ['🤖: **Plan**\n- Do it.', 'clanker APPROVED'], answered: [0], left: [ASKED, '🤖: **Plan**\n- Do it.', 'clanker APPROVED'] },
  { name: 'another automation\'s "..." is no 👀 of ours: it is left, and ours is shown', posts: ['...'], answered: [], left: [ASKED, '...', '🤖: 👀'] },
  { name: 'another automation\'s "..." stays once a reply is recorded', posts: ['...', '🤖: 👀', '🤖: - The test passed.'], answered: [0], left: [ASKED, '...', '🤖: - The test passed.'] },
])('👀 in a thread: $name', async ({ posts, answered: replied, left }) => {
  const { find, said, answer } = await inThread(...posts);
  for (const i of replied) answer(i);
  for (let i = 0; i < 2; i++) await find();
  expect(said()).toEqual([...left]);
});

test("👀 goes on no comment that isn't queued, and none of a reader's is deleted", async () => {
  const { doc, t, source } = await inThread();
  doc.replyTo(t, { text: '🤖: 👀', by: 'A reader' });
  await list(source);
  await show(source, () => false);
  expect(doc.posts(t)).toEqual([ASKED, '🤖: 👀']);
});

test("a reader's 🤖: 👀 shows for nothing of ours, and is left alone", async () => {
  const { doc, t, find, said, answer } = await inThread();
  doc.replyTo(t, { text: '🤖: 👀', by: 'A reader' });
  expect(await find()).toEqual({ changed: 1, failed: [] });
  expect(said()).toEqual([ASKED, '🤖: 👀', '🤖: 👀']);
  doc.replyTo(t, { text: '🤖: - The test passed.' });
  answer(0);
  expect(await find()).toEqual({ changed: 1, failed: [] });
  expect(said()).toEqual([ASKED, '🤖: 👀', '🤖: - The test passed.']);
  expect(await find()).toEqual({ changed: 0, failed: [] });
});

test("a reader's reply that tags the agent gets 👀 until a reply to it is recorded; one that doesn't gets none", async () => {
  const { doc, t, find, said, answer } = await inThread('🤖: - The test passed.');
  answer(0);
  doc.replyTo(t, { text: 'a reader not tagging it', by: 'A reader' });
  await find();
  expect(said()).toEqual([ASKED, '🤖: - The test passed.', 'a reader not tagging it']);
  doc.replyTo(t, { text: '@clanker and this?', by: 'A reader' });
  await find();
  expect(said()).toEqual([ASKED, '🤖: - The test passed.', 'a reader not tagging it', '@clanker and this?', '🤖: 👀']);
  doc.replyTo(t, { text: '🤖: - That passed too.' });
  answer(3);
  await find();
  expect(said()).toEqual([ASKED, '🤖: - The test passed.', 'a reader not tagging it', '@clanker and this?', '🤖: - That passed too.']);
});

test("a reader's plan is no plan of ours: a clanker APPROVED to it is a comment like any other", async () => {
  const { doc, t, source } = await inThread();
  doc.replyTo(t, { text: '🤖: **Plan**\n- Do it.', by: 'A reader' });
  doc.replyTo(t, { text: 'clanker APPROVED' });
  const { cursor } = await list(source);
  expect((await list(source, Option.some(cursor))).events.map((e) => e.event.kind)).toEqual(['comment', 'comment']);
});

test('a 👀 whose answer was lost is not posted again while a read may not show it', async () => {
  const { doc, find, said } = await inThread();
  doc.everyRead = 30_000;
  doc.faults.push({ on: (r) => r.method === 'POST', does: 'lost' });
  expect((await find()).failed.length).toBe(1);
  expect(said()).toEqual([ASKED, '🤖: 👀']);
  // Google's reads are behind its writes: the thread is given as it was.
  Option.getOrThrow(EffectArray.head(doc.threads)).replies.length = 0;
  await find();
  expect(said()).toEqual([ASKED]);
});

test('a 👀 Google refused is tried again after the next read', async () => {
  const { doc, find, said } = await inThread();
  doc.everyRead = 30_000;
  doc.faults.push({ on: (r) => r.method === 'POST', does: { answer: () => Response.json({ error: { code: 400 } }, { status: 400 }) } });
  expect((await find()).failed.length).toBe(1);
  expect(said()).toEqual([ASKED]);
  expect(await find()).toEqual({ changed: 1, failed: [] });
  expect(said()).toEqual([ASKED, '🤖: 👀']);
});

const settle = (source: ICommentSource, signal: Listing['settles'][number]) => Effect.runPromise(Effect.gen(() => source.settle(signal)));
const DONE = '🤖: - Done in https://github.com/o/r/commit/0123. I renamed it.';

test('each comment is given whole on every read, open until it is resolved, and one that is resolved is still given', async () => {
  const { doc } = docPlace();
  const read = reader(on(doc, 't.1'));
  await read();
  const thread = doc.comment({ tab: 't.1', text: '@clanker rename it', by: 'A reader' });
  const plan = doc.replyTo(thread, { text: '🤖: **Plan**\n- I will rename it.' });
  const approved = doc.replyTo(thread, { text: 'clanker APPROVED', by: 'A reader' });
  const { events, threads } = await read();
  const snapshot = {
    discussion: thread.commentId, conversation: thread.commentId, ref: JSON.stringify({ commentId: thread.commentId }), closed: false,
    posts: [
      { post: `${thread.commentId}/${thread.headPost.postId}`, mine: false, text: '@clanker rename it' },
      { post: `${thread.commentId}/${plan.postId}`, mine: true, text: '🤖: **Plan**\n- I will rename it.', approvalKey: Option.some(Option.getOrThrow(EffectArray.findFirst(events, (e) => e.event.kind === 'plan approved')).event.key) },
      { post: `${thread.commentId}/${approved.postId}`, mine: false, text: 'clanker APPROVED' },
    ],
  };
  expect(threads).toHaveLength(1);
  const firstThread = Option.getOrThrow(EffectArray.head(threads));
  expect(firstThread).toMatchObject(snapshot);
  expect(firstThread.posts.filter((p) => Option.isSome(p.approvalKey))).toHaveLength(1);
  expect((await read()).threads).toEqual(threads);
  thread.status = 'RESOLVED';
  expect((await read()).threads).toEqual([{ ...firstThread, closed: true }]);
  thread.status = 'OPEN';
  expect((await read()).threads).toEqual(threads);
});

test('a COMPLETE, whoever gives it, resolves the comment once with no Done, the way the editor does, and is read again the same', async () => {
  const { doc } = docPlace();
  const source = on(doc, 't.1');
  const read = reader(source);
  await read();
  const thread = doc.comment({ tab: 't.1', text: '@clanker rename it' });
  doc.replyTo(thread, { text: '🤖: **Plan**\n- I will rename it.' });
  // Google shows programs no reactions: only the text command settles a comment, and a pending plan holds none back.
  expect((await read()).settles).toEqual([]);
  doc.replyTo(thread, { text: 'CLANKER COMPLETE', by: 'A reader' });
  const { events, settles } = await read();
  expect(events).toEqual([]);
  expect(settles.map(({ said, discussion, conversation }) => ({ said, discussion, conversation }))).toEqual([
    { said: 'clanker COMPLETE', discussion: thread.commentId, conversation: thread.commentId },
  ]);
  const signal = Option.getOrThrow(EffectArray.head(settles));
  expect(await settle(source, signal)).toEqual({ settled: 'resolved the comment' });
  expect(thread.status).toBe('RESOLVED');
  const lastReply = Option.getOrThrow(EffectArray.last(thread.replies));
  expect(lastReply).toMatchObject({ commentAction: 'RESOLVE', author: { me: true } });
  expect(Option.fromUndefinedOr(lastReply.content)).toEqual(Option.none());
  expect(await settle(source, signal)).toEqual({ settled: 'the comment was resolved already' });
  expect(thread.replies.filter((p) => p.commentAction === 'RESOLVE')).toHaveLength(1);
  // A resolved comment still gives its signal, the same one: the watch knows it settled after a restart too.
  expect((await read()).settles.map((signal) => signal.key)).toEqual(settles.map((signal) => signal.key));
});

test('a comment this account may not resolve stays open, naming the access it needs, and takes no notice once it is resolved', async () => {
  const { doc } = docPlace();
  const source = on(doc, 't.1');
  const read = reader(source);
  await read();
  const thread = doc.comment({ tab: 't.1', text: '@clanker rename it' });
  doc.replyTo(thread, { text: 'clanker COMPLETE' });
  const signal = Option.getOrThrow(EffectArray.head((await read()).settles));
  const place = () => Effect.runPromise(Effect.gen(() => source.noticePlace(signal)));
  expect(await place()).toEqual(Option.some({ ref: signal.ref, opening: Option.none() }));
  doc.faults.push({ on: (r) => r.method === 'POST', does: { answer: () => Response.json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }, { status: 403 }) } });
  expect(await settle(source, signal)).toEqual({ missing: {
    permission: 'Editor access to this Doc for the account posting this', grant: 'have the Doc’s owner click Share and set that account to Editor',
  } });
  expect(thread.status).not.toBe('RESOLVED');
  expect(await settle(source, signal)).toEqual({ settled: 'resolved the comment' });
  expect(await place()).toEqual(Option.none());
});

test('a question after the Done holds no COMPLETE back: the comment is resolved', async () => {
  const { doc } = docPlace();
  const source = on(doc, 't.1');
  const read = reader(source);
  await read();
  const thread = doc.comment({ tab: 't.1', text: '@clanker rename it' });
  doc.replyTo(thread, { text: DONE });
  doc.replyTo(thread, { text: '@clanker and the date?' });
  doc.replyTo(thread, { text: 'clanker COMPLETE' });
  const { events, settles } = await read();
  expect(events.map((e) => e.event.text)).toEqual(['@clanker and the date?']);
  expect(settles.map((signal) => signal.said)).toEqual(['clanker COMPLETE']);
  expect(await settle(source, Option.getOrThrow(EffectArray.head(settles)))).toEqual({ settled: 'resolved the comment' });
  expect(thread.status).toBe('RESOLVED');
});

test('a comment the watch answered after it was resolved is resolved again by the same settle, once', async () => {
  const { doc } = docPlace();
  const source = on(doc, 't.1');
  const read = reader(source);
  await read();
  const thread = doc.comment({ tab: 't.1', text: '@clanker rename it' });
  doc.replyTo(thread, { text: 'clanker COMPLETE' });
  const { settles } = await read();
  const signal = Option.getOrThrow(EffectArray.head(settles));
  expect(await settle(source, signal)).toEqual({ settled: 'resolved the comment' });
  // Someone reopens it, as a reply can.
  thread.status = 'OPEN';
  expect(await settle(source, signal)).toEqual({ settled: 'resolved the comment' });
  expect(thread).toMatchObject({ status: 'RESOLVED' });
  expect(await settle(source, signal)).toEqual({ settled: 'the comment was resolved already' });
  expect(thread.replies.filter((p) => p.commentAction === 'RESOLVE')).toHaveLength(2);
});

test('words after the Done that do not tag the agent are people talking: nothing waits on them, and a COMPLETE resolves the comment', async () => {
  const { doc } = docPlace();
  const source = on(doc, 't.1');
  const read = reader(source);
  await read();
  const thread = doc.comment({ tab: 't.1', text: '@clanker rename it' });
  doc.replyTo(thread, { text: DONE });
  doc.replyTo(thread, { text: 'Sam, does this look right to you?', by: 'A reader' });
  doc.replyTo(thread, { text: 'it does, thanks' });
  doc.replyTo(thread, { text: 'clanker COMPLETE' });
  const { events, settles } = await read();
  expect(events).toEqual([]);
  expect(settles.map((signal) => signal.said)).toEqual(['clanker COMPLETE']);
  expect(await settle(source, Option.getOrThrow(EffectArray.head(settles)))).toEqual({ settled: 'resolved the comment' });
});

test('a reminder follows the exact tagged post only while its discussion is open under a watched tab', async () => {
  const { doc } = docPlace();
  const source = on(doc, 't.1', 't.2');
  const read = reader(source);
  const thread = doc.comment({ tab: 't.1', text: 'A question for a colleague.' });
  const post = doc.replyTo(thread, { text: '@clanker can you check this?' });
  const event = Option.getOrThrow(EffectArray.head((await read()).events)).event;
  expect(source.acceptsReminder({ ...event, legacyComment: false })).toBe(true);
  expect(on(doc, 't.1').acceptsReminder({ ...event, legacyComment: false })).toBe(false);
  expect(source.acceptsReminder({ ...event, ref: '{', legacyComment: false })).toBe(false);
  post.content = 'A question for someone else.';
  await read();
  expect(source.acceptsReminder({ ...event, legacyComment: false })).toBe(false);
  post.content = '@clanker can you check this?';
  thread.status = 'RESOLVED';
  await read();
  expect(source.acceptsReminder({ ...event, legacyComment: false })).toBe(false);
  thread.status = 'OPEN';
  const anchorId = Option.getOrThrow(Option.fromUndefinedOr(thread.anchorId));
  Option.getOrThrow(doc.find('t.1')).anchors.delete(anchorId);
  Option.getOrThrow(doc.find('t.2')).anchors.add(anchorId);
  await read();
  expect(source.acceptsReminder({ ...event, legacyComment: false })).toBe(true);
  Option.getOrThrow(doc.find('t.2')).anchors.delete(anchorId);
  doc.tab('t.3').anchors.add(anchorId);
  await read();
  expect(source.acceptsReminder({ ...event, legacyComment: false })).toBe(false);
});
