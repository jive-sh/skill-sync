/** What only pull requests have: three kinds of comment, reactions, the cheap poll, repositories and authors. */
import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import { FakeSignIn } from '../../../fakes/fake-fetch.test';
import { ACCOUNT, REPO, type FakeGitHub } from '../../fakes/fake-pulls.test';
import { pullsPlace, TAG } from '../../fakes/places.test';
import { acknowledgementLine } from '../../protocol';
import { NO_NEW_SINCE_OPTIONS, type ICommentSource, type Listing } from '../interface';
import { GitHubPullRequestsSource, nextPage } from './impl';
import { PLANS_A_QUERY } from './queries';
import { KEPT_OPEN } from '../kept-open';

const NULL = Option.getOrNull(Option.none());
const UNDEFINED = Option.getOrUndefined(Option.none());
const list = (source: ICommentSource, cursor: Option.Option<string>): Promise<Listing> => Effect.runPromise(Effect.gen(() => source.newSince(cursor, NO_NEW_SINCE_OPTIONS)));
/** Shows 👀, with the events in `answered` taken as having a reply recorded, as the store keeps them. */
const show = (source: ICommentSource, answered: ReadonlySet<string> = new Set()) => Effect.runPromise(Effect.gen(() => source.showReceived({ *desired(key) { return answered.has(key) ? 'clear' : 'show'; }, requested: () => function* () {} })));
const texts = (l: Listing) => l.events.map((e) => e.event.text).sort();
const kinds = (l: Listing) => l.events.map((e) => e.event.kind);
const reader = (source: ICommentSource) => { let cursor: Option.Option<string> = Option.none(); return async () => { const l = await list(source, cursor); cursor = Option.some(l.cursor); return l; }; };
const watching = (github: FakeGitHub, pairs: ReadonlyArray<readonly [string, string]>) =>
  new GitHubPullRequestsSource({ pairs: pairs.map(([repository, author]) => ({ repository, author })), tag: TAG }, { client: github.client(), signIn: new FakeSignIn() });
/** A place read once, a minute on. */
const setUp = async () => {
  const place = pullsPlace();
  const source = place.source();
  const read = reader(source);
  await read();
  place.github.now += 60;
  place.github.asked.length = 0;
  return { ...place, source, read, names: () => place.github.asked.map((a) => a.name) };
};
test('the signed repository and watched author must match before GitHub gets an eyes mutation or a details query', async () => {
  const { github, pull, source: make } = pullsPlace();
  const source = make();
  const cursor = Option.some((await list(source, Option.none())).cursor);
  github.now += 60;
  const post = github.note({ on: pull, text: '@clanker please review' });
  const seen: number[] = [];
  const receive = (tenant: string, candidate = post) => Effect.runPromise(Effect.gen(() => source.newSince(cursor, {
    ...NO_NEW_SINCE_OPTIONS,
    pickup: Option.some({
      notice: { type: 'commentEvent', id: '1'.repeat(64), platform: 'github', tenant, resource: REPO,
        conversation: String(pull), post: github.nodeId(candidate), kind: 'comment', fallback: false },
      *eligible() { return true; }, requested: (_, at) => function* () { seen.push(at); },
    }),
  })));
  github.asked.length = 0;
  expect((await receive('43')).events).toHaveLength(0);
  expect(github.eyes(post)).toBe(0);
  expect((await receive('42')).events).toHaveLength(1);
  expect(github.asked.map(a => a.name)).toEqual(['Candidate', 'Candidate', 'AddEyes', 'Details']);
  expect(github.eyes(post)).toBe(1);
  for (const kind of ['line', 'review'] as const) {
    const pending = github.note({ on: pull, text: '@clanker still writing', kind, pending: true });
    expect((await receive('42', pending)).events).toHaveLength(0);
    expect(github.eyes(pending)).toBe(0);
  }
  expect(seen).toHaveLength(1);
});

const PLAN = '🤖: **Plan**\n- Do it.';

test("tagged comments, whoever wrote them, on the watched authors' open pull requests alone", async () => {
  const { github, pull, read } = await setUp();
  const other = github.pull({ author: 'another-author' });
  const top = github.note({ on: pull, text: '@clanker on a line', kind: 'line' });
  github.note({ on: pull, text: 'in its thread, @Clanker', kind: 'line', thread: top.id });
  github.note({ on: pull, text: 'conversation @clanker' });
  github.note({ on: pull, text: '@clanker a review', kind: 'review' });
  github.note({ on: pull, text: 'Sam, can you look?' });
  github.note({ on: pull, text: '@clanker from a reader', by: 'a-reader' });
  github.note({ on: pull, text: '@clanker a reader on a line', kind: 'line', by: 'a-reader' });
  github.note({ on: pull, text: '@clanker a reader in its thread', kind: 'line', thread: top.id, by: 'a-reader' });
  github.note({ on: pull, text: '@clanker a review by a reader', kind: 'review', by: 'a-reader' });
  github.note({ on: pull, text: 'a reader not tagging it', by: 'a-reader' });
  github.note({ on: pull, text: '🤖: @clanker an agent of a reader said so', by: 'a-reader' });
  github.note({ on: pull, text: '@clanker still being written', kind: 'review', pending: true });
  github.note({ on: pull, text: '@clanker on a line still being written', kind: 'line', pending: true });
  github.note({ on: pull, text: '🤖: @clanker an agent said so' });
  github.note({ on: pull, text: '> @clanker quoted' });
  github.note({ on: other, text: "@clanker on another author's" });
  expect(texts(await read())).toEqual([
    '@clanker a reader in its thread', '@clanker a reader on a line', '@clanker a review', '@clanker a review by a reader', '@clanker from a reader', '@clanker on a line',
    'conversation @clanker', 'in its thread, @Clanker',
  ]);
});

