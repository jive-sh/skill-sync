import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { FakeService, FakeSignIn, noSkillSyncService } from '../../fakes/fake-fetch.test';
import { requestReopensDiscussion } from '../../fakes/reopened-discussion.test';
import { keyOf } from '../../key';
import { afterRead } from '../../watching';
import { watchedPlace, watchingLines } from '../../watched';
import { sourcesOf } from '../sources';
import { NO_NEW_SINCE_OPTIONS, type ThreadSnapshot } from '../interface';
import { KEPT_OPEN } from '../kept-open';
import type { TicketSettings } from '../ticket-watch';
import { gitHubProjectLink } from './settings';

const NULL = Option.getOrNull(Option.none());
const date = (offset: number) => new Date(Date.now() + offset * 1000).toISOString();
const user = { node_id: 'visitor', login: 'anyone', type: 'User' };
const viewer = { login: 'agent', id: 'me' };
const note = (id: number, body: string) => ({ node_id: 'node-' + id, id, user, body, html_url: 'https://github.com/o/r/issues/1#' + id, created_at: date(5) });

export class FakeProject {
  active = true;
  changed = date(-100);
  error = false;
  nextRepository = '41881900';
  resolved = false;
  threadGone = false;
  mayResolve = true;
  ticketReads = 0;
  readonly resolves: string[] = [];
  readonly hoorays: { readonly on: string; readonly createdAt: string }[] = [];
  readonly comments = [note(1, 'ordinary context'), note(2, '@clanker answer this')];
  readonly written: string[] = [];
  readonly replies: ReturnType<typeof note>[] = [];
  readonly service = new FakeService('https://api.github.com', async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/graphql') {
      const { variables, query } = await request.json() as { variables: { after: unknown; ids?: string[]; id?: string }; query: string };
      const rateLimit = { cost: 1, remaining: 4999 };
      const thread = { id: 'thread', isResolved: this.resolved };
      if (query.includes('reviewThreads(')) return Response.json({ data: { rateLimit, found: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: NULL }, nodes: this.threadGone ? [] : [{ ...thread, comments: { nodes: [{ fullDatabaseId: '5' }] } }],
      } } } } });
      if (query.startsWith('query States')) return Response.json({ data: { rateLimit, states: Option.getOrThrow(Option.fromUndefinedOr(variables.ids)).map((id) => id === 'thread'
        ? this.threadGone ? NULL : thread
        : { id, reactions: { nodes: this.hoorays.filter(({ on }) => on === id).map(({ createdAt }) => ({ id: 'reaction', createdAt, user: { login: 'Anyone' } })) } }) } });
      if (query.startsWith('mutation ResolveThread')) {
        if (!this.mayResolve) return Response.json({ data: { resolveReviewThread: NULL }, errors: [{ message: 'no', type: 'FORBIDDEN', path: ['resolveReviewThread'] }] });
        this.resolves.push(Option.getOrThrow(Option.fromUndefinedOr(variables.id)));
        this.resolved = true;
        return Response.json({ data: { resolveReviewThread: { thread: { ...thread, isResolved: true } } } });
      }
      expect(query).toContain('projectV2');
      const item = { id: 'item', createdAt: date(-100), isArchived: false,
        content: { __typename: this.pull ? 'PullRequest' : 'Issue', id: 'issue', number: 1,
          repository: { id: 'repo', fullDatabaseId: '41881900', nameWithOwner: 'o/r', visibility: 'PRIVATE' }, createdAt: date(-200), updatedAt: this.changed } };
      const items = Option.isNone(Option.fromNullishOr(variables.after))
        ? { nodes: [{ ...item, content: NULL }, { ...item, content: { __typename: 'DraftIssue' } }], pageInfo: { hasNextPage: true, endCursor: 'next' } }
        : { nodes: this.active ? [item] : [], pageInfo: { hasNextPage: false, endCursor: NULL } };
      return Response.json({ data: { viewer, owner: { projectV2: { id: 'project', title: 'Roadmap', items } } },
        ...(this.error ? { errors: [{ message: 'partial result' }] } : {}) });
    }
    if (request.method === 'POST') {
      const { body } = await request.json() as { body: string };
      this.written.push(url.pathname);
      const made = { ...note(100 + this.replies.length, body), user: { ...user, node_id: viewer.id, login: viewer.login },
        created_at: date(10), ...(url.pathname.endsWith('/replies') ? { in_reply_to_id: 5 } : {}) };
      this.replies.push(made);
      return Response.json(made);
    }
    if (url.pathname === '/repos/o/r/issues/1') {
      this.ticketReads += 1;
      return Response.json({ node_id: 'issue', title: 'A ticket', body: 'ticket context' });
    }
    if (url.pathname === '/repos/o/r/issues/1/comments' || url.pathname === '/repositories/41881900/issues/1/comments') {
      if (!url.searchParams.has('page')) return Response.json(this.comments.slice(0, 1),
        { headers: { link: `<https://api.github.com/repositories/${this.nextRepository}/issues/1/comments?per_page=100&page=2>; rel="next"` } });
      return Response.json([...this.comments.slice(1), ...this.replies]);
    }
    if (url.pathname.endsWith('/reviews')) return Response.json([{ ...this.review, submitted_at: this.review.created_at }]);
    if (url.pathname.endsWith('/pulls/1/comments')) return Response.json([...this.lines.map((p) => ({ ...p, pull_request_review_id: 3 })),
      { ...note(7, '@clanker pending'), pull_request_review_id: 999 }]);
    throw new Error('unexpected request');
  });
  readonly review = note(3, '@Clanker review');
  readonly lines = [note(5, 'line context'), { ...note(6, 'reply @clanker'), in_reply_to_id: 5, path: 'file.ts', line: 8 }];
  constructor(private readonly pull = false) {}

  source(number = 1, generation = 'first') {
    const settings: TicketSettings = { kind: 'github-projects', link: `https://github.com/orgs/org/projects/${number}`, watchId: 'watch', generation };
    return Option.getOrThrow(EffectArray.head(sourcesOf({ settings: { tag: 'clanker', sources: [settings] }, client: this.service.client(), home: '/unused', signIn: () => new FakeSignIn(), skillSync: noSkillSyncService })));
  }
}

