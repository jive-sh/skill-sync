import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { answersThroughSlackHarness } from '../../fakes/slack-harness-watch.test';
import { FakeService, FakeSignIn } from '../../fakes/fake-fetch.test';
import { HttpApi } from '../http-api';
import { LinearSource } from './impl';

const NULL = Option.getOrNull(Option.none());
type NullValue = typeof NULL;
const date = (offset: number) => new Date(Date.now() + offset * 1000).toISOString();
const link = 'https://linear.app/workspace/project/abcdef123456';
const settings = { kind: 'linear', link, watchId: 'watch', generation: 'first' } as const;
const end = { hasNextPage: false, endCursor: NULL };
const identity = { viewer: { id: 'agent' }, organization: { id: 'org', urlKey: 'workspace' } };
const user = { id: 'visitor', displayName: 'Someone' };
interface Note {
  readonly id: string; body: string; readonly user: typeof user; readonly url: string; createdAt: string; readonly issueId: string; readonly documentContentId: NullValue;
  readonly parent: { readonly id: string } | NullValue; readonly externalThread: { readonly isConnected: boolean } | NullValue; readonly syncedWith: NullValue; readonly botActor: NullValue; resolvedAt: string | NullValue;
}
const note = (id: string, body: string, parent: Option.Option<string>, when: number): Note => ({
  id, body, user, url: link + '#' + id, createdAt: date(when), issueId: 'issue', documentContentId: NULL,
  parent: Option.getOrNull(Option.map(parent, (parentId) => ({ id: parentId }))), externalThread: NULL, syncedWith: NULL, botActor: NULL, resolvedAt: NULL,
});

/** One issue of a project on Linear: its comments, newest first and three to the first page, and the reactions on them. */
class LinearIssue {
  readonly issue = { id: 'issue', title: 'A bug', identifier: 'OPS-3', description: 'Read this', project: { id: 'project' },
    team: { id: 'team', visibility: 'private' }, sharedAccess: { isShared: false, sharedWithCount: 0, viewerHasOnlySharedAccess: false }, createdAt: date(-100) };
  changed = date(-50);
  included = true;
  mayWrite = true;
  issueReads = 0;
  readonly moves: { createdAt: string; toProjectId: string }[] = [];
  readonly writes: unknown[] = [];
  readonly resolves: string[] = [];
  readonly reactions: { readonly on: string; readonly emoji: string; readonly createdAt: string }[] = [];
  readonly service = new FakeService('https://api.linear.app', async (request) => {
    const { query, variables } = await request.json() as { query: string; variables: { after?: string; input?: unknown; ids?: string[]; id?: string } };
    if (query.includes('query WatchProject')) return Response.json({ data: { ...identity, project: {
      id: 'project', name: 'Bugs', slugId: 'abcdef123456', issues: { pageInfo: end, nodes: this.included ? [{ ...this.issue, comments: { nodes: [{ createdAt: this.changed }] } }] : [] },
    } } });
    if (query.includes('query ProjectMoves')) return Response.json({ data: { issue: { history: { nodes: this.moves, pageInfo: end } } } });
    if (query.includes('query WatchIssue')) {
      if (!variables.after) this.issueReads += 1;
      return Response.json({ data: { ...identity, issue: { ...this.issue, comments: variables.after
        ? { nodes: this.notes.slice(3), pageInfo: end } : { nodes: this.notes.slice(0, 3), pageInfo: { hasNextPage: true, endCursor: 'more' } } } } });
    }
    if (query.includes('query WatchThreads')) return Response.json({ data: { comments: { nodes: this.notes.filter(({ id }) => Option.getOrThrow(Option.fromUndefinedOr(variables.ids)).includes(id)).map(({ id, resolvedAt }) => ({
      id, resolvedAt, reactions: this.reactions.filter(({ on }) => on === id).map(({ emoji, createdAt }) => ({ id: 'reaction', emoji, createdAt, user: { id: user.id } })),
    })) } } });
    if (query.includes('mutation ResolveThread')) {
      if (!this.mayWrite) return Response.json({ errors: [{ message: 'no scope', extensions: { type: 'forbidden' } }], data: NULL });
      const targetId = Option.getOrThrow(Option.fromUndefinedOr(variables.id));
      this.resolves.push(targetId);
      Option.getOrThrow(EffectArray.findFirst(this.notes, ({ id }) => id === targetId)).resolvedAt = date(0);
      return Response.json({ data: { commentResolve: { success: true } } });
    }
    this.writes.push(variables.input);
    return Response.json({ data: { commentCreate: { success: true, comment: {
      ...note('made-' + this.writes.length, '🤖: reply', Option.some('root'), 40), user: { id: 'agent', displayName: 'Agent' },
    } } } });
  });
  constructor(readonly notes: Note[]) {}

  source(generation: string = settings.generation) {
    return new LinearSource({ watch: { ...settings, generation }, tag: 'clanker', api: new HttpApi({ client: this.service.client(), origin: 'https://api.linear.app',
      scheme: 'Bearer', headers: {}, signIn: new FakeSignIn(), service: 'Linear' }) });
  }
}