test('a comment that comes to tag the agent when it is edited counts from then', async () => {
  const { github, pull, read } = await setUp();
  const note = github.note({ on: pull, text: 'rename this' });
  expect(texts(await read())).toEqual([]);
  github.now += 60;
  github.edit(note, 'rename this @clanker');
  expect(texts(await read())).toEqual(['rename this @clanker']);
});

test('each kind of comment says where it is, and what its reply opens with', async () => {
  const { github, pull, read } = await setUp();
  const line = github.note({ on: pull, text: '@clanker on a line', kind: 'line' });
  const conversation = github.note({ on: pull, text: '@clanker in the conversation' });
  const review = github.note({ on: pull, text: '@clanker a review', kind: 'review' });
  const { events } = await read();
  const of = (kind: string) => Option.getOrThrow(EffectArray.findFirst(events, (e) => e.event.kind === kind)).event;
  expect(of('line comment')).toMatchObject({ where: 'src/a.ts line 6', opening: NULL, url: github.url(line), title: 'Change 1', target: { kind: 'pull request', url: `https://github.com/${REPO}/pull/1` } });
  expect(of('comment')).toMatchObject({ where: NULL, opening: github.url(conversation) });
  expect(of('review')).toMatchObject({ where: NULL, opening: github.url(review) });
});

test.each([
  { name: 'a 👍 approves it', content: 'THUMBS_UP' as const, by: ACCOUNT, kind: ['plan approved'] },
  { name: 'a 👎 rejects it', content: 'THUMBS_DOWN' as const, by: ACCOUNT, kind: ['plan rejected'] },
  { name: "someone else's 👍 is none", content: 'THUMBS_UP' as const, by: 'a-reader', kind: [] },
  { name: 'another reaction is none', content: 'HEART' as const, by: ACCOUNT, kind: [] },
])('a plan: $name', async ({ content, by, kind }) => {
  const { github, pull, read, names } = await setUp();
  const plan = github.note({ on: pull, text: PLAN });
  github.now += 60;
  await read();
  github.asked.length = 0;
  const reaction = github.react(plan, content, by);
  const l = await read();
  // A reaction changes no `updatedAt`: it comes with the poll, and nothing is read in full for it.
  expect(names()).toEqual(['Poll']);
  expect(kinds(l)).toEqual([...kind] as never);
  const verdict = `${github.nodeId(plan)}/${content === 'THUMBS_UP' ? 'approved' : 'rejected'}`;
  for (const { event } of l.events) expect(event).toMatchObject({ post: `verdict:${verdict}`, text: PLAN, opening: github.url(plan), acknowledgementLine: content === 'THUMBS_UP' ? acknowledgementLine(verdict) : NULL });
  expect(reaction.content).toBe(content);
});

test('a 👍 taken back and given again is the same verdict, with the same hidden line; a 👎 is another, and so is a 👍 after it once', async () => {
  const { github, pull, read } = await setUp();
  const plan = github.note({ on: pull, text: PLAN });
  github.now += 60;
  await read();
  // Once a plan has a verdict the cheap poll no longer reads its reactions: they are read with the next change to its pull request.
  const verdicts = async () => {
    github.note({ on: pull, text: 'something else' });
    github.now += 60;
    return (await read()).events.filter((e) => e.event.kind !== 'comment').map((e) => ({ key: e.event.key, kind: e.event.kind, line: e.event.acknowledgementLine }));
  };
  github.react(plan, 'THUMBS_UP');
  const first = Option.getOrThrow(EffectArray.head(await verdicts()));
  expect(first.kind).toBe('plan approved');
  plan.reactions.length = 0;
  github.react(plan, 'THUMBS_UP');
  expect(await verdicts()).toEqual([first]);
  plan.reactions.length = 0;
  github.react(plan, 'THUMBS_DOWN');
  github.react(plan, 'THUMBS_UP');
  const after = await verdicts();
  expect(after.map((v) => v.kind).sort()).toEqual(['plan approved', 'plan rejected']);
  expect(EffectArray.findFirst(after, (v) => v.kind === 'plan approved')).toEqual(Option.some(first));
});

test.each([
  { name: 'an answer', text: '🤖: - The test passed.' },
  { name: "a person's plan", text: PLAN.slice('🤖: '.length) },
  { name: 'an acknowledgement', text: `🤖: Plan is approved, working on it...\n\n${acknowledgementLine('x')}` },
])('a 👍 on $name is no verdict', async ({ text }) => {
  const { github, pull, read } = await setUp();
  github.react(github.note({ on: pull, text }), 'THUMBS_UP');
  expect(kinds(await read())).toEqual([]);
});

test("someone else's 🤖: plan is no plan of ours", async () => {
  const { github, pull, read } = await setUp();
  github.react(github.note({ on: pull, text: PLAN, by: 'a-reader' }), 'THUMBS_UP');
  expect(kinds(await read())).toEqual([]);
});