test('GitHub maps issue, review and inline IDs to the existing PR keys and replies to the root', async () => {
  const fixture = new FakeProject(true);
  const source = fixture.source();
  await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none(), NO_NEW_SINCE_OPTIONS);
    expect(first.events).toEqual([]);
    const place = watchedPlace(afterRead({ kept: NULL, read: Option.getOrThrow(EffectArray.head(first.watched)), at: 100 }));
    expect(watchingLines({ state: 'watching', places: [place] }, () => 'now')).toEqual([
      'Roadmap  read now  https://github.com/orgs/org/projects/1',
    ]);
    fixture.changed = date(10);
    const next = yield* source.newSince(Option.some(first.cursor), NO_NEW_SINCE_OPTIONS);
    expect(next.events.map((e) => e.event.key)).toEqual([2, 3, 6].map((id) => keyOf({ of: 'github', id: 'node-' + id })));
    const line = Option.getOrThrow(EffectArray.get(next.events, 2)).event;
    expect(line.target).toMatchObject({ kind: 'project' });
    expect(Option.map(Option.fromNullOr(line.conversation), (c) => c.map((p) => p.text))).toEqual(Option.some(['o/r#1 A ticket\nticket context', 'line context', 'reply @clanker']));
    expect(line.where).toBe('file.ts line 8');
    yield* source.reply(line, '🤖: answer', []);
    expect(fixture.written).toEqual(['/repos/o/r/pulls/1/comments/5/replies']);
    fixture.error = true;
    expect((yield* Effect.result(Effect.gen(() => source.reply(line, 'no', []))))._tag).toBe('Failure');
    fixture.error = false;
    fixture.active = false;
    expect((yield* source.newSince(Option.some(next.cursor), NO_NEW_SINCE_OPTIONS)).events).toEqual([]);
    expect((yield* Effect.result(Effect.gen(() => source.reply(line, 'no', []))))._tag).toBe('Failure');
    expect(fixture.written).toHaveLength(1);
  }));
});

test('GitHub refuses a next page belonging to another repository before requesting it', async () => {
  const fixture = new FakeProject();
  const source = fixture.source();
  await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none(), NO_NEW_SINCE_OPTIONS);
    fixture.changed = date(10);
    fixture.nextRepository = '41881901';
    const result = yield* Effect.result(Effect.gen(() => source.newSince(Option.some(first.cursor), NO_NEW_SINCE_OPTIONS)));
    expect(result._tag).toBe('Failure');
    expect(fixture.service.requests.some((request) => request.url.includes('41881901'))).toBe(false);
  }));
});

