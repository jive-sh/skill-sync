import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyDatabase, openStore } from '../fakes/opened-store.test';
import { heldIn } from '../held';
import { keyOf } from '../key';
import type { Pickup } from '../notice';
import type { Listing, SourceEvent } from '../source/interface';
import { CHANNEL, FakeSlack, MENTION } from '../source/slack-channel/fake-slack.test';

const NULL = Option.getOrNull(Option.none());
const run = <A, E>(effect: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(effect));
const plan = '🤖: **Plan**\n- I will rename the tab.';

test.each([
  { first: 'plan rejected', via: 'reaction' },
  { first: 'plan approved', via: 'reaction' },
  { first: 'plan rejected', via: 'reply' },
  { first: 'plan approved', via: 'reply' },
])('Slack keeps $first by $via across a second push, restart and poll', async ({ first, via }) => {
  const home = mkdtempSync(join(tmpdir(), 'slack-decisions-'));
  const slack = new FakeSlack();
  const open = () => new Database(join(home, 'comments.db'));
  let db = open();
  const start = () => ({
    store: openStore(db, heldIn(join(home, 'held'))),
    source: slack.source(join(home, 'tokens')),
  });
  try {
    let { store, source } = start();
    const cursor = () => run(() => store.cursorOf(source.id));
    const read = async (pickup?: Pickup) => {
      const from = await cursor();
      const history = { now: 1, since: 0, dueBefore: 0, known: (key: string) => store.isQueued(key) };
      return run(() => source.newSince(from, {
        unanswered: Option.some(() => store.unansweredComments(source.id)),
        history: pickup ? Option.none() : Option.some(history),
        pickup: Option.fromUndefinedOr(pickup),
      }));
    };
    const take = (listing: Listing, pickup?: Pickup) => run(() => store.take({
      source: source.id, at: 1, listing, *classify() { return 'queued'; }, tag: Option.none(),
      pickup: pickup ? Option.some({ platform: pickup.notice.platform, fallback: pickup.notice.fallback, id: Option.some(pickup.notice.id), key: Option.none() }) : Option.none(),
    }));
    await take(await read());
    const root = slack.say({ text: MENTION + ' rename the tab' });
    const requests = await read();
    await take(requests);
    const request = Option.getOrThrow(EffectArray.head(requests.events)).event;
    const before = await cursor();
    await run(() => source.reply(request, plan));
    const ts = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
    const vote = ({ reaction, approve }: { reaction: boolean; approve: boolean }): Pickup => {
      if (reaction) slack.reactors({ ts, name: approve ? '+1' : '-1' }).add('UPERSON');
      const post = reaction ? ts : slack.say({ thread_ts: root, text: approve ? 'clanker APPROVED' : MENTION + ' 👎' });
      return {
        notice: { type: 'commentEvent', id: (reaction ? 'a' : 'b').repeat(64), platform: 'slack', tenant: 'TONE',
          resource: CHANNEL, conversation: root, post, kind: reaction ? 'reaction' : 'comment', fallback: false },
        *eligible() { return false; }, requested: () => function* () {},
      };
    };
    const approved = first === 'plan approved';
    const initial = vote({ reaction: via === 'reaction', approve: approved });
    const listing = await read(initial);
    expect(listing.events).toMatchObject([{ event: { kind: first } }]);
    const winner = Option.getOrThrow(EffectArray.head(listing.events)).event;
    if (via === 'reply' && !approved) {
      const post = 'TONE/' + CHANNEL + '/' + initial.notice.post;
      expect(winner).toMatchObject({ post, key: keyOf({ of: 'slack', id: post }) });
      expect(winner.url).toEndWith('/p' + initial.notice.post.replace('.', ''));
      expect(Option.map(EffectArray.head(await run(() => source.thread(winner))), (item) => item.post)).toEqual(Option.some(post));
    }
    expect(await take(listing, initial)).toEqual([winner.key]);
    expect(await take(listing, initial)).toEqual([]);
    expect(await cursor()).toEqual(before);
    db.close();
    db = open();
    ({ store, source } = start());

    // Deleting the typed reply lets the next read see a reaction. A typed reply wins
    // within a single read even when the earlier reaction is still visible.
    if (via === 'reply') slack.messages.pop();
    const opposite = vote({ reaction: via === 'reply', approve: !approved });
    const later = await read(opposite);
    expect(later.events).toMatchObject([{ event: { kind: approved ? 'plan rejected' : 'plan approved' } }]);
    expect(await take(later, opposite)).toEqual([]);
    expect(await run(() => store.processed(opposite.notice.id))).toBe(true);
    expect(await cursor()).toEqual(before);
    const poll = await read();
    const laterKey = Option.getOrThrow(EffectArray.head(later.events)).event.key;
    expect(poll.events.map(item => item.event.key)).toEqual([laterKey]);
    expect(await take(poll)).toEqual([]);
    expect(await cursor()).toEqual(Option.some(poll.cursor));
    expect(await run(() => store.known(laterKey))).toBe(false);

    await run(() => source.reply(request, plan));
    slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
    const next = await read();
    expect(next.events).toMatchObject([{ event: { kind: 'plan approved' } }]);
    expect(await take(next)).toEqual([Option.getOrThrow(EffectArray.head(next.events)).event.key]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Slack decisions are scoped to the watch and committed with the notice', async () => {
  const db = emptyDatabase();
  const home = mkdtempSync(join(tmpdir(), 'slack-decisions-'));
  try {
    const store = openStore(db, heldIn(home));
    const verdict = (key: string, kind: SourceEvent['kind'], watch: Record<string, string> = {}): SourceEvent => ({
      key, kind, post: key, target: { kind: 'project' },
      ref: JSON.stringify({ team: 'TONE', bot: 'UAGENT', channel: CHANNEL, root: '1', message: '2', ...watch }),
      url: 'https://example.invalid', title: '', text: plan, where: NULL, conversation: NULL, opening: NULL, acknowledgementLine: NULL,
    });
    const listing = (events: SourceEvent[]): Listing => ({
      cursor: '1', notes: [], watched: [], settles: [], threads: [], events: events.map(event => ({ event, before: false, reopens: false, conversation: 'thread' })),
    });
    const polled = verdict('polled', 'plan approved', { message: '3' });
    await run(() => store.take({ source: 'slack', at: 1, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(), listing: listing([polled]) }));
    const pushed = listing([
      verdict('late veto', 'plan rejected', { message: '3' }),
      verdict('veto', 'plan rejected'), verdict('late', 'plan approved'),
      verdict('another veto', 'plan rejected', { plan: '2', message: '4' }),
      verdict('watch', 'plan approved', { watchId: 'new' }), verdict('generation', 'plan approved', { generation: 'new' }),
      verdict('team', 'plan approved', { team: 'TTWO' }), verdict('channel', 'plan approved', { channel: 'COTHER' }),
      verdict('bot', 'plan approved', { bot: 'UBOT' }),
    ]);
    const take = () => run(() => store.take({
      source: 'slack', at: 1, pickup: Option.some({ platform: 'slack', id: Option.some('notice'), key: Option.none(), fallback: false }), *classify() { return 'queued'; }, tag: Option.none(),
      listing: pushed,
    }));
    db.run("CREATE TRIGGER interrupt BEFORE INSERT ON comment_notices BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    await expect(take()).rejects.toThrow();
    expect(await run(() => store.known('veto'))).toBe(false);
    expect(await run(() => store.processed('notice'))).toBe(false);
    db.run('DROP TRIGGER interrupt');
    expect(await take()).toEqual(['veto', 'watch', 'generation', 'team', 'channel', 'bot']);
    expect(await run(() => store.processed('notice'))).toBe(true);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