test('a plan in a line thread is approved there', async () => {
  const { github, pull, read } = await setUp();
  const top = github.note({ on: pull, text: '@clanker rename this', kind: 'line' });
  const plan = github.note({ on: pull, text: PLAN, kind: 'line', thread: top.id });
  github.react(plan, 'THUMBS_UP');
  expect((await read()).events.map((e) => ({ kind: e.event.kind, opening: e.event.opening, where: e.event.where }))).toEqual([
    { kind: 'line comment', opening: NULL, where: 'src/a.ts line 6' }, { kind: 'plan approved', opening: NULL, where: 'src/a.ts line 6' },
  ]);
});

test('in a thread the agent answered, a reply counts only where it tags the agent; a "yes", bare or tagged, approves nothing, and clanker APPROVED does', async () => {
  const { github, pull, read } = await setUp();
  const top = github.note({ on: pull, text: '@clanker rename this', kind: 'line' });
  github.note({ on: pull, text: PLAN, kind: 'line', thread: top.id });
  github.note({ on: pull, text: 'Sam, is this the name we agreed?', kind: 'line', thread: top.id });
  github.note({ on: pull, text: 'yes', kind: 'line', thread: top.id, by: 'a-reader' });
  github.note({ on: pull, text: 'yes', kind: 'line', thread: top.id });
  github.note({ on: pull, text: '@clanker yes', kind: 'line', thread: top.id });
  github.note({ on: pull, text: 'clanker APPROVED', kind: 'line', thread: top.id });
  expect((await read()).events.map((e) => ({ kind: e.event.kind, text: e.event.text }))).toEqual([
    { kind: 'line comment', text: '@clanker rename this' },
    { kind: 'line comment', text: '@clanker yes' },
    { kind: 'plan approved', text: PLAN },
  ]);
});

// ------------------------------------------------------------------------------------------------ the cheap poll

test('a poll costs 1 point, reads a pull request in full only when its updatedAt changed, and asks about open plans each time', async () => {
  const { github, pull, read } = await setUp();
  for (let i = 0; i < 9; i++) github.pull({ author: 'an-author' });
  const plan = github.note({ on: pull, text: PLAN });
  github.now += 60;
  await read();
  github.asked.length = 0;
  const quiet = await read();
  expect(github.asked.map((a) => ({ name: a.name, cost: a.cost, plans: a.variables.plans }))).toEqual([{ name: 'Poll', cost: 1, plans: [github.nodeId(plan)] }]);
  expect(quiet.notes).toEqual(['1 point, 4000 left this hour; 0 of 10 pull requests read in full, 1 plans, discussions and review threads checked']);
  github.asked.length = 0;
  github.now += 60;
  github.note({ on: 3, text: 'chatter' });
  github.now += 60;
  await read();
  expect(github.asked.map((a) => ({ name: a.name, ids: a.variables.ids }))).toEqual([{ name: 'Poll', ids: UNDEFINED }, { name: 'Details', ids: ['PR_3'] }]);
  // A decided plan is still asked about: it starts its discussion, which a 🎉 on it settles whenever it is given.
  github.react(plan, 'THUMBS_DOWN');
  await read();
  github.asked.length = 0;
  await read();
  expect(github.asked.map((a) => a.variables.plans)).toEqual([[github.nodeId(plan)]]);
});

test('a comment left in the second its pull request was read is still found', async () => {
  const { github, pull, read } = await setUp();
  github.note({ on: pull, text: '@clanker one' });
  expect(texts(await read())).toEqual(['@clanker one']);
  github.note({ on: pull, text: '@clanker two' });
  github.now += 30;
  expect(texts(await read())).toEqual(['@clanker one', '@clanker two']);
  github.asked.length = 0;
  github.now += 30;
  await read();
  expect(github.asked.map((a) => a.name)).toEqual(['Poll']);
});

test('a hundred repositories and authors are one poll of 1 point', async () => {
  const github = pullsPlace().github;
  const pairs = Array.from({ length: 10 }, (_, r) => { github.repositories.add(`o/r${r}`); return Array.from({ length: 10 }, (_x, a) => { github.accounts.add(`a${a}`); return [`o/r${r}`, `a${a}`] as const; }); }).flat();
  const source = watching(github, pairs);
  await list(source, Option.none());
  expect(github.asked.map((a) => ({ name: a.name, cost: a.cost }))).toEqual([{ name: 'Poll', cost: 1 }]);
  expect((await list(source, Option.none())).notes[0]).toStartWith('1 point, ');
});

test('the first listing after a restart reads every open pull request, and gives what is there again', async () => {
  const { github, pull, read } = await setUp();
  github.note({ on: pull, text: '@clanker a question' });
  const before = await read();
  github.asked.length = 0;
  const again = await list(pullsPlaceOn(github), Option.some(before.cursor));
  expect(texts(again)).toEqual(['@clanker a question']);
  expect(github.asked.map((a) => a.name)).toEqual(['Poll', 'Details']);
});
const pullsPlaceOn = (github: FakeGitHub) => watching(github, [[REPO, 'an-author']]);