const polled = function* (fixture: FakeProject) {
  const source = fixture.source();
  const baseline = yield* source.newSince(Option.none(), NO_NEW_SINCE_OPTIONS);
  fixture.changed = date(-10);
  return { source, listing: yield* source.newSince(Option.some(baseline.cursor), NO_NEW_SINCE_OPTIONS) };
};
const shown = (threads: ReadonlyArray<ThreadSnapshot>) => threads.map(({ posts, closed }) => ({ posts: posts.map(({ text }) => text), closed }));

test("an issue's comments are one thread, closed from the start, which 🎉 on its first comment or `clanker COMPLETE` settles and leaves open", async () => {
  const fixture = new FakeProject();
  fixture.comments.push(note(8, 'clanker COMPLETE'));
  fixture.hoorays.push({ on: 'node-1', createdAt: date(5) });
  await Effect.runPromise(Effect.gen(function* () {
    const { source, listing: { threads, settles } } = yield* polled(fixture);
    expect(shown(threads)).toEqual([{ posts: ['ordinary context', '@clanker answer this', 'clanker COMPLETE'], closed: true }]);
    const firstThread = Option.getOrThrow(EffectArray.head(threads));
    expect(settles.map(({ said, discussion }) => ({ said, discussion }))).toEqual(['🎉 on the first post', 'clanker COMPLETE'].map((said) => ({ said, discussion: firstThread.discussion })));
    const signal = Option.getOrThrow(EffectArray.head(settles));
    expect(yield* source.settle(signal)).toEqual({ settled: KEPT_OPEN });
    expect(yield* source.noticePlace(signal)).toEqual(Option.some({ ref: signal.ref, opening: Option.some(signal.url) }));
    expect({ written: fixture.written, resolves: fixture.resolves }).toEqual({ written: [], resolves: [] });
  }));
});

test("a request opens a pull request's own conversation again where it was written after the 🎉, and never a review thread", async () => {
  const fixture = new FakeProject(true);
  fixture.comments.push({ ...note(8, '@clanker after'), created_at: date(30) });
  fixture.hoorays.push({ on: 'node-1', createdAt: date(20) }, { on: 'node-5', createdAt: date(2) });
  await Effect.runPromise(Effect.gen(function* () {
    const { source, listing } = yield* polled(fixture);
    expect(listing.events.map(({ event, reopens }) => ({ text: event.text, reopens }))).toEqual([
      { text: '@clanker answer this', reopens: false }, { text: '@Clanker review', reopens: false }, { text: '@clanker after', reopens: true },
      { text: 'reply @clanker', reopens: false },
    ]);
    // A 🎉 taken back and given again settles the conversation anew. A review thread is settled for good.
    fixture.hoorays.splice(0, 2, { on: 'node-1', createdAt: date(40) }, { on: 'node-5', createdAt: date(40) });
    const later = yield* source.newSince(Option.some(listing.cursor), NO_NEW_SINCE_OPTIONS);
    expect(later.settles.map(({ key }, i) => key === Option.getOrThrow(EffectArray.get(listing.settles, i)).key)).toEqual([false, true]);
  }));
});

test('a new request on a settled GitHub issue opens it again and is answered, and a 🎉 given again settles it again', async () => {
  const fixture = new FakeProject();
  Option.getOrThrow(EffectArray.get(fixture.comments, 1)).body = 'for people';
  let id = 20;
  await requestReopensDiscussion({
    source: () => fixture.source(),
    ask: ({ text, at }) => {
      id += 1;
      fixture.comments.push({ ...note(id, `@clanker ${text}`), created_at: date(at) });
      fixture.changed = date(at + id);
    },
    settle: (at) => { fixture.hoorays.splice(0, 1, { on: 'node-1', createdAt: date(at) }); },
    holding: (text) => fixture.replies.map(({ body }) => body).filter((body) => body.includes(text)),
  });
}, 60_000);

