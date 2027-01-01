import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { PLACES, pullsPlace } from '../fakes/places.test';

for (const { name, make } of PLACES) {
  test(`only explicitly tagged comments and replies reach the agent on ${name}`, async () => {
    const place = make();
    const source = place.source();
    const listing = await Effect.runPromise(Effect.gen(function* () {
      const first = yield* source.newSince(Option.none());
      place.later();
      place.commentUntagged('A note for the team');
      place.comment('check the build');
      place.later();
      place.post('check the build', 'yes');
      place.post('check the build', '> @clanker quoted');
      place.reply('check the build', 'check the tests too');
      return yield* source.newSince(Option.some(first.cursor));
    }));
    expect(listing.events.map(({ event }) => event.text)).toEqual(['@clanker check the build', '@clanker check the tests too']);
  });
}

test('a GitHub notification adds a receipt only to a tagged request', async () => {
  const { github, pull, source: make, later } = pullsPlace();
  const source = make();
  const receipts = await Effect.runPromise(Effect.gen(function* () {
    const first = yield* source.newSince(Option.none());
    later();
    const plain = github.note({ on: pull, text: 'Can you check this?' });
    const tagged = github.note({ on: pull, text: '@clanker can you check this?' });
    for (const note of [plain, tagged]) {
      yield* source.newSince(Option.some(first.cursor), undefined, undefined, {
        notice: { type: 'commentEvent', id: '1'.repeat(64), platform: 'github', tenant: '42', resource: github.repository,
          conversation: String(pull), post: github.nodeId(note), kind: 'comment', fallback: false },
        *eligible() { return true; },
        requested: () => function* () {},
      });
    }
    return { plain: github.eyes(plain), tagged: github.eyes(tagged) };
  }));
  expect(receipts).toEqual({ plain: 0, tagged: 1 });
});