test('more than one page of anything is read: pull requests, comments, reviews, lines of a review, open plans', async () => {
  const { github, pull, read } = await setUp();
  for (let i = 0; i < 120; i++) github.note({ on: pull, text: `@clanker conversation ${i}` });
  for (let i = 0; i < 70; i++) github.note({ on: pull, text: `@clanker review ${i}`, kind: 'review' });
  const wrapper = github.note({ on: pull, text: '', kind: 'review' });
  for (let i = 0; i < 130; i++) github.note({ on: pull, text: `@clanker line ${i}`, kind: 'line', review: wrapper.id });
  expect((await read()).events.length).toBe(320);
  for (let i = 0; i < 120; i++) github.pull({ author: 'an-author' });
  const { watched } = await read();
  const firstWatched = Option.getOrThrow(EffectArray.head(watched));
  const firstEntry = Option.getOrThrow(EffectArray.head(firstWatched.entries));
  expect(Option.getOrThrow(Option.fromNullOr(firstEntry.pulls)).length).toBe(121);
  const plans = Array.from({ length: PLANS_A_QUERY + 5 }, (_, i) => github.note({ on: 50 + (i % 60), text: PLAN }));
  github.now += 60;
  for (const p of plans) github.edit(p, PLAN);
  await read();
  for (const p of plans) github.react(p, 'THUMBS_UP');
  expect(kinds(await read()).filter((k) => k === 'plan approved').length).toBe(plans.length);
});

test('an old pull request is not read back further than it was watched', async () => {
  const { github, pull, read } = await setUp();
  github.now -= 3600;
  for (let i = 0; i < 90; i++) github.note({ on: pull, text: `@clanker old ${i}` });
  github.now += 3600;
  github.note({ on: pull, text: '@clanker new' });
  github.asked.length = 0;
  expect(texts(await read())).toEqual(['@clanker new']);
  expect(github.asked.map((a) => a.name)).toEqual(['Poll', 'Details']);
});

test('what was left before a pull request closed is still found, once it is closed', async () => {
  const { github, pull, read } = await setUp();
  github.note({ on: pull, text: '@clanker before it closed' });
  github.close(pull);
  expect(texts(await read())).toEqual(['@clanker before it closed']);
  github.asked.length = 0;
  expect(texts(await read())).toEqual([]);
  expect(github.asked.map((a) => a.name)).toEqual(['Poll']);
});

test('what a closed pull request said is given again until its listing was taken', async () => {
  const { github, pull, source } = await setUp();
  const { cursor } = await list(source, Option.none());
  github.now += 60;
  github.note({ on: pull, text: '@clanker before it closed' });
  github.close(pull);
  for (let i = 0; i < 2; i++) expect(texts(await list(source, Option.some(cursor)))).toEqual(['@clanker before it closed']);
});

test('what was left while the machine was off is found when it is on again, and nothing from before it was first watched', async () => {
  const place = pullsPlace();
  const { github, pull } = place;
  const old = github.note({ on: pull, text: '@clanker old' });
  github.react(github.note({ on: pull, text: PLAN }), 'THUMBS_UP');
  github.now += 3600;
  const first = await list(place.source(), Option.none());
  expect(texts(first)).toEqual([]);
  github.now += 3 * 24 * 3600;
  github.note({ on: pull, text: '@clanker days ago' });
  github.edit(old, '@clanker old, edited');
  expect(texts(await list(place.source(), Option.some(first.cursor)))).toEqual(['@clanker days ago']);
});

test('an author watched later gives nothing from before, and one taken away starts again when they are back', async () => {
  const { github } = pullsPlace();
  const one = watching(github, [[REPO, 'an-author']]);
  const both = watching(github, [[REPO, 'an-author'], [REPO, 'another-author']]);
  const first = await list(one, Option.none());
  github.now += 60;
  github.note({ on: 2, text: '@clanker before' });
  github.now += 60;
  const second = await list(both, Option.some(first.cursor));
  expect(texts(second)).toEqual([]);
  github.now += 60;
  github.note({ on: 2, text: '@clanker after' });
  expect(texts(await list(both, Option.some(second.cursor)))).toEqual(['@clanker after']);
});

// -------------------------------------------------------------------------------------------- what is being watched

test('each repository, its authors and their open pull requests, by the names GitHub gives them', async () => {
  const { github } = pullsPlace();
  github.repositories.add('Other-Owner/Other-Repo');
  github.pull({ author: 'an-author', title: 'Second change' });
  github.pull({ author: 'an-author', title: 'Merged already', open: false });
  github.pull({ author: 'an-author', title: 'Elsewhere', repo: 'Other-Owner/Other-Repo' });
  const { watched } = await list(watching(github, [['SOME-OWNER/some-repo', 'AN-AUTHOR'], ['SOME-OWNER/some-repo', 'another-author'], ['other-owner/other-repo', 'AN-AUTHOR']]), Option.none());
  expect(watched).toEqual([
    { id: 'some-owner/some-repo', kind: 'github-pull-requests', name: REPO, link: `https://github.com/${REPO}`, missing: NULL, entries: [
      { id: 'an-author', name: 'An-Author', link: 'https://github.com/An-Author', missing: NULL, pulls: [
        { title: 'Change 1', number: 1, link: `https://github.com/${REPO}/pull/1` }, { title: 'Second change', number: 3, link: `https://github.com/${REPO}/pull/3` },
      ], coveredBy: NULL },
      { id: 'another-author', name: 'Another-Author', link: 'https://github.com/Another-Author', missing: NULL, pulls: [{ title: 'Change 2', number: 2, link: `https://github.com/${REPO}/pull/2` }], coveredBy: NULL },
    ] },
    { id: 'other-owner/other-repo', kind: 'github-pull-requests', name: 'Other-Owner/Other-Repo', link: 'https://github.com/Other-Owner/Other-Repo', missing: NULL, entries: [
      { id: 'an-author', name: 'An-Author', link: 'https://github.com/An-Author', missing: NULL, pulls: [{ title: 'Elsewhere', number: 5, link: 'https://github.com/Other-Owner/Other-Repo/pull/5' }], coveredBy: NULL },
    ] },
  ]);
});

