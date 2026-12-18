import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { FakeService, FakeSignIn } from '../../fakes/fake-fetch.test';
import { HttpApi } from '../http-api';
import { ProjectSource } from './impl';
import { LinearProject } from './linear';

const date = (offset: number) => new Date(Date.now() + offset * 1000).toISOString();
const link = 'https://linear.app/workspace/project/abcdef123456';
const settings = { kind: 'project', link, project: 'routing', watchId: 'watch', generation: 'first' } as const;
const end = { hasNextPage: false, endCursor: null };
const identity = { viewer: { id: 'agent' }, organization: { id: 'org', urlKey: 'workspace' } };
const user = { id: 'visitor', displayName: 'Someone' };
const note = (id: string, body: string, parent: string | null, when: number) => ({
  id, body, user, url: link + '#' + id, createdAt: date(when), issueId: 'issue', documentContentId: null,
  parent: parent ? { id: parent } : null, externalThread: null, syncedWith: null, botActor: null, resolvedAt: null,
});

test('Linear sends only tagged requests to the chosen T3 project and replies under the original root', async () => {
  const issue = { id: 'issue', title: 'A bug', identifier: 'OPS-3', description: 'Read this', project: { id: 'project' },
    team: { id: 'team', visibility: 'private' }, sharedAccess: { isShared: false, sharedWithCount: 0, viewerHasOnlySharedAccess: false }, createdAt: date(-100) };
  const root = note('root', 'context', null, -60);
  const tagged = note('request', '@CLANKER please', 'root', 10);
  const shared = { ...note('external', '@clanker private', null, 30), externalThread: { isConnected: true } };
  const notes = [shared, note('external-reply', '@clanker second', 'external', 29), note('plain', 'no request', 'root', 20),
    tagged, note('quoted', '> @clanker', 'root', 5), root];
  let changed = date(-50);
  let included = true;
  const moves: { createdAt: string; toProjectId: string }[] = [];
  const writes: unknown[] = [];
  const service = new FakeService('https://api.linear.app', async (request) => {
    const { query, variables } = await request.json() as { query: string; variables: { after?: string; input?: unknown } };
    if (query.includes('query WatchProject')) return Response.json({ data: { ...identity, project: {
      id: 'project', name: 'Bugs', slugId: 'abcdef123456', issues: { pageInfo: end, nodes: included ? [{ ...issue, comments: { nodes: [{ createdAt: changed }] } }] : [] },
    } } });
    if (query.includes('query ProjectMoves')) return Response.json({ data: { issue: { history: { nodes: moves, pageInfo: end } } } });
    if (query.includes('query WatchIssue')) return Response.json({ data: { ...identity, issue: { ...issue, comments: variables.after
      ? { nodes: notes.slice(3), pageInfo: end } : { nodes: notes.slice(0, 3), pageInfo: { hasNextPage: true, endCursor: 'more' } } } } });
    writes.push(variables.input);
    return Response.json({ data: { commentCreate: { success: true, comment: {
      ...note('made', '🤖: reply', 'root', 40), user: { id: 'agent', displayName: 'Agent' },
    } } } });
  });
  const provider = new LinearProject(new URL(link), new HttpApi({ client: service.client(), origin: 'https://api.linear.app',
    scheme: 'Bearer', headers: {}, signIn: new FakeSignIn(), service: 'Linear' }));
  const source = new ProjectSource(settings, 'clanker', provider);
  await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none());
    changed = date(30);
    const next = yield* source.newSince(Option.some(first.cursor));
    expect(next.events).toHaveLength(1);
    const event = next.events[0]!.event;
    expect(event.target).toMatchObject({ kind: 'project', id: 'routing' });
    expect(event.conversation?.map((c) => c.text)).toEqual(['OPS-3 A bug\nRead this', 'context', '> @clanker', '@CLANKER please']);
    yield* source.reply(event, '🤖: reply');
    expect(writes).toEqual([{ issueId: 'issue', parentId: 'root', body: '🤖: reply' }]);
    const changedRoute = new ProjectSource({ ...settings, generation: 'new' }, 'clanker', provider);
    expect((yield* Effect.result(Effect.gen(() => changedRoute.reply(event, 'no'))))._tag).toBe('Failure');
    issue.team.visibility = 'public';
    expect((yield* Effect.result(Effect.gen(() => source.reply(event, 'no'))))._tag).toBe('Failure');
    issue.team.visibility = 'private';
    issue.project.id = 'elsewhere';
    expect((yield* Effect.result(Effect.gen(() => source.authorize(event))))._tag).toBe('Failure');
    included = false;
    const left = yield* source.newSince(Option.some(next.cursor));
    expect(left.events).toHaveLength(0);
    included = true;
    issue.project.id = 'project';
    tagged.createdAt = date(-10);
    expect((yield* source.newSince(Option.some(left.cursor))).events).toHaveLength(0);
    moves.push({ createdAt: date(5), toProjectId: 'project' });
    notes.unshift(note('arrival', '@clanker after move', 'root', 35));
    expect((yield* source.newSince(Option.some(left.cursor))).events.map((e) => e.event.post)).toEqual(['arrival']);
    expect(writes).toHaveLength(1);
  }));
});
