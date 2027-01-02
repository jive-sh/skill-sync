import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { THREAD_POST_DEFAULTS } from './interface';
import { TicketComments, type Comment, type Discussion, type DiscussionState, type ITicketPlatform, type Member, type Membership, type Ticket } from './tickets';
import type { TicketSettings } from './ticket-watch';

const watch: TicketSettings = {
  kind: 'jira',
  link: 'https://company.atlassian.net/projects/PRJ',
  watchId: 'watch-1',
  generation: 'gen-1',
};

const iso = (ms: number) => new Date(ms).toISOString();

class FakeTicketPlatform implements ITicketPlatform<Ticket> {
  readonly namespace = 'fake';
  readonly service = 'Fake';
  project = 'proj-1';
  viewer = 'viewer-1';
  membersList: Member[] = [];
  tickets = new Map<string, Ticket>();
  omitStates = false;

  *members(): Effect.fn.Return<Membership, never> {
    return { project: this.project, viewer: this.viewer, name: 'Board', members: this.membersList };
  }

  *ticket(member: Member): Effect.fn.Return<Ticket, never> {
    const found = this.tickets.get(member.id);
    if (!found) return { title: 'Empty', description: '', comments: [] };
    return found;
  }

  *states(discussions: ReadonlyArray<Discussion<Ticket>>): Effect.fn.Return<ReadonlyMap<string, DiscussionState>, never> {
    if (this.omitStates) return new Map();
    return new Map(discussions.map(({ id }) => [id, { closed: true, resolved: false, checks: Option.none() }]));
  }
}

const makeComment = (overrides: Partial<Comment> & Pick<Comment, 'id' | 'created' | 'text'>): Comment => ({
  ...THREAD_POST_DEFAULTS,
  post: overrides.id,
  url: `https://example.test/c/${overrides.id}`,
  author: 'Visitor',
  mine: false,
  kind: 'comment',
  thread: '',
  audience: 'public',
  ...overrides,
});

test('TicketComments rejects malformed cursor, project mismatch, and missing discussion states', async () => {
  const platform = new FakeTicketPlatform();
  const comments = new TicketComments({ watch, tag: 'clanker', platform });
  await Effect.runPromise(Effect.gen(function* () {
    const badCursor = yield* Effect.result(Effect.gen(() => comments.listing(Option.some('not-json'))));
    expect(badCursor._tag === 'Failure' && badCursor.failure._tag).toBe('ServiceUnavailable');

    const baseline = yield* comments.listing(Option.none(), Option.some({ now: 1_700_000_000, since: 1_700_000_000, dueBefore: 1_700_000_000, known: function* () { return false; } }));
    platform.project = 'proj-2';
    const switched = yield* Effect.result(Effect.gen(() => comments.listing(Option.some(baseline.cursor))));
    expect(switched._tag === 'Failure' && switched.failure._tag).toBe('Refused');

    platform.project = 'proj-1';
    platform.membersList = [{ id: 't1', item: 't1', scope: 's', created: iso(1_699_990_000_000), changed: iso(1_700_000_010_000) }];
    platform.tickets.set('t1', {
      title: 'T-1',
      description: 'desc',
      joinedAt: 1_700_000_005_000,
      comments: [makeComment({ id: 'c1', created: iso(1_700_000_010_000), text: '@clanker ping' })],
    });
    platform.omitStates = true;
    const missingState = yield* Effect.result(Effect.gen(() => comments.listing(Option.some(baseline.cursor), Option.some({ now: 1_700_000_020, since: 1_700_000_000, dueBefore: 1_700_000_020, known: function* () { return false; } }))));
    expect(missingState._tag === 'Failure' && missingState.failure._tag).toBe('ServiceUnavailable');
  }));
});

test('TicketComments enforces joined timestamps, takesRequests, and reminder generation checks', async () => {
  const platform = new FakeTicketPlatform();
  const comments = new TicketComments({ watch, tag: 'clanker', platform });
  const windowAt = (now: number) => Option.some({ now, since: 1_700_000_000, dueBefore: now, known: function* () { return false; } });
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* comments.listing(Option.none(), windowAt(1_700_000_000));
    platform.membersList = [{
      id: 't1',
      item: 't1',
      scope: 's',
      created: iso(1_699_990_000_000),
      changed: iso(1_700_000_010_000),
      joined: iso(1_700_000_005_000),
    }];
    let allowRequests = true;
    platform.tickets.set('t1', {
      title: 'T-1',
      description: 'desc',
      comments: [
        makeComment({ id: 'old', created: iso(1_700_000_001_000), text: '@clanker before join' }),
        makeComment({ id: 'fresh', created: iso(1_700_000_010_000), text: '@clanker after join', location: 'line 4' }),
      ],
      takesRequests: () => allowRequests,
    });
    const listed = yield* comments.listing(Option.some(baseline.cursor), windowAt(1_700_000_020));
    expect(listed.events.map((e) => ({ post: e.event.post, where: e.event.where }))).toEqual([{ post: 'fresh', where: 'line 4' }]);
    const event = Option.getOrThrow(EffectArray.head(listed.events)).event;
    expect(comments.acceptsReminder({ ref: event.ref, target: event.target })).toBe(true);
    expect(comments.acceptsReminder({ ref: event.ref, target: { kind: 'pull request', url: 'https://github.com/a/b/pull/1' } })).toBe(false);

    allowRequests = false;
    const deniedAuth = yield* Effect.result(Effect.gen(() => comments.authorize(event)));
    expect(deniedAuth._tag === 'Failure' && deniedAuth.failure._tag).toBe('Refused');
  }));
});