test('a repository that cannot be read is said to be, holds up no other, and loses nothing when it can be again', async () => {
  const { github, pull } = pullsPlace();
  github.repositories.add('o/other');
  const elsewhere = github.pull({ author: 'an-author', repo: 'o/other' });
  const read = reader(watching(github, [[REPO, 'an-author'], ['o/other', 'an-author']]));
  await read();
  github.now += 60;
  github.repositories.delete('o/other');
  github.note({ on: pull, text: '@clanker here' });
  github.note({ on: elsewhere, text: '@clanker there' });
  const without = await read();
  expect(texts(without)).toEqual(['@clanker here']);
  expect(without.watched.map((w) => w.missing)).toEqual([NULL, "not there, or the signed-in account can't see it"]);
  github.now += 60;
  github.repositories.add('o/other');
  expect(texts(await read())).toEqual(['@clanker here', '@clanker there']);
});

test('a pull request that closes while its repository cannot be read is read a last time once it can be', async () => {
  const { github, pull, read } = await setUp();
  github.note({ on: pull, text: '@clanker before' });
  await read();
  github.now += 60;
  github.repositories.delete(REPO);
  await read();
  github.note({ on: pull, text: '@clanker left as it closed' });
  github.close(pull);
  github.now += 60;
  await read();
  github.repositories.add(REPO);
  expect(texts(await read())).toContain('@clanker left as it closed');
});

test('an author GitHub has no account for is said to be missing, and starts when there is one', async () => {
  const { github, pull } = pullsPlace();
  const read = reader(watching(github, [[REPO, 'an-author'], [REPO, 'no-such-author']]));
  await read();
  github.now += 60;
  github.note({ on: pull, text: '@clanker a question' });
  const next = await read();
  expect(texts(next)).toEqual(['@clanker a question']);
  expect(Option.getOrThrow(EffectArray.head(next.watched)).entries.map((e) => ({ name: e.name, missing: e.missing }))).toEqual([{ name: 'An-Author', missing: NULL }, { name: 'no-such-author', missing: 'GitHub has no such account' }]);
  github.accounts.add('No-Such-Author');
  const theirs = github.pull({ author: 'no-such-author' });
  github.note({ on: theirs, text: '@clanker there by then' });
  github.now += 60;
  expect(texts(await read())).toEqual(['@clanker a question']);
  github.now += 60;
  github.note({ on: theirs, text: '@clanker left after' });
  expect(texts(await read())).toEqual(['@clanker a question', '@clanker left after']);
});

// ------------------------------------------------------------------------------------------------------------ 👀

test.each([
  { name: 'a line comment', kind: 'line' as const },
  { name: 'a comment in the conversation', kind: 'conversation' as const },
  { name: 'a review', kind: 'review' as const },
])('👀 goes on as it is found, once, and comes off once a reply to it is recorded: $name', async ({ kind }) => {
  const { github, pull, read, source, names } = await setUp();
  const o = github.note({ on: pull, text: '@clanker why?', kind });
  const answered = new Set<string>();
  let key = '';
  const find = async () => { github.asked.length = 0; for (const { event } of (await read()).events) key = event.key; await show(source, answered); return names().filter((n) => n.endsWith('Eyes')); };
  expect(await find()).toEqual(['AddEyes']);
  expect(github.eyes(o)).toBe(1);
  expect(await find()).toEqual([]);
  answered.add(key);
  expect(await find()).toEqual(['RemoveEyes']);
  expect(github.eyes(o)).toBe(0);
  expect(await find()).toEqual([]);
  // A restart knows no more than GitHub shows, and what the store keeps.
  const again = pullsPlaceOn(github);
  await list(again, Option.some((await list(source, Option.none())).cursor));
  await show(again, answered);
  expect(github.eyes(o)).toBe(0);
});

test('a reply recorded for a later comment in a thread takes no 👀 off an earlier one', async () => {
  const { github, pull, read, source } = await setUp();
  const first = github.note({ on: pull, text: '@clanker why?', kind: 'line' });
  const later = github.note({ on: pull, text: '@clanker and this?', kind: 'line', thread: first.id });
  const { events } = await read();
  await show(source);
  github.now += 60;
  github.note({ on: pull, text: '🤖: - Both tests passed.', kind: 'line', thread: first.id });
  await read();
  await show(source, new Set([Option.getOrThrow(EffectArray.findFirst(events, (e) => e.event.text === '@clanker and this?')).event.key]));
  expect([github.eyes(first), github.eyes(later)]).toEqual([1, 0]);
});

test.each([
  { name: 'a later reply of theirs', text: 'Never mind', by: ACCOUNT, thread: true },
  { name: "someone else's 🤖: reply", text: '🤖: - The test passed.', by: 'a-reader', thread: true },
  { name: 'an agent reply in another thread', text: '🤖: - That passed too.', by: ACCOUNT, thread: false },
  { name: 'an acknowledgement', text: `🤖: Done in abc.\n\n${acknowledgementLine('x')}`, by: ACCOUNT, thread: true },
  { name: 'an agent reply in its own thread, with no reply recorded for it', text: '🤖: - The test passed.', by: ACCOUNT, thread: true },
])('$name answers nothing: 👀 stays', async ({ text, by, thread }) => {
  const { github, pull, read, source } = await setUp();
  const o = github.note({ on: pull, text: '@clanker why?', kind: 'line' });
  await read();
  await show(source);
  github.now += 60;
  github.note({ on: pull, text, kind: 'line', by, ...(thread ? { thread: o.id } : {}) });
  await read();
  await show(source);
  expect(github.eyes(o)).toBe(1);
});