test('Linear sends only tagged requests to the watch and replies under the original root', async () => {
  const tagged = note('request', '@CLANKER please', Option.some('root'), 10);
  const shared = { ...note('external', '@clanker private', Option.none(), 30), externalThread: { isConnected: true } };
  const linear = new LinearIssue([shared, note('external-reply', '@clanker second', Option.some('external'), 29), note('plain', 'no request', Option.some('root'), 20),
    tagged, note('quoted', '> @clanker', Option.some('root'), 5), note('root', 'context', Option.none(), -60)]);
  const { issue, notes, writes } = linear;
  const source = linear.source();
  await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none());
    linear.changed = date(30);
    const next = yield* source.newSince(Option.some(first.cursor));
    expect(next.events).toHaveLength(1);
    const event = Option.getOrThrow(EffectArray.head(next.events)).event;
    expect(event.target).toMatchObject({ kind: 'project' });
    expect(Option.map(Option.fromNullOr(event.conversation), (c) => c.map((item) => item.text))).toEqual(Option.some(['OPS-3 A bug\nRead this', 'context', '> @clanker', '@CLANKER please']));
    yield* source.reply(event, '🤖: reply');
    expect(writes).toEqual([{ issueId: 'issue', parentId: 'root', body: '🤖: reply' }]);
    const changedRoute = linear.source('new');
    expect((yield* Effect.result(Effect.gen(() => changedRoute.reply(event, 'no'))))._tag).toBe('Failure');
    issue.team.visibility = 'public';
    expect((yield* Effect.result(Effect.gen(() => source.reply(event, 'no'))))._tag).toBe('Failure');
    issue.team.visibility = 'private';
    issue.project.id = 'elsewhere';
    expect((yield* Effect.result(Effect.gen(() => Option.getOrThrow(source.authorize)(event))))._tag).toBe('Failure');
    linear.included = false;
    const left = yield* source.newSince(Option.some(next.cursor));
    expect(left.events).toHaveLength(0);
    linear.included = true;
    issue.project.id = 'project';
    tagged.createdAt = date(-10);
    expect((yield* source.newSince(Option.some(left.cursor))).events).toHaveLength(0);
    linear.moves.push({ createdAt: date(5), toProjectId: 'project' });
    notes.unshift(note('arrival', '@clanker after move', Option.some('root'), 35));
    expect((yield* source.newSince(Option.some(left.cursor))).events.map((e) => e.event.post)).toEqual(['arrival']);
    expect(writes).toHaveLength(1);
  }));
});

/** Two comment threads: the first asks the agent for something, and so does the second. */
const twoThreads = () => new LinearIssue([
  note('second-request', '@clanker the other one', Option.some('second'), 12), note('second', 'another subject', Option.none(), 11),
  note('request', '@clanker please', Option.some('root'), 10), note('root', 'context', Option.none(), 5),
]);
const polled = function* (linear: LinearIssue) {
  const source = linear.source();
  const baseline = yield* source.newSince(Option.none());
  linear.changed = date(-10);
  return { source, listing: yield* source.newSince(Option.some(baseline.cursor)) };
};

test("each top-level comment and its replies is one thread, and a poll shows a person's resolving it though the issue did not change", async () => {
  const linear = twoThreads();
  await Effect.runPromise(Effect.gen(function* () {
    const { source, listing } = yield* polled(linear);
    const { threads, events, settles } = listing;
    expect(threads.map(({ posts, closed }) => ({ posts: posts.map(({ text }) => text), closed }))).toEqual([
      { posts: ['another subject', '@clanker the other one'], closed: false }, { posts: ['context', '@clanker please'], closed: false },
    ]);
    expect(new Set(events.map(({ conversation }) => conversation))).toEqual(new Set(threads.map(({ conversation }) => conversation)));
    expect(settles).toEqual([]);
    // Anything new has a new thread to start, so no request opens a settled one again.
    expect(events.map(({ reopens }) => reopens)).toEqual([false, false]);
    const { issueReads } = linear;
    Option.getOrThrow(EffectArray.findFirst(linear.notes, ({ id }) => id === 'root')).resolvedAt = date(0);
    const later = yield* source.newSince(Option.some(listing.cursor));
    expect(later.threads.map(({ closed }) => closed)).toEqual([false, true]);
    expect(linear.issueReads).toBe(issueReads);
    const restarted = yield* linear.source().newSince(Option.some(later.cursor));
    expect(restarted.threads.map(({ closed }) => closed)).toEqual([false, true]);
    // A resolved thread takes no requests.
    expect(restarted.events.map(({ event }) => event.post)).toEqual(['second-request']);
    expect((yield* Effect.result(Effect.gen(() => Option.getOrThrow(source.authorize)(Option.getOrThrow(EffectArray.findFirst(events, ({ event }) => event.post === 'request')).event))))._tag).toBe('Failure');
  }));
});

