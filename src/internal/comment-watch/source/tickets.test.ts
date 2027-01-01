import { expect, test } from 'bun:test';
import { Effect, Option, Result } from 'effect';
import { TicketComments, type Comment, type DiscussionState, type Ticket } from './tickets';

const context: Comment = {
  id: 'root', post: 'root', author: 'Owner', mine: true, text: 'For the team', created: new Date(1000).toISOString(),
  kind: 'comment', thread: 'root', audience: 'team', url: 'https://example.invalid/root',
};
const request: Comment = {
  ...context, id: 'reply', post: 'reply', text: '@clanker check this', created: new Date(2000).toISOString(),
};

const comments = (tag: string) => new TicketComments<Ticket>({
  watch: { kind: 'linear', link: 'https://linear.app/team/project/abcdef123456', generation: 'first', watchId: 'watch' },
  tag,
  platform: {
    namespace: 'tickets', service: 'Tickets',
    *members() {
      return { project: 'project', viewer: 'viewer', name: 'Team', members: [
        { id: 'ticket', item: 'item', scope: 'team', created: new Date(0).toISOString(), changed: request.created },
      ] };
    },
    *ticket() { return { title: 'Build', description: 'Check CI', comments: [context, request] }; },
    *states(discussions) {
      const states = new Map<string, DiscussionState>();
      for (const { id } of discussions) states.set(id, { closed: false, resolved: false, checks: Option.none() });
      return states;
    },
  },
});

const read = Effect.fn(function* () {
  const source = comments('clanker');
  const history = { now: 0, since: 0, dueBefore: 0, *known() { return false; } };
  const first = yield* source.listing(Option.none(), history);
  return yield* source.listing(Option.some(first.cursor), { ...history, now: 3 });
});

test('untagged ticket comments stay in the conversation without becoming requests', async () => {
  const { events } = await Effect.runPromise(read());
  expect(events.map(({ event }) => event.post)).toEqual([request.post]);
  expect(events[0]?.event.conversation?.map(post => post.text)).toEqual(['Build\nCheck CI', context.text, request.text]);
});

test('a ticket request must still address the configured tag at delivery', async () => {
  const result = await Effect.runPromise(Effect.gen(function* () {
    const { events } = yield* read();
    const entry = events.find(item => item.event.post === request.post);
    if (entry === undefined) return yield* Effect.fail('Missing tagged ticket request');
    yield* comments('clanker').authorize(entry.event);
    return yield* Effect.result(Effect.gen(() => comments('robin').authorize(entry.event)));
  }));
  expect(Result.isFailure(result) && result.failure._tag).toBe('Refused');
});