test('👀 already there after a restart is not put there again, and a verdict gets none', async () => {
  const { github, pull, read, source } = await setUp();
  const o = github.note({ on: pull, text: '@clanker why?' });
  const plan = github.note({ on: pull, text: PLAN });
  const { cursor } = await read();
  await show(source);
  github.react(plan, 'THUMBS_UP');
  github.asked.length = 0;
  const again = pullsPlaceOn(github);
  await list(again, Option.some(cursor));
  await show(again);
  expect([github.asked.filter((a) => a.name.endsWith('Eyes')), github.eyes(o), github.eyes(plan)]).toEqual([[], 1, 0]);
});

test('a 👀 that fails is tried again after the next read, and stops no other', async () => {
  const { github, pull, read, source } = await setUp();
  const a = github.note({ on: pull, text: '@clanker one' });
  const b = github.note({ on: pull, text: '@clanker two' });
  // Nothing of it changes any more, so only what is remembered of the failure can have it tried again.
  github.now += 60;
  await read();
  github.faults.push({ on: async (r) => (await r.text()).includes(github.nodeId(a)), does: 'unreachable' });
  const shown = await show(source);
  expect([shown.changed, shown.failed.length, github.eyes(a), github.eyes(b)]).toEqual([1, 1, 0, 1]);
  await read();
  expect(await show(source)).toEqual({ changed: 1, failed: [] });
  expect(github.eyes(a)).toBe(1);
  github.asked.length = 0;
  await read();
  expect(await show(source)).toEqual({ changed: 0, failed: [] });
  expect(github.asked.map((x) => x.name)).toEqual(['Poll']);
});

test('👀 goes on no comment that is not queued', async () => {
  const { github, pull, read, source } = await setUp();
  const o = github.note({ on: pull, text: '@clanker one of ours, its 🤖: edited away' });
  await read();
  expect(await Effect.runPromise(Effect.gen(() => source.showReceived({ *desired() { return 'ignore'; }, requested: () => { throw new Error('unexpected add'); } })))).toEqual({ changed: 0, failed: [] });
  expect(github.eyes(o)).toBe(0);
});

// ---------------------------------------------------------------------------------------------------- failed reads

test.each([
  { name: 'a limit reached, answered with 200 and an error', answer: () => Response.json({ data: NULL, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }), tag: 'ServiceUnavailable' },
  { name: 'a limit reached, by its header', answer: () => Response.json({ errors: [{ message: 'no' }] }, { headers: { 'x-ratelimit-remaining': '0' } }), tag: 'ServiceUnavailable' },
  { name: 'an error naming no part', answer: () => Response.json({ data: { rateLimit: { cost: 1, remaining: 1 }, viewer: { login: ACCOUNT }, plans: [], r0: NULL, u0: NULL, s0: NULL }, errors: [{ message: 'Something went wrong' }] }, { headers: { date: 'Mon, 05 Jan 2026 09:00:00 GMT' } }), tag: 'ServiceUnavailable' },
  { name: 'no data', answer: () => Response.json({}), tag: 'ServiceUnavailable' },
  { name: 'an expired sign-in', answer: () => Response.json({ message: 'Bad credentials' }, { status: 401 }), tag: 'SignInExpired' },
])('$name fails the listing, rather than reading as nothing there', async ({ answer, tag }) => {
  const { github, source } = pullsPlace();
  for (let i = 0; i < 2; i++) github.faults.push({ on: () => true, does: { answer } });
  const got = await Effect.runPromise(Effect.result(Effect.gen(() => source().newSince(Option.none(), NO_NEW_SINCE_OPTIONS))));
  expect(Result.isFailure(got) && got.failure._tag).toBe(tag as never);
});

test.each([
  { name: 'by its error', answer: () => Response.json({ data: NULL, errors: [{ type: 'RATE_LIMITED', message: 'no' }] }) },
  { name: 'by its words', answer: () => Response.json({ data: NULL, errors: [{ message: 'API rate limit already exceeded' }] }) },
  { name: 'by its header', answer: () => Response.json({ errors: [{ message: 'no' }] }, { headers: { 'x-ratelimit-remaining': '0' } }) },
])('a limit reached is said to be one: $name', async ({ answer }) => {
  const { github, source } = pullsPlace();
  github.faults.push({ on: () => true, does: { answer } });
  const got = await Effect.runPromise(Effect.result(Effect.gen(() => source().newSince(Option.none(), NO_NEW_SINCE_OPTIONS))));
  expect(Result.isFailure(got) && 'plain' in got.failure && got.failure.plain).toBe("GitHub's limit on requests is reached");
});

test("GitHub's clock decides what was before: an answer without it fails the listing", async () => {
  const { github, source } = pullsPlace();
  const s = source();
  github.faults.push({ on: () => true, does: { answer: () => Response.json({ data: { rateLimit: { cost: 1, remaining: 1 }, viewer: { login: ACCOUNT }, plans: [] } }) } });
  const got = await Effect.runPromise(Effect.result(Effect.gen(() => s.newSince(Option.none(), NO_NEW_SINCE_OPTIONS))));
  expect(Result.isFailure(got) && got.failure._tag).toBe('ServiceUnavailable');
});

