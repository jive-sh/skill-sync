import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { FakeService, FakeSignIn } from '../../fakes/fake-fetch.test';
import { keyOf } from '../../key';
import { afterRead } from '../../watching';
import { watchedPlace, watchingLines } from '../../watched';
import { sourcesOf } from '../sources';
import type { ProjectSettings } from './settings';

const date = (offset: number) => new Date(Date.now() + offset * 1000).toISOString();
const user = { node_id: 'visitor', login: 'anyone', type: 'User' };
const viewer = { login: 'agent', id: 'me' };
const note = (id: number, body: string) => ({ node_id: 'node-' + id, id, user, body, html_url: 'https://github.com/o/r/issues/1#' + id, created_at: date(5) });

export class FakeProject {
  active = true;
  changed = date(-100);
  error = false;
  nextRepository = '41881900';
  private readonly comments = [note(1, 'ordinary context'), note(2, '@clanker answer this')];
  readonly written: string[] = [];
  readonly replies: ReturnType<typeof note>[] = [];
  readonly service = new FakeService('https://api.github.com', async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/graphql') {
      const { variables, query } = await request.json() as { variables: { after: string | null }; query: string };
      expect(query).toContain('projectV2');
      const item = { id: 'item', createdAt: date(-100), isArchived: false,
        content: { __typename: this.pull ? 'PullRequest' : 'Issue', id: 'issue', number: 1,
          repository: { id: 'repo', fullDatabaseId: '41881900', nameWithOwner: 'o/r', visibility: 'PRIVATE' }, createdAt: date(-200), updatedAt: this.changed } };
      const items = variables.after === null
        ? { nodes: [{ ...item, content: null }, { ...item, content: { __typename: 'DraftIssue' } }], pageInfo: { hasNextPage: true, endCursor: 'next' } }
        : { nodes: this.active ? [item] : [], pageInfo: { hasNextPage: false, endCursor: null } };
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
    if (url.pathname === '/repos/o/r/issues/1') return Response.json({ node_id: 'issue', title: 'A ticket', body: 'ticket context' });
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
    const settings: ProjectSettings = { kind: 'project', link: `https://github.com/orgs/org/projects/${number}`, project: 'selected', watchId: 'watch', generation };
    return sourcesOf({ settings: { tag: 'clanker', sources: [settings] }, client: this.service.client(), home: '/unused', signIn: () => new FakeSignIn() })[0]!;
  }
}

test('GitHub maps issue, review and inline IDs to the existing PR keys and replies to the root', async () => {
  const fixture = new FakeProject(true);
  const source = fixture.source();
  await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none());
    expect(first.events).toEqual([]);
    const place = watchedPlace(afterRead({ kept: null, read: first.watched[0]!, at: 100 }));
    expect(watchingLines({ state: 'watching', places: [place] }, () => 'now')).toEqual([
      'Roadmap → T3 selected  read now  https://github.com/orgs/org/projects/1',
    ]);
    fixture.changed = date(10);
    const next = yield* source.newSince(Option.some(first.cursor));
    expect(next.events.map((e) => e.event.key)).toEqual([2, 3, 6].map((id) => keyOf({ of: 'github', id: 'node-' + id })));
    const line = next.events[2]!.event;
    expect(line.target).toMatchObject({ kind: 'project', id: 'selected' });
    expect(line.conversation?.map((p) => p.text)).toEqual(['o/r#1 A ticket\nticket context', 'line context', 'reply @clanker']);
    expect(line.where).toBe('file.ts line 8');
    yield* source.reply(line, '🤖: answer');
    expect(fixture.written).toEqual(['/repos/o/r/pulls/1/comments/5/replies']);
    fixture.error = true;
    expect((yield* Effect.result(Effect.gen(() => source.reply(line, 'no'))))._tag).toBe('Failure');
    fixture.error = false;
    fixture.active = false;
    expect((yield* source.newSince(Option.some(next.cursor))).events).toEqual([]);
    expect((yield* Effect.result(Effect.gen(() => source.reply(line, 'no'))))._tag).toBe('Failure');
    expect(fixture.written).toHaveLength(1);
  }));
});

test('GitHub refuses a next page belonging to another repository before requesting it', async () => {
  const fixture = new FakeProject();
  const source = fixture.source();
  await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none());
    fixture.changed = date(10);
    fixture.nextRepository = '41881901';
    const result = yield* Effect.result(Effect.gen(() => source.newSince(Option.some(first.cursor))));
    expect(result._tag).toBe('Failure');
    expect(fixture.service.requests.some((request) => request.url.includes('41881901'))).toBe(false);
  }));
});