test("a pull request's line comments are a thread to each reply chain, and a poll shows a person's resolving one though the ticket did not change", async () => {
  const fixture = new FakeProject(true);
  await Effect.runPromise(Effect.gen(function* () {
    const { source, listing } = yield* polled(fixture);
    const conversation = { posts: ['ordinary context', '@clanker answer this', '@Clanker review'], closed: true };
    const line = { posts: ['line context', 'reply @clanker'], closed: false };
    expect(shown(listing.threads)).toEqual([conversation, line]);
    expect(new Set(listing.events.map((e) => e.conversation))).toEqual(new Set(listing.threads.map((t) => t.conversation)));
    const { ticketReads } = fixture;
    fixture.resolved = true;
    const later = yield* source.newSince(Option.some(listing.cursor), NO_NEW_SINCE_OPTIONS);
    expect(shown(later.threads)).toEqual([conversation, { ...line, closed: true }]);
    expect(fixture.ticketReads).toBe(ticketReads);
    const restarted = yield* fixture.source().newSince(Option.some(later.cursor), NO_NEW_SINCE_OPTIONS);
    expect(shown(restarted.threads)).toEqual([conversation, { ...line, closed: true }]);
    expect(fixture.ticketReads).toBe(ticketReads + 1);
  }));
});

test("settling a pull request's line comments resolves that review thread, once, and writes nothing where it is resolved or gone", async () => {
  const fixture = new FakeProject(true);
  fixture.hoorays.push({ on: 'node-5', createdAt: date(5) }, { on: 'node-1', createdAt: date(-50) });
  await Effect.runPromise(Effect.gen(function* () {
    const { source, listing } = yield* polled(fixture);
    // A 🎉 from before the ticket was watched settles nothing.
    expect(listing.settles.map(({ discussion }) => discussion)).toEqual([Option.getOrThrow(EffectArray.get(listing.threads, 1)).discussion]);
    const signal = Option.getOrThrow(EffectArray.head(listing.settles));
    expect(yield* source.noticePlace(signal)).toEqual(Option.some({ ref: signal.ref, opening: Option.none() }));
    fixture.mayResolve = false;
    const refused = yield* source.settle(signal);
    expect('missing' in refused && refused.missing.permission).toContain('the Write role in o/r');
    fixture.mayResolve = true;
    expect(yield* source.settle(signal)).toEqual({ settled: 'resolved the review thread' });
    expect(yield* source.settle(signal)).toEqual({ settled: 'the review thread was resolved already' });
    expect(yield* source.noticePlace(signal)).toEqual(Option.none());
    fixture.threadGone = true;
    expect((yield* source.newSince(Option.some(listing.cursor), NO_NEW_SINCE_OPTIONS)).threads.map(({ closed }) => closed)).toEqual([true, true]);
    expect(yield* source.settle(signal)).toEqual({ settled: 'the review thread is gone already' });
    expect(fixture.resolves).toEqual(['thread']);
  }));
});

test('gitHubProjectLink normalizes org/user links and rejects out-of-range numbers, userinfo, or wrong origins', () => {
  expect(gitHubProjectLink('https://github.com/orgs/Acme/projects/2147483647/views/3')).toEqual(Option.some('https://github.com/orgs/acme/projects/2147483647'));
  expect(gitHubProjectLink('https://github.com/users/Alex/projects/4/')).toEqual(Option.some('https://github.com/users/alex/projects/4'));
  expect(gitHubProjectLink('https://github.com/orgs/Acme/projects/2147483648')).toEqual(Option.none());
  expect(gitHubProjectLink('https://user:pass@github.com/orgs/Acme/projects/1')).toEqual(Option.none());
  expect(gitHubProjectLink('https://example.com/orgs/Acme/projects/1')).toEqual(Option.none());
  expect(gitHubProjectLink('not a url')).toEqual(Option.none());
});

test('deleted GitHub users and null comment bodies render safely as deleted user and empty text', async () => {
  const fixture = new FakeProject();
  fixture.comments.push({ ...note(9, '@clanker from ghost'), created_at: date(6), user: NULL as never, body: NULL as never });
  fixture.comments.push({ ...note(10, '@clanker deleted author'), created_at: date(7), user: NULL as never });
  await Effect.runPromise(Effect.gen(function* () {
    const { listing } = yield* polled(fixture);
    const deleted = Option.getOrThrow(EffectArray.findFirst(listing.events, (e) => e.event.text === '@clanker deleted author'));
    const conversation = Option.getOrThrow(Option.fromNullOr(deleted.event.conversation)).map((p) => [p.author, p.text]);
    expect(conversation).toContainEqual(['deleted user', '']);
    expect(conversation).toContainEqual(['deleted user', '@clanker deleted author']);
  }));
});