interface SettleCase { readonly name: string; readonly give: (linear: LinearIssue) => void; readonly said: string[] }
test.each<SettleCase>([
  { name: '`clanker COMPLETE`', give: (linear: LinearIssue) => { linear.notes.unshift(note('complete', 'clanker COMPLETE', Option.some('root'), 20)); }, said: ['clanker COMPLETE'] },
  { name: 'a ✅ on the first comment', give: (linear: LinearIssue) => { linear.reactions.push({ on: 'root', emoji: 'white_check_mark', createdAt: date(20) }); }, said: ['✅ on the first post'] },
  { name: "a ✅ on the agent's Done", give: (linear: LinearIssue) => {
    linear.notes.unshift({ ...note('done', '🤖: - Done in one commit', Option.some('root'), 15), user: { id: 'agent', displayName: 'Agent' } });
    linear.reactions.push({ on: 'done', emoji: 'white_check_mark', createdAt: date(20) });
  }, said: ['✅ on the Done'] },
  { name: 'nothing: another reaction, and a ✅ from before the project was watched', give: (linear: LinearIssue) => {
    linear.reactions.push({ on: 'root', emoji: 'heart', createdAt: date(20) }, { on: 'root', emoji: 'white_check_mark', createdAt: date(-20) });
  }, said: [] },
])('$name settles a Linear thread', async ({ give, said }) => {
  const linear = twoThreads();
  give(linear);
  await Effect.runPromise(Effect.gen(function* () {
    const { listing: { settles, threads } } = yield* polled(linear);
    expect(settles.map((signal) => signal.said)).toEqual(said);
    const root = Option.getOrThrow(EffectArray.findFirst(threads, ({ posts }) => Option.exists(EffectArray.head(posts), (p) => p.text === 'context')));
    for (const { discussion } of settles) expect(discussion).toBe(root.discussion);
  }));
});

test('settling resolves that comment thread alone, once, and writes nothing where it is resolved or gone', async () => {
  const linear = twoThreads();
  linear.reactions.push({ on: 'root', emoji: 'white_check_mark', createdAt: date(20) });
  await Effect.runPromise(Effect.gen(function* () {
    const { source, listing } = yield* polled(linear);
    const signal = Option.getOrThrow(EffectArray.head(listing.settles));
    expect(yield* source.noticePlace(signal)).toEqual(Option.some({ ref: signal.ref, opening: Option.none() }));
    expect(yield* source.settle(signal)).toEqual({ settled: 'resolved the comment thread' });
    expect(linear.resolves).toEqual(['root']);
    const settled = yield* source.newSince(Option.some(listing.cursor));
    expect(settled.threads.map(({ closed }) => closed)).toEqual([false, true]);
    expect(yield* source.settle(signal)).toEqual({ settled: 'the comment thread was resolved already' });
    expect(yield* source.noticePlace(signal)).toEqual(Option.none());
    linear.notes.splice(linear.notes.findIndex(({ id }) => id === 'root'), 1);
    expect((yield* source.newSince(Option.some(listing.cursor))).threads.map(({ closed }) => closed)).toEqual([false, true]);
    expect(yield* source.settle(signal)).toEqual({ settled: 'the comment thread is gone already' });
    expect(yield* source.noticePlace(signal)).toEqual(Option.none());
    expect(linear.resolves).toEqual(['root']);
  }));
});

test('a token Linear forbids to resolve names the scope it needs, and the thread stays open', async () => {
  const linear = twoThreads();
  linear.reactions.push({ on: 'root', emoji: 'white_check_mark', createdAt: date(20) });
  linear.mayWrite = false;
  await Effect.runPromise(Effect.gen(function* () {
    const { source, listing } = yield* polled(linear);
    const settled = yield* source.settle(Option.getOrThrow(EffectArray.head(listing.settles)));
    expect('missing' in settled && settled.missing.permission).toContain('write scope');
    expect((yield* source.newSince(Option.some(listing.cursor))).threads.map(({ closed }) => closed)).toEqual([false, false]);
  }));
});

test('a request on a Linear issue is answered through a Slack harness, and so is the approval of its plan', async () => {
  const linear = new LinearIssue([note('root', 'context', Option.none(), -60)]);
  await answersThroughSlackHarness({
    source: () => linear.source(),
    comment: (text) => { linear.notes.unshift(note('request', `@clanker ${text}`, Option.some('root'), 10)); linear.changed = date(10); },
    approve: (plan) => {
      linear.notes.unshift(note('approval', 'clanker APPROVED', Option.some('root'), 50),
        { ...note('made-1', `🤖: **Plan**\n- ${plan}`, Option.some('root'), 40), user: { id: 'agent', displayName: 'Agent' } });
      linear.changed = date(50);
    },
    holding: (text) => linear.writes.map((write) => JSON.stringify(write)).filter((write) => write.includes(text)),
    later: () => {},
  });
}, 60_000);