test.each([
  { name: 'a next page', link: '<https://api.github.com/repositories/1/issues?page=2>; rel="next", <https://api.github.com/x?page=9>; rel="last"', next: Option.some('https://api.github.com/repositories/1/issues?page=2') },
  { name: 'the next page named last', link: '<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=3>; rel="next"', next: Option.some('https://api.github.com/x?page=3') },
  { name: 'the last page', link: '<https://api.github.com/x?page=1>; rel="prev"', next: Option.none<string>() },
  { name: 'no pages', link: UNDEFINED, next: Option.none<string>() },
])('$name', ({ link, next }) => {
  expect(Option.fromNullOr(nextPage(link))).toEqual(next);
});

test('a reply in a line thread goes to its first comment, and in the conversation to the pull request', async () => {
  const { github, pull, read, source } = await setUp();
  const top = github.note({ on: pull, text: 'a line', kind: 'line' });
  github.note({ on: pull, text: '@clanker in its thread', kind: 'line', thread: top.id });
  github.note({ on: pull, text: '@clanker in the conversation' });
  const { events } = await read();
  for (const { event } of events) await Effect.runPromise(Effect.gen(() => source.reply(event, `🤖: - I answered the ${event.kind}.`, [])));
  expect(github.notes.filter((n) => n.body.startsWith('🤖: - I answered')).map((n) => ({ body: n.body, thread: n.thread })).sort((a, b) => a.body.localeCompare(b.body))).toEqual([{ body: '🤖: - I answered the comment.', thread: UNDEFINED }, { body: '🤖: - I answered the line comment.', thread: top.id }]);
  for (const { event } of events) expect((await Effect.runPromise(Effect.gen(() => source.thread(event)))).some((p) => p.text === `🤖: - I answered the ${event.kind}.` && p.mine)).toBe(true);
});

const settle = (source: ICommentSource, signal: Listing['settles'][number]) => Effect.runPromise(Effect.gen(() => source.settle(signal)));
const DONE = '- Done in https://github.com/o/r/commit/0123. I renamed it.';

test("each discussion is given whole: a review thread is open until it is resolved, which every poll sees, and the pull request's own conversation is closed", async () => {
  const { github, pull, read } = await setUp();
  const top = github.note({ on: pull, text: '@clanker rename this', kind: 'line', by: 'a-reader' });
  const plan = github.note({ on: pull, text: PLAN, kind: 'line', thread: top.id });
  const approved = github.note({ on: pull, text: 'clanker APPROVED', kind: 'line', thread: top.id });
  const asked = github.note({ on: pull, text: '@clanker and the title?' });
  const { events, threads } = await read();
  const inReview = `${REPO}#${pull}/${top.id}`;
  const thread = Option.getOrThrow(EffectArray.findFirst(threads, (t) => t.discussion === inReview));
  expect(thread).toMatchObject({ conversation: inReview, closed: false });
  expect(thread.posts.map(({ post, mine, text, approvalKey }) => ({ post, mine, text, approvalKey }))).toEqual([
    { post: `line:${top.id}`, mine: false, text: '@clanker rename this', approvalKey: Option.none() },
    { post: `line:${plan.id}`, mine: true, text: PLAN, approvalKey: Option.some(Option.getOrThrow(EffectArray.findFirst(events, (e) => e.event.kind === 'plan approved')).event.key) },
    { post: `line:${approved.id}`, mine: true, text: 'clanker APPROVED', approvalKey: Option.none() },
  ]);
  const own = threads.filter((t) => t.conversation === `${REPO}#${pull}`);
  expect(own.map(({ discussion, closed, posts }) => ({ discussion, closed, posts: posts.map((p) => p.post) }))).toEqual([
    { discussion: `${REPO}#${pull}/${github.nodeId(asked)}`, closed: true, posts: [`conversation:${asked.id}`] },
  ]);
  // Resolving a thread changes no pull request's `updatedAt`, so the pull request isn't read in full for it.
  const closed = async () => {
    github.now += 60;
    github.asked.length = 0;
    const listing = await read();
    return { asked: github.asked.map((a) => a.name), closed: listing.threads.filter((t) => t.discussion === inReview).map((t) => t.closed) };
  };
  await closed();
  expect(await closed()).toEqual({ asked: ['Poll'], closed: [false] });
  github.resolved.add(top.id);
  expect(await closed()).toEqual({ asked: ['Poll'], closed: [true] });
  github.resolved.clear();
  expect(await closed()).toEqual({ asked: ['Poll'], closed: [false] });
});

test.each(['🎉 on the first post', '🎉 on the Done'] as const)("in a review thread, anyone's %s resolves the thread once, whenever it was given, and the pull request stays open", async (given) => {
  const { github, pull, read, source } = await setUp();
  const top = github.note({ on: pull, text: '@clanker rename this', kind: 'line' });
  // A 🎉 on the first comment counts however early it was given: before the watch read the thread, and with no Done.
  if (given === '🎉 on the first post') github.react(top, 'HOORAY', 'a-reader');
  github.now += 10;
  if (given === '🎉 on the Done') {
    const done = github.note({ on: pull, text: `🤖: ${DONE}`, kind: 'line', thread: top.id });
    github.now += 10;
    expect((await read()).settles).toEqual([]);
    github.react(done, 'HOORAY', 'a-reader');
  }
  const { settles } = await read();
  expect(settles.map(({ said, discussion, conversation }) => ({ said, discussion, conversation }))).toEqual([
    { said: given, discussion: `${REPO}#${pull}/${top.id}`, conversation: `${REPO}#${pull}/${top.id}` },
  ]);
  expect((await read()).settles.map((signal) => signal.key)).toEqual(settles.map((signal) => signal.key));
  const firstSettle = Option.getOrThrow(EffectArray.head(settles));
  expect(await settle(source, firstSettle)).toEqual({ settled: 'resolved the review thread' });
  expect([...github.resolved]).toEqual([top.id]);
  expect(await settle(source, firstSettle)).toEqual({ settled: 'the review thread was resolved already' });
  expect(github.asked.filter((a) => a.name === 'ResolveThread')).toHaveLength(1);
  expect(Option.getOrThrow(EffectArray.findFirst(github.pulls, (p) => p.number === pull)).open).toBe(true);
});

test('a COMPLETE resolves a review thread with an unanswered question in it, whoever gives it', async () => {
  const { github, pull, read, source } = await setUp();
  const top = github.note({ on: pull, text: '@clanker rename this', kind: 'line' });
  github.note({ on: pull, text: `🤖: ${DONE}`, kind: 'line', thread: top.id });
  github.note({ on: pull, text: '@clanker and the other file?', kind: 'line', thread: top.id, by: 'a-reader' });
  github.note({ on: pull, text: 'CLANKER COMPLETE', kind: 'line', thread: top.id, by: 'a-reader' });
  const { settles } = await read();
  expect(settles.map((signal) => signal.said)).toEqual(['clanker COMPLETE']);
  expect(await settle(source, Option.getOrThrow(EffectArray.head(settles)))).toEqual({ settled: 'resolved the review thread' });
  expect([...github.resolved]).toEqual([top.id]);
});

test('a review thread this account may not resolve stays open, naming the role it needs', async () => {
  const { github, pull, read, source } = await setUp();
  const top = github.note({ on: pull, text: '@clanker rename this', kind: 'line' });
  github.note({ on: pull, text: 'clanker COMPLETE', kind: 'line', thread: top.id, by: 'a-reader' });
  const signal = Option.getOrThrow(EffectArray.head((await read()).settles));
  const place = () => Effect.runPromise(Effect.gen(() => source.noticePlace(signal)));
  expect(await place()).toEqual(Option.some({ ref: signal.ref, opening: Option.none() }));
  github.faults.push({ on: async (r) => (await r.text()).includes('resolveReviewThread'), does: { answer: () => Response.json({
    data: { resolveReviewThread: NULL }, errors: [{ type: 'FORBIDDEN', path: ['resolveReviewThread'], message: 'Resource not accessible by personal access token' }],
  }) } });
  expect(await settle(source, signal)).toEqual({ missing: {
    permission: `the Write role in ${REPO} for the account posting this`,
    grant: `have an admin of the repository open https://github.com/${REPO}/settings/access and give that account the Write role`,
  } });
  expect([...github.resolved]).toEqual([]);
  expect(await settle(source, signal)).toEqual({ settled: 'resolved the review thread' });
  // Resolved, it takes no notice.
  expect(await place()).toEqual(Option.none());
});

test("in a pull request's own conversation, a COMPLETE marks the comment the Done answers settled, and GitHub is left as it is", async () => {
  const { github, pull, read, source } = await setUp();
  const asked = github.note({ on: pull, text: '@clanker rename this' });
  github.note({ on: pull, text: `🤖: ${github.url(asked)} **Plan**\n- I will rename it.` });
  const approved = github.note({ on: pull, text: 'clanker APPROVED' });
  github.now += 10;
  github.note({ on: pull, text: `🤖: ${github.url(approved)} ${DONE}` });
  github.now += 10;
  github.note({ on: pull, by: 'a-reader', text: 'Clanker COMPLETE' });
  const listing = await read();
  expect(kinds(listing)).toEqual(['comment', 'plan approved']);
  expect(listing.settles.map(({ said, discussion, conversation }) => ({ said, discussion, conversation }))).toEqual([
    { said: 'clanker COMPLETE', discussion: `${REPO}#${pull}/${github.nodeId(asked)}`, conversation: `${REPO}#${pull}` },
  ]);
  const asking = github.asked.length;
  const firstSettle = Option.getOrThrow(EffectArray.head(listing.settles));
  expect(await settle(source, firstSettle)).toEqual({ settled: KEPT_OPEN });
  expect(github.asked.length).toBe(asking);
  // One conversation holds every discussion, so a notice there links the one it is about.
  expect(await Effect.runPromise(Effect.gen(() => source.noticePlace(firstSettle)))).toEqual(Option.some({ ref: firstSettle.ref, opening: Option.some(firstSettle.url) }));
});

test('a comment opening with the tag in any case and FEEDBACK: gives explicit feedback, and one under a plan nothing decided names that plan', async () => {
  const { github, pull, read } = await setUp();
  github.note({ on: pull, text: PLAN });
  github.note({ on: pull, text: '@Clanker FEEDBACK: link the failing run' });
  github.note({ on: pull, text: '@clanker use the other name' });
  github.note({ on: pull, text: '@clanker feedback: lower case is a plain comment' });
  const events = (await read()).events.map((e) => e.event);
  expect(events.map((e) => ({ text: e.text, explicitFeedback: e.explicitFeedback, pendingPlan: e.pendingPlan }))).toEqual([
    { text: '@Clanker FEEDBACK: link the failing run', explicitFeedback: 'link the failing run', pendingPlan: PLAN },
    { text: '@clanker use the other name', explicitFeedback: UNDEFINED, pendingPlan: PLAN },
    { text: '@clanker feedback: lower case is a plain comment', explicitFeedback: UNDEFINED, pendingPlan: PLAN },
  ]);
});
