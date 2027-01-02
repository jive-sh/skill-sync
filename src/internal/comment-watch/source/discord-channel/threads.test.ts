/**
 * Discord conversations in threads: the source over the fake Discord, and Post reply's notice removal and Find's 👀 on the real
 * engine and platform storage in a scratch folder.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { discordInviteLink } from '../../../wire';
import { DraftingDispatcher, type IDraftingSession } from '../../dispatch/drafting';
import type { IFeatureFlags } from '../../flags/interface';
import { beforeMigrations } from '../../fakes/opened-store.test';
import { FakeJev } from '../../fakes/fake-jev.test';
import { FakeT3 } from '../../fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from '../../fakes/fake-writer.test';
import { withModel } from '../../fakes/model-line.test';
import { keyOf } from '../../key';
import { deliveryMessage } from '../../message';
import { watchDatabase } from '../../paths';
import { handOver } from '../../replies';
import { makeCommentWatch, type ExperimentVariant } from '../../service';
import { watchedPlace } from '../../watched';
import { afterRead, type WatchedDiscordChannel } from '../../watching';
import { NO_NEW_SINCE_OPTIONS, type ICommentSource, type Listing } from '../interface';
import { DiscordApi } from '../../../discord/api';
import { ALEX, BOT, CHANNEL, FakeDiscord, GUILD, OTHER_BOT, SAM } from '../../../discord/fake-discord.test';
import { DiscordChannelSource } from './impl';
import { THREAD_CREATED } from './messages';
import { DISCORD_PERMISSION } from '../../../discord/permissions';
import { titleSuggestion } from '../../title';
import { TITLE_WORKFLOW } from '../../workflow/thread-title';

const PROJECT = 'a-project';
const TAG = 'clanker';
const NONE = Option.getOrNull(Option.none());
type Nullable<A> = A | typeof NONE;
const head = <A>(items: ReadonlyArray<A>): A => Option.getOrThrow(EffectArray.head(items));
const lastOf = <A>(items: ReadonlyArray<A>): A => Option.getOrThrow(EffectArray.last(items));
const itemAt = <A>(items: ReadonlyArray<A>, index: number): A =>
  Option.getOrThrow(EffectArray.get(items, index < 0 ? items.length + index : index));
const findFirst = <A>(items: ReadonlyArray<A>, predicate: (item: A) => boolean): A =>
  Option.getOrThrow(EffectArray.findFirst(items, predicate));
const messageOf = (discord: FakeDiscord, id: string) =>
  Option.getOrThrow(Option.fromUndefinedOr(discord.message(id)));
const channelOf = (discord: FakeDiscord, id: string) =>
  Option.getOrThrow(Option.fromUndefinedOr(discord.channels.get(id)));
const refIdOf = (message: { readonly message_reference?: { readonly message_id?: string } }): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(message.message_reference), (ref) => Option.fromUndefinedOr(ref.message_id));
const reactionsOf = (discord: FakeDiscord, id: string) =>
  Option.getOrThrow(Option.fromUndefinedOr(messageOf(discord, id).reactions_by));
const BOT_AUTHOR = { ...BOT, global_name: NONE, bot: true };
const JO = { id: '300000000000000003', username: 'jo', global_name: 'Jo' };
const root = path.join(import.meta.dir, '../../../../../.synctest', `discord-threads-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

let made = 0;
const scratch = (name: string) => { made += 1; fs.mkdirSync(root, { recursive: true }); return path.join(root, `${name}-${made}`); };
const sourceOn = (discord: FakeDiscord, watchId?: string) => {
  const tokenFile = scratch('token');
  fs.writeFileSync(tokenFile, 'bot-token\n', { mode: 0o600 });
  return new DiscordChannelSource({ channels: [{ kind: 'discord-channel', channel: CHANNEL.id, ...(watchId ? { watchId } : {}) }], tag: TAG }, new DiscordApi({ client: discord.client(), tokenFile }));
};
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));
const list = (source: DiscordChannelSource, cursor?: string): Promise<Listing> => run(() => source.newSince(Option.fromUndefinedOr(cursor)));
const without = (discord: FakeDiscord, bit: bigint) => { discord.permissions = String(BigInt(discord.permissions) & ~bit); };
const commentKey = (input: { readonly channel: string; readonly message: string }) => keyOf({ of: 'discord', id: `${input.channel}/${input.message}` });
/** A watched place as `skill-sync watching` gives it, from what one listing read. */
const asWatching = (listing: Listing) => watchedPlace(afterRead({ kept: NONE, read: head(listing.watched), at: 1_800_000_000 })) as WatchedDiscordChannel;

/** A comment in the channel, listed, and the bot's reply to it posted through the source. */
const answered = async (input: { readonly discord: FakeDiscord; readonly source: DiscordChannelSource; readonly cursor: string; readonly text: string; readonly reply: string }) => {
  const asked = input.discord.say({ text: `<@${BOT.id}> ${input.text}` });
  const listing = await list(input.source, input.cursor);
  const event = findFirst(listing.events.map((e) => e.event), (e) => e.post === asked);
  const reply = await run(() => input.source.reply(event, input.reply));
  return { asked, event, reply, cursor: listing.cursor };
};

// ------------------------------------------------------------------------------------------------- the watch's workflows

type Watch = Awaited<ReturnType<typeof makeCommentWatch>>;
const open: Watch[] = [];
afterEach(async () => { for (const watch of open.splice(0)) await watch.stop(); }, 20_000);

const until = async (what: string, done: () => boolean | Promise<boolean>) => {
  for (let waited = 0; !(await done()); waited += 20) { if (waited > 10_000) throw new Error(`waited 10 s for ${what}`); await Bun.sleep(20); }
};
const rows = <A>(folder: string, sql: string): ReadonlyArray<A> => {
  const db = new Database(watchDatabase(folder), { readonly: true });
  try { return db.query(sql).all() as ReadonlyArray<A>; } finally { db.close(); }
};
const stepRecords = (folder: string, step: string) => (rows(folder, "SELECT 1 FROM sqlite_master WHERE name = 'step_runs'").length === 0 ? []
  : rows<{ outcome: string; reason: string }>(folder, `SELECT outcome, reason FROM step_runs WHERE step = '${step}' AND outcome IS NOT NULL ORDER BY id`));
const idle = (watch: Watch, workflow: string) => until(`${workflow} to end`, async () => await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow)) === 0);

const messageTime = Date.parse('2026-12-15T10:00:00Z') / 1000;
/** A comment from 10:00:00, its 👀 and everything after it at 10:00:03: Total runs from the comment, so it holds Read. */
const instantFooter = '**Harness:** t3\n**Model:** test-model-1\n**Read**: 3s\n**Waiting**: 0s\n**Agentic**: 0s\n**Total**: 3s';

/** A watch on the fake Discord, read once, so what is said from now on is new. */
const watching = async (discord: FakeDiscord, jev = new FakeJev(), folder = scratch('watch'), readTime = () => messageTime + 3,
  dispatch: (source: ICommentSource) => { readonly variants?: ReadonlyArray<ExperimentVariant>; readonly flags?: IFeatureFlags } = () => ({})) => {
  let elapsed = 0;
  const now = () => readTime() + elapsed;
  const advance = (seconds: number) => { elapsed += seconds; };
  const source = sourceOn(discord);
  const told = new FakeT3();
  const service = await makeCommentWatch({ folder, sources: [source], told, t3Project: PROJECT, jev, tag: TAG, now, writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)', handOverFeedback: refinementIntake(path.join(folder, 'refinement')).handOver, ...dispatch(source) });
  // Its agents follow the style guide and name their model.
  const watch: Watch = { ...service, reply: (words) => service.reply({ ...words, text: withModel(words.text) }) };
  open.push(watch);
  await watch.runtime.runPromise(Effect.void);
  /** One turn of Find, waited for to its end. */
  const find = async () => {
    const before = stepRecords(folder, 'Find').length;
    // A turn is a millisecond: the next is another.
    await Bun.sleep(2);
    await watch.find();
    await until('a Find to end', () => stepRecords(folder, 'Find').length > before);
    await idle(watch, 'Find comments');
  };
  /** Hands words over as `skill-sync reply` does, and waits for the run that posts them to end. */
  const reply = async (key: string, text: string) => {
    const replied = await watch.reply({ key, text });
    await idle(watch, 'Post reply');
    return replied;
  };
  await find();
  return { folder, source, watch, find, reply, told, now, advance };
};

// ------------------------------------------------------------------------------------------------------------- tests

const noticeFor = (post: string, conversation: string = CHANNEL.id) => ({
  type: 'commentEvent', id: post.padStart(64, '0'), platform: 'discord', bot: BOT.id, tenant: GUILD,
  resource: CHANNEL.id, conversation, post, kind: 'comment', fallback: false,
} as const);

test('a Gateway notification waits for a rewatched channel to establish its own boundary', async () => {
  const discord = new FakeDiscord();
  const previous = await list(sourceOn(discord, 'first'));
  const gap = discord.say({ text: `<@${BOT.id}> between watches` });
  const again = sourceOn(discord, 'second');
  const receive = (cursor: string, post: string) => run(() => again.newSince(Option.some(cursor), {
    unanswered: Option.some(function* () { return []; }),
    history: Option.some({ now: messageTime, since: messageTime - 604800, dueBefore: messageTime - 3600, *known() { return false; } }),
    pickup: Option.some({ notice: noticeFor(post), *eligible() { return true; }, requested: () => function* () {} }),
  }));
  await expect(receive(previous.cursor, gap)).rejects.toThrow();
  expect(messageOf(discord, gap).bot_reactions.size).toBe(0);
  const current = await list(again, previous.cursor);
  expect((await receive(current.cursor, gap)).events).toEqual([]);
  const fresh = discord.say({ text: `<@${BOT.id}> after rewatch` });
  const events = (await receive(current.cursor, fresh)).events;
  expect(events.map(e => e.event.post)).toEqual([fresh]);
  expect(JSON.parse(head(events).event.ref)).toMatchObject({ watchId: 'second' });
  expect(messageOf(discord, gap).bot_reactions.size).toBe(0);
});

test('a direct Gateway post omitted by the channel page is queued once without moving the scan past another tag', async () => {
  const discord = new FakeDiscord();
  const { watch, find, told, folder } = await watching(discord);
  const previous = await run(() => watch.store.cursorOf('discord'));
  const gap = discord.say({ text: `<@${BOT.id}> missed neighbour` });
  const post = discord.say({ text: `<@${BOT.id}> direct notification` });
  const notice = noticeFor(post);
  discord.faults.push({ on: r => r.url.includes('/messages?after='), does: { answer: () => Response.json([]) } });
  await watch.receive(notice);
  expect(await run(() => watch.store.processed(notice.id))).toBe(true);
  expect(rows(folder, 'SELECT post FROM comments')).toEqual([{ post }]);
  expect(await run(() => watch.store.cursorOf('discord'))).toEqual(previous);
  await watch.receive(notice);
  await find();
  expect(rows(folder, 'SELECT post FROM comments ORDER BY post')).toEqual([{ post: gap }, { post }]);
  // The bare watch lacks the daemon's onRunEnded wake. The first delivery may have picked only the
  // notified post before the scan queued its neighbour. Run the same next turn after it finishes.
  await idle(watch, 'Deliver comments');
  await watch.deliver();
  await until('both tags', () => told.keys().length === 2);
  await idle(watch, 'Deliver comments');
  expect(await run(() => watch.store.toDeliver())).toEqual([]);
  expect([...told.keys()].sort()).toEqual([gap, post].map(message => commentKey({ channel: CHANNEL.id, message })).sort());
}, 30000);

test('a transient missing message or active thread cannot be acknowledged before the tag is queued', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { asked } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'root', reply: '🤖: - Done.' });
  const { watch, find, told, folder } = await watching(discord);
  const post = discord.say({ channel: asked, text: `<@${BOT.id}> please check` });
  const notice = noticeFor(post, asked);
  discord.faults.push({ on: r => r.url.endsWith('/messages/' + post), does: { answer: () => Response.json({ code: 10008 }, { status: 404 }) } });
  await expect(watch.receive(notice)).rejects.toThrow();
  expect(await run(() => watch.store.processed(notice.id))).toBe(false);
  discord.faults.push({ on: r => r.url.endsWith('/threads/active'), does: { answer: () => Response.json({ threads: [], members: [] }) } });
  await expect(watch.receive(notice)).rejects.toThrow();
  expect(await run(() => watch.store.processed(notice.id))).toBe(false);
  expect(rows(folder, 'SELECT post FROM comments')).toHaveLength(0);
  await find();
  await watch.receive(notice);
  await until('a single delivery', () => told.keys().length === 1);
  expect(await run(() => watch.store.processed(notice.id))).toBe(true);
  expect(rows(folder, 'SELECT post FROM comments')).toEqual([{ post }]);
  expect(rows(folder, 'SELECT fallback FROM comment_discovery')).toEqual([{ fallback: 1 }]);
}, 30000);

test('a late notification recovers a tag behind the scanner without replaying answered or pre-watch messages', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const before = discord.say({ text: '@clanker before watching' });
  const { watch, find, told, folder } = await watching(discord);
  discord.readsEveryMessage = false;
  const post = discord.say({ text: '@clanker hidden tag' });
  const answeredPost = discord.say({ text: '@clanker already answered' });
  discord.say({ text: '🤖: - Answer.', by: BOT_AUTHOR, replyTo: answeredPost });
  await find();
  discord.readsEveryMessage = true;
  for (const message of [before, answeredPost, post, post]) await watch.receive(noticeFor(message));
  await until('the recovered tag', () => told.keys().length === 1);
  expect(rows(folder, 'SELECT post FROM comments')).toEqual([{ post }]);
  expect(told.keys()).toEqual([commentKey({ channel: CHANNEL.id, message: post })]);
}, 30000);

test('hourly history recovers only explicitly addressed, unanswered messages within the watch, once', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const setup = sourceOn(discord);
  const { asked } = await answered({ discord, source: setup, cursor: (await list(setup)).cursor, text: 'old root', reply: '🤖: - Done.' });
  discord.say({ text: '@clanker before watching the channel' });
  discord.say({ channel: asked, text: '@clanker before watching the thread' });
  const old = discord.say({ by: BOT_AUTHOR, channel: asked, text: '🤖: - An earlier answer.' });
  discord.react({ message: old, by: ALEX, emoji: '👍' });
  let now = messageTime;
  const { find, folder, watch, told } = await watching(discord, new FakeJev(), scratch('history'), () => now);
  // The first pass advances both cursors without being able to see the tags.
  discord.readsEveryMessage = false;
  const root = discord.say({ text: '@clanker missed channel question' });
  const follow = discord.say({ channel: asked, text: '@clanker missed follow-up' });
  const done = discord.say({ channel: asked, text: '@clanker already answered' });
  discord.say({ channel: asked, text: '🤖: - Answer.', by: BOT_AUTHOR, replyTo: done });
  discord.say({ channel: asked, text: 'Someone else?' });
  discord.say({ channel: asked, text: 'clanker COMPLETE' });
  discord.say({ channel: asked, text: 'clanker APPROVED' });
  for (let i = 0; i < 105; i++) discord.say({ text: 'untagged' });
  const last = discord.say({ text: '@clanker second page' });
  await find();
  discord.readsEveryMessage = true;
  now += 3599;
  await find();
  expect(told.woken).toHaveLength(0);
  now++;
  await find();
  const expected = [root, follow, last].sort();
  const found = () => rows<{ post: string }>(folder, 'SELECT post FROM comments ORDER BY post').map((r) => r.post);
  expect(found()).toEqual(expected);
  await until('recovered delivery', () => told.woken.length > 0);
  await idle(watch, 'Deliver comments');
  for (const id of [root, last]) expect(messageOf(discord, id).bot_reactions.has('👀')).toBeTrue();
  // The thread's COMPLETE, read in the same pass, settled it: the watch answers the follow-up itself, and no agent is told.
  expect(rows(folder, `SELECT found FROM comments WHERE post = '${follow}'`)).toEqual([{ found: 'settled' }]);
  expect(messageOf(discord, follow).bot_reactions.has('👀')).toBeFalse();
  now += 3600;
  await find();
  expect(found()).toEqual(expected);
  expect([...told.keys()].sort()).toEqual([root, last].map((message) => commentKey({ channel: CHANNEL.id, message })).sort());
}, 60_000);

test('an active thread discovered late delivers a tag below the channel cursor on its first read, once', async () => {
  const discord = new FakeDiscord();
  let now = messageTime;
  const { find, watch, told, folder, reply } = await watching(discord, new FakeJev(), scratch('late-thread'), () => now);
  const asked = discord.say({ text: `<@${BOT.id}> root` });
  await find();
  await until('the opening question', () => told.keys().length === 1);
  await idle(watch, 'Deliver comments');
  expect(await reply(head(told.keys()), '- The release is ready.')).toHaveProperty('posted');
  const thread = channelOf(discord, asked).channel;
  const follow = discord.say({ channel: asked, text: `<@!${BOT.id}> where is the release?` });
  const done = discord.say({ channel: asked, text: `<@${BOT.id}> answered already` });
  discord.say({ channel: asked, by: BOT_AUTHOR, text: '🤖: - Here.', replyTo: done });
  thread.thread_metadata.archived = true;
  discord.say({ text: 'later in the channel' });
  await find();
  await idle(watch, 'Deliver comments');
  thread.thread_metadata.archived = false;
  await find();
  const key = commentKey({ channel: asked, message: follow });
  expect(await run(() => watch.store.isQueued(key))).toBeTrue();
  expect(await run(() => watch.store.isQueued(commentKey({ channel: asked, message: done })))).toBeFalse();
  await until('the missed follow-up', () => told.keys().includes(key));
  await idle(watch, 'Deliver comments');
  expect(messageOf(discord, follow).bot_reactions.has('👀')).toBeTrue();
  expect(lastOf(told.woken).message).toContain('where is the release?');
  now += 3600;
  await find();
  await idle(watch, 'Deliver comments');
  expect(told.keys().filter((k) => k === key)).toHaveLength(1);
  expect(rows(folder, "SELECT post FROM comments WHERE kind = 'comment' ORDER BY post")).toEqual([{ post: asked }, { post: follow }]);
}, 60_000);

test('one unreadable thread leaves its own position in place while the channel continues', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { asked, cursor } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'build', reply: '🤖: - It passed.' });
  const listed = await list(source, cursor);
  const follow = discord.say({ channel: asked, text: `<@${BOT.id}> what changed?` });
  const fresh = discord.say({ text: `<@${BOT.id}> a separate question` });
  discord.forbidden.add(asked);
  const partial = await list(source, listed.cursor);
  expect(partial.events.map(({ event }) => event.post)).toEqual([fresh]);
  expect(partial.notes.join(' ')).toContain(asked);
  discord.forbidden.delete(asked);
  const retried = await list(sourceOn(discord), partial.cursor);
  expect(retried.events.map(({ event }) => event.post)).toEqual([follow]);
  expect((await list(source, retried.cursor)).events).toEqual([]);
});

test('watching the last channel again ignores tags and plan reactions from the gap', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord, 'old');
  const { asked, reply, cursor } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'dates', reply: '🤖: **Plan**\n- I will show dates.' });
  const old = await list(source, cursor);
  discord.react({ message: reply.post, by: ALEX, emoji: '👍' });
  discord.say({ text: `<@${BOT.id}> while unwatched` });
  discord.say({ channel: asked, text: `<@${BOT.id}> while unwatched` });
  const again = sourceOn(discord, 'new');
  const resumed = await list(again, old.cursor);
  expect(resumed.events).toEqual([]);
  const fresh = discord.say({ channel: asked, text: `<@${BOT.id}> after rewatch` });
  const next = await run(() => again.newSince(Option.some(resumed.cursor), {
    ...NO_NEW_SINCE_OPTIONS,
    unanswered: Option.some(function* () { return []; }),
    history: Option.some({ now: messageTime, since: messageTime - 604800, dueBefore: messageTime - 3600, *known() { return false; } }),
  }));
  expect(next.events.map(({ event }) => event.post)).toEqual([fresh]);
});

test('a delay notice leaves 👀 and reminders in place until the answer arrives', async () => {
  const discord = new FakeDiscord();
  let now = messageTime;
  const { watch, source, find, reply, told, folder } = await watching(discord, new FakeJev(), scratch('delay'), () => now);
  const root = discord.say({ text: `<@${BOT.id}> Where is the build?` });
  const key = commentKey({ channel: CHANNEL.id, message: root });
  await find();
  await until('the first delivery', () => told.woken.length === 1);
  await idle(watch, 'Deliver comments');
  const eyes = () => messageOf(discord, root).bot_reactions.has('👀');
  for (let i = 1; i <= 5; i++) {
    now += 600;
    await watch.remind();
    await until('the next reminder', () => told.woken.length === i + 1);
    await idle(watch, 'Request missing replies');
    await idle(watch, 'Deliver comments');
    expect(lastOf(told.woken).message).toContain('Where is the build?');
    await watch.post();
    if (i === 4) await until('the notice', () => discord.posted.length === 1);
    await idle(watch, 'Post reply');
    await find();
    expect(discord.posted).toHaveLength(i < 4 ? 0 : 1);
    expect(eyes()).toBeTrue();
    expect(await run(() => watch.store.isAnswered(key))).toBeFalse();
  }
  expect(discord.messagesIn(root).filter((m) => m.type === 0).map((m) => m.content)).toEqual([
    '🤖: I’m still waiting for a reply after three reminders. I’ll keep asking until I get one.',
  ]);
  expect(rows(folder, 'SELECT * FROM comment_completions')).toEqual([]);
  expect(await reply(key, '- The build is in the queue.')).toHaveProperty('posted');
  now += 3600;
  await find();
  expect(eyes()).toBeFalse();
  expect(await run(() => watch.store.remindersDue(now, [source]))).toEqual([]);
  expect(discord.posted).toHaveLength(2);
}, 60_000);

test('an unavailable history page leaves new deliveries intact and the next sweep recovers the gap', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const first = await list(source);
  const earlier = discord.say({ text: '@clanker earlier' });
  const missed = discord.say({ text: '@clanker missing' });
  const later = discord.say({ text: '@clanker later' });
  const through = await list(source, first.cursor);
  discord.readsEveryMessage = true;
  const fresh = discord.say({ text: '@clanker new' });
  discord.faults.push({ on: (r) => r.url.endsWith(`/channels/${missed}`), does: 'unreachable' });
  const sweep = (cursor: string, now: number) => run(() => source.newSince(Option.some(cursor), {
    ...NO_NEW_SINCE_OPTIONS,
    unanswered: Option.some(function* () { return []; }),
    history: Option.some({
      now, since: now - 7 * 86400, dueBefore: now - 3600, *known(key) {
        return now > messageTime && [earlier, later, fresh].some((message) => key === commentKey({ channel: CHANNEL.id, message }));
      },
    }),
  }));
  const failed = await sweep(through.cursor, messageTime);
  expect(failed.events.map((e) => e.event.post)).toEqual([fresh, earlier, later]);
  expect(failed.notes.join(' ')).toContain('could not be read');
  discord.forbidden.add(CHANNEL.id);
  const unavailable = await sweep(failed.cursor, messageTime + 1);
  discord.forbidden.delete(CHANNEL.id);
  const retried = await sweep(unavailable.cursor, messageTime + 2);
  expect(retried.events.map((e) => e.event.post)).toEqual([missed]);
});

test('the seven-day cutoff excludes older messages even if the first read was earlier', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const first = await list(source);
  discord.say({ text: '@clanker an old question' });
  const passed = await list(source, first.cursor);
  discord.readsEveryMessage = true;
  const later = await run(() => source.newSince(Option.some(passed.cursor), {
    ...NO_NEW_SINCE_OPTIONS,
    unanswered: Option.some(function* () { return []; }),
    history: Option.some({ now: messageTime + 8 * 86400, since: messageTime + 86400, dueBefore: messageTime + 7 * 86400, *known() { return false; } }),
  }));
  expect(later.events).toEqual([]);
});

test.each(['requester', 'other', 'edited', 'replaced'])('a missed typed approval from anyone still needs the unchanged pending plan (%s)', async (scenario) => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { asked, reply, cursor } = await answered({ discord, source, cursor: (await list(source)).cursor,
    text: 'dates', reply: '🤖: **Plan**\n- I will show dates.' });
  const noted = await list(source, cursor);
  const verdict = discord.say({ channel: asked, text: 'clanker APPROVED', replyTo: reply.post, ping: false, by: scenario === 'other' ? SAM : ALEX });
  const passed = await list(source, noted.cursor);
  expect(passed.events).toEqual([]);
  if (scenario === 'edited') messageOf(discord, reply.post).content = '🤖: **Plan**\n- I will hide dates.';
  if (scenario === 'replaced') discord.say({ channel: asked, by: BOT_AUTHOR, text: '🤖: **Plan**\n- I will replace dates.' });
  discord.readsEveryMessage = true;
  const reread = await run(() => sourceOn(discord).newSince(Option.some(passed.cursor), {
    ...NO_NEW_SINCE_OPTIONS,
    unanswered: Option.some(function* () { return []; }),
    history: Option.some({ now: messageTime, since: messageTime - 604800, dueBefore: messageTime - 3600, *known() { return false; } }),
  }));
  expect(reread.events.map(({ event }) => [event.kind, event.post])).toEqual(scenario === 'requester' || scenario === 'other' ? [['plan approved', verdict]] : []);
  expect((await list(sourceOn(discord), reread.cursor)).events).toEqual([]);
});

/** 👀 and the request at 3 s, the draft at 15 s, sent at 21 s: Read, Waiting, Agentic and posting (6 s) add up to Total. */
const footer = '**Harness:** t3\n**Model:** test-model-1\n**Read**: 3s\n**Waiting**: 0s\n**Agentic**: 12s\n**Total**: 21s';

test.each(['native', 'custom'] as const)('a %s draft passes through style and Discord timing, resumes for follow-up after the split changes to t3, and leaves approvals to T3', async (harness) => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  let enabled = true;
  const turns: Array<{ session: string; resume: boolean }> = [];
  const plan = '**Plan**\n- I will rename it.';
  const session: IDraftingSession = {
    service: 'Claude Code',
    *turn({ run, beforeSend }) {
      yield* beforeSend;
      turns.push({ session: run.session, resume: run.resume });
      return Option.some(withModel(turns.length === 1 ? plan : '- I can confirm that.'));
    },
    release() {},
  };
  const { watch, told, find, reply, folder } = await watching(discord, jev, scratch(harness), () => messageTime + 3, (source) => ({
    variants: [{ name: harness, route: new DraftingDispatcher({ session, sources: [source] }) }],
    flags: { *variant() { return enabled ? harness : 't3'; } },
  }));
  const asked = discord.say({ text: `<@${BOT.id}> rename it` });
  await find();
  await until(`${harness} plan`, () => turns.length === 1);
  await idle(watch, 'Deliver comments');
  await watch.post();
  await until('plan posted', () => discord.posted.length === 1);
  await idle(watch, 'Post reply');
  expect(jev.asked).toEqual([plan]);
  expect(lastOf(discord.messagesIn(asked)).content).toBe(`🤖: ${plan}\n\n${instantFooter.replace('t3', harness)}`);
  enabled = false;
  discord.say({ channel: asked, text: `<@${BOT.id}> is this possible?` });
  await find();
  await until(`${harness} resumption`, () => turns.length === 2);
  await idle(watch, 'Deliver comments');
  expect(head(turns).resume).toBe(false);
  expect(itemAt(turns, 1)).toEqual({ session: head(turns).session, resume: true });
  expect(told.posts).toEqual([]);
  discord.react({ message: head(discord.posted).id, by: ALEX, emoji: '👍' });
  await find();
  await until('approval delivery', () => told.posts.length === 1);
  await idle(watch, 'Deliver comments');
  expect(head(told.posts).message).toContain('plan approved');
  const approval = head(told.keys());
  expect(head(told.posts).message).toContain(`delegate_task once with clientRequestId discord-${approval}-1`);
  expect(head(told.posts).message).toContain(`t3_thread_send mode auto with clientRequestId discord-${approval}-owner`);
  expect(head(told.posts).message).toContain('unchanged delegate_task result');
  expect(head(told.posts).message).toContain('Do not poll task_status');
  expect(turns).toHaveLength(2);
  expect(discord.posted).toHaveLength(2);
  expect(lastOf(discord.messagesIn(asked)).content).toBe('🤖: Plan is approved, working on it...');
  expect(await reply(approval, '- I finished it.')).toHaveProperty('refused');
  expect(rows(folder, 'SELECT * FROM discord_attempts')).toEqual([]);
  expect(await reply(approval, workerStatus())).toHaveProperty('posted');
  expect(rows(folder, 'SELECT key, state FROM discord_attempts')).toEqual([{ key: approval, state: 'running' }]);
  expect(discord.messagesIn(asked).filter(m => m.content === '🤖: Plan is approved, working on it...')).toHaveLength(1);
  expect(rows(folder, 'SELECT * FROM comment_completions')).toEqual([]);
}, 60_000);

test('a plan uses its redraft dispatch and the original receipt, with no timing in the draft or style check', async () => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  jev.fragmentsIn.add('All green.');
  let seconds = 3;
  const now = () => messageTime + seconds;
  const { watch, told, find, reply, folder } = await watching(discord, jev, scratch('redraft'), now);
  const asked = discord.say({ text: `<@${BOT.id}> rename it` });
  // The reaction's round trip must not count toward Read.
  discord.faults.push({ on: (r) => {
    if (r.method === 'PUT') seconds = 4;
    return false;
  }, does: 'unreachable' });
  await find();
  await until('the first dispatch', () => told.keys().length === 1);
  await idle(watch, 'Deliver comments');
  const key = head(told.keys());
  // The first request goes as 👀 is put on, at 3 s or 4 s; Waiting and Agentic split the time either side of it.
  const requested = head(rows<{ at: number }>(folder, 'SELECT MIN(dispatched_at) AS at FROM comment_dispatches')).at - messageTime;
  seconds = 5;
  const draft = '**Plan**\n- All green.';
  expect(await reply(key, draft)).toHaveProperty('refused');
  seconds = 7;
  await watch.deliver();
  await until('the redraft dispatch', () => told.woken.length === 2);
  await idle(watch, 'Deliver comments');
  expect(itemAt(told.woken, 1).message).not.toContain('**Read**');
  seconds = 19;
  const plan = '**Plan**\n- I will rename it.';
  // Time spent starting the thread belongs to Total, outside Agentic.
  discord.faults.push({ on: (r) => {
    if (r.method === 'POST' && r.url.endsWith('/threads')) seconds = 21;
    return false;
  }, does: 'unreachable' });
  expect(await reply(key, plan)).toHaveProperty('posted');
  expect(jev.asked).toEqual([draft, plan]);
  // Read 3 s; Waiting until each request: the first, and the redraft at 7 s after the draft sent back at 5 s; Agentic up to each
  // draft, the one sent back included; posting from 19 s to the thread started and the reply sent at 21 s.
  expect(lastOf(discord.messagesIn(asked)).content).toBe(
    `🤖: ${plan}\n\n**Harness:** t3\n**Model:** test-model-1\n**Read**: 3s\n**Waiting**: ${requested - 3 + 2}s\n**Agentic**: ${5 - requested + 12}s\n**Total**: 21s`,
  );
  discord.react({ message: head(discord.posted).id, by: ALEX, emoji: '👍' });
  await find();
  await until('the approval', () => told.woken.length === 3);
  await idle(watch, 'Deliver comments');
  expect(itemAt(told.woken, 2).message).toContain('plan approved');
  expect(discord.posted).toHaveLength(2);
  expect(lastOf(discord.messagesIn(asked)).content).toBe('🤖: Plan is approved, working on it...');
  const approval = lastOf(told.keys());
  seconds = 22;
  expect(await reply(approval, workerStatus())).toHaveProperty('posted');
  expect(lastOf(discord.messagesIn(asked)).content).toBe('🤖: Plan is approved, working on it...');
  seconds = 31;
  expect(await reply(approval, completion('I renamed it.'))).toHaveProperty('posted');
  expect(jev.asked).toEqual([draft, plan, evidence('I renamed it.')]);
  expect(lastOf(discord.messagesIn(asked)).content).toBe(
    // After an approval, Read runs from reading it to requesting its work, both at 21 s, and is never unknown.
    `🤖: ${evidence('I renamed it.')}\n\n**Harness:** t3\n**Model:** test-model-1\n**Read**: 0s\n**Waiting**: 0s\n**Agentic**: 10s\n**Total**: 10s`,
  );
  expect(discord.posted).toHaveLength(3);
}, 60_000);

test.each([
  { fault: 'lost', part: 'footer', earlier: false },
  { fault: 'unreachable', part: 'footer', earlier: false },
  { fault: 'lost', part: 'link and footer', earlier: false },
  { fault: 'unreachable', part: 'link and footer', earlier: false },
  { fault: 'lost', part: 'body', earlier: true },
  { fault: 'unreachable', part: 'body', earlier: true },
  { fault: 'unreachable', part: 'footer', earlier: true },
] as const)('a restart sends only missing parts when the $part is $fault, earlier identical reply: $earlier', async ({ fault, part, earlier }) => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  let seconds = 3;
  const now = () => messageTime + seconds;
  const folder = scratch('retry');
  const { watch, source, told, find } = await watching(discord, jev, folder, now);
  const asked = discord.say({ text: `<@${BOT.id}> write it out` });
  await find();
  await until('dispatch', () => told.keys().length === 1);
  await idle(watch, 'Deliver comments');
  const key = head(told.keys());
  // At the limit a cut at the last space would split this Markdown link inside its label.
  const lead = `- I wrote ${'x'.repeat(1970)}`;
  const link = '[the release notes](<https://example.org/notes>).';
  const text = part === 'link and footer' ? `${lead} ${link}` : `${lead}.`;
  const body = `🤖: ${part === 'link and footer' ? lead : text}`;
  const tail = part === 'link and footer' ? `${link}\n\n${footer}` : footer;
  if (earlier) {
    discord.channels.set(asked, { channel: { id: asked, type: 11, guild_id: GUILD, parent_id: CHANNEL.id, owner_id: BOT.id, name: 'write it out' }, messages: [] });
    for (const content of [body, tail, body]) discord.say({ channel: asked, by: BOT_AUTHOR, text: content });
  }
  seconds = 15;
  const result = await Effect.runPromise(handOver({ store: watch.store, sources: [source], tag: TAG, now })({ key, text: withModel(text) }));
  expect(result).toHaveProperty('id');
  seconds = 21;
  const interrupted = part === 'body' ? body : tail;
  discord.faults.push({ on: async (r) => r.method === 'POST' && r.url.endsWith('/messages') &&
    (await r.json() as { content: string }).content === interrupted, does: fault });
  await watch.post();
  await until('the failed post', () => stepRecords(folder, 'Post').length > 0);
  await idle(watch, 'Post reply');
  expect(discord.posted).toHaveLength((part === 'body' ? 0 : 1) + (fault === 'lost' ? 1 : 0));
  const first = Option.map(EffectArray.head(discord.posted), (p) => p.id);
  expect(rows(folder, 'SELECT posted_post FROM comment_posts')).toEqual([{ posted_post: NONE }]);
  expect(rows(folder, 'SELECT part, post FROM comment_reply_parts')).toEqual(part === 'body' ? [] : [{ part: 0, post: Option.getOrThrow(first) }]);
  open.splice(open.indexOf(watch), 1);
  await watch.stop();
  seconds += 90;
  const restarted = await watching(discord, jev, folder, now);
  const made = await restarted.reply(key, text);
  expect(discord.posted).toHaveLength(2);
  expect(made).toEqual({ posted: `https://discord.com/channels/${GUILD}/${asked}/${Option.getOrElse(first, () => head(discord.posted).id)}` });
  expect(await restarted.reply(key, text)).toEqual(made);
  const parts = discord.messagesIn(asked).filter((m) => m.type === 0).map((m) => m.content);
  expect(parts).toEqual(earlier ? [body, tail, body, body, tail] : [body, tail]);
  expect(discord.posted.map((p) => p.body)).toEqual([body, tail].map((content) => ({ content, flags: 4, allowed_mentions: { parse: [] } })));
  expect(rows(folder, 'SELECT part, post FROM comment_reply_parts ORDER BY part')).toEqual(discord.posted.map((p, index) => ({ part: index, post: p.id })));
  expect(jev.asked).toEqual([text]);
}, 60_000);

test('Discord checks Attach Files in the parent before starting an illustrated reply', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const baseline = await list(source);
  const id = discord.say({ text: '<@' + BOT.id + '> show the gate' });
  const found = await list(source, baseline.cursor);
  const target = findFirst(found.events, (row) => row.event.post === id).event;
  without(discord, DISCORD_PERMISSION.ATTACH_FILES);
  const result = await Effect.runPromise(Effect.result(Effect.gen(() => Option.getOrThrow(source.images)(target))));
  expect(result._tag === 'Failure' && result.failure.plain).toContain('Attach Files');
  expect(discord.posted).toHaveLength(0);
  expect(discord.channels.has(id)).toBe(false);
});

test('Discord recovers a lost image receipt across restart, verifies the whole reply, then releases only its files', async () => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  let seconds = 3;
  const now = () => messageTime + seconds;
  const folder = scratch('image-retry');
  const { watch, source, told, find } = await watching(discord, jev, folder, now);
  const asked = discord.say({ text: '<@' + BOT.id + '> show the gate' });
  await find();
  await until('dispatch', () => told.keys().length === 1);
  await idle(watch, 'Deliver comments');
  const key = head(told.keys());
  const directory = path.join(folder, 'held', 'images', key, 'example');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  for (const name of ['gate.png', 'step.png', 'unrelated.png']) fs.writeFileSync(path.join(directory, name), png);
  const text = JSON.stringify({ parts: [
    { text: '- A gate is a diamond.' }, { path: 'example/gate.png', alt: 'A diamond' },
    { text: '- A step is a rounded box.' }, { path: 'example/step.png', alt: 'A rounded rectangle' },
  ] });
  const result = await Effect.runPromise(handOver({ store: watch.store, sources: [source], tag: TAG, now })({ key, text: withModel(text) }));
  expect(result).toHaveProperty('id');
  discord.faults.push({ on: r => r.method === 'POST' && r.url.endsWith('/messages'), does: 'lost' });
  await watch.post();
  await until('interrupted image post', () => stepRecords(folder, 'Post').length > 0);
  await idle(watch, 'Post reply');
  expect(discord.posted).toHaveLength(1);
  expect(fs.readdirSync(directory).sort()).toEqual(['gate.png', 'step.png', 'unrelated.png']);
  open.splice(open.indexOf(watch), 1);
  await watch.stop();
  seconds += 90;
  const restarted = await watching(discord, jev, folder, now);
  const made = await restarted.reply(key, text);
  expect(made).toEqual({ posted: 'https://discord.com/channels/' + GUILD + '/' + asked + '/' + head(discord.posted).id });
  expect(await restarted.reply(key, text)).toEqual(made);
  expect(discord.posted).toHaveLength(2);
  const replies = discord.posted.map((post) => messageOf(discord, post.id));
  expect(replies.map((m) => head(Option.getOrThrow(Option.fromUndefinedOr(m.attachments))).description)).toEqual(['A diamond', 'A rounded rectangle']);
  expect(head(replies).content).toBe('🤖: - A gate is a diamond.');
  expect(itemAt(replies, 1).content).toStartWith('- A step is a rounded box.');
  expect(fs.readdirSync(directory)).toEqual(['unrelated.png']);
  expect(jev.asked).toEqual(['- A gate is a diamond.\n- A step is a rounded box.']);
}, 60_000);

test.each([false, true])('an upgrade recognizes a lost 0.31.21 receipt without reposting, multipart: %s', async (multipart) => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  const folder = scratch('old-footer');
  const { watch, source, told, find } = await watching(discord, jev, folder);
  const asked = discord.say({ text: `<@${BOT.id}> write it out` });
  await find();
  await until('dispatch', () => told.keys().length === 1);
  await idle(watch, 'Deliver comments');
  const key = head(told.keys());
  const old = '**Read**: 3s\n**Waiting**: 0s\n**Agentic**: 3600s\n**Total**: 3603s';
  // The old footer just fits the first case. Adding a Harness line would move it to a second message.
  const text = `- I wrote ${'x'.repeat((multipart ? 1990 : 1998 - old.length) - '🤖: - I wrote .'.length)}.`;
  const body = `🤖: ${text}`;
  const now = () => messageTime + 3603;
  const handed = await Effect.runPromise(handOver({ store: watch.store, sources: [source], tag: TAG, now })({ key, text: withModel(text) }));
  if (!('id' in handed)) throw new Error('no draft');
  const { id } = handed;
  const event = Option.getOrThrow(await run(() => watch.store.event(key)));
  const prepared = await run(() => Option.getOrThrow(source.prepareReply)(event));
  await run(() => watch.store.recordStyle({ id, style: { verdict: 'passes', reasons: [] }, at: now() }));
  await run(() => watch.store.replyTiming({ id, at: now() }));
  await run(() => watch.store.recordPosting({ id, thereBefore: [], at: now() }));
  const first = await run(() => prepared.send(multipart ? body : `${body}\n\n${old}`, []));
  if (multipart) {
    await run(() => watch.store.recordPart({ id, part: 0, receipt: first }));
    await run(() => prepared.send(old, []));
  }
  open.splice(open.indexOf(watch), 1);
  await watch.stop();
  // The old daemon froze the seconds and lost the last response before it could save the receipt.
  const db = new Database(watchDatabase(folder));
  try {
    db.run('ALTER TABLE comment_reply_durations DROP COLUMN assignment');
    db.run("UPDATE comment_conversations SET assignment = 'off'");
    // Nor did it keep the model the words named.
    db.run('DELETE FROM comment_post_models');
    beforeMigrations(db);
  } finally { db.close(); }
  const restarted = await watching(discord, jev, folder, () => now() + 90);
  expect(await restarted.reply(key, text)).toEqual({ posted: first.url });
  expect(discord.posted).toHaveLength(multipart ? 2 : 1);
  expect(rows(folder, 'SELECT posted_post FROM comment_posts')).toEqual([{ posted_post: first.post }]);
  expect(discord.messagesIn(asked).filter((m) => m.type === 0).map((m) => m.content))
    .toEqual(multipart ? [body, old] : [`${body}\n\n${old}`]);
}, 60_000);

test('Read stays unknown without a usable message timestamp or a confirmed 👀', async () => {
  const discord = new FakeDiscord();
  const { watch, told, find, reply } = await watching(discord);
  const messages = ['absent', 'null', 'invalid', 'future', 'failed'].map((label) => discord.say({ text: `<@${BOT.id}> ${label}` }));
  delete messageOf(discord, head(messages)).timestamp;
  messageOf(discord, itemAt(messages, 1)).timestamp = NONE;
  messageOf(discord, itemAt(messages, 2)).timestamp = '0';
  messageOf(discord, itemAt(messages, 3)).timestamp = '2026-12-15T10:00:04Z';
  discord.faults.push({ on: (r) => r.method === 'PUT' && r.url.includes(itemAt(messages, 4)), does: 'unreachable' });
  await find();
  await until('one delivery with all five comments', () => told.keys().length === messages.length);
  await idle(watch, 'Deliver comments');
  for (const message of messages) {
    expect(await reply(commentKey({ channel: CHANNEL.id, message }), '- I checked it.')).toHaveProperty('posted');
    expect(lastOf(discord.messagesIn(message)).content).toBe('🤖: - I checked it.\n\n**Harness:** t3\n**Model:** test-model-1\n**Read**: unknown\n**Waiting**: 0s\n**Agentic**: 0s\n**Total**: 0s');
  }
}, 30_000);

test.each([
  { opening: '', name: 'Question' },
  { opening: 'Build?', name: 'Build?' },
  { opening: 'Build\tstatus', name: 'Build status' },
  { opening: '  Café\t<@!' + BOT.id + '>:  build\nstatus\u00a0today?', name: 'Café build status' },
  { opening: 'x'.repeat(101), name: 'x'.repeat(59) + '…' },
])('the delivered name and newly created thread agree for "$opening"', async ({ opening, name }) => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { asked, event } = await answered({ discord, source, cursor: (await list(source)).cursor, text: opening, reply: '🤖: - I checked.' });
  expect(event.conversationTitle).toEqual({ conversation: asked, title: name, givenByWatch: true });
  expect(channelOf(discord, asked).channel.name).toBe(name);
});

test('a message that mentions the bot gets a public thread started on it by the bot, and the reply is posted inside it', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const first = await list(source);
  const { asked, reply } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  expect(channelOf(discord, asked).channel).toMatchObject({ id: asked, type: 11, parent_id: CHANNEL.id, owner_id: BOT.id, name: 'is the build' });
  const inThread = discord.messagesIn(asked).filter((m) => m.type === 0);
  expect(inThread.map((m) => ({ author: m.author.id, content: m.content, reference: Option.fromUndefinedOr(m.message_reference) }))).toEqual([{ author: BOT.id, content: '🤖: - It is green.', reference: Option.none() }]);
  expect(reply).toMatchObject({ post: head(inThread).id, url: `https://discord.com/channels/${GUILD}/${asked}/${head(inThread).id}`, mine: true });
  // Nothing of the bot's in the channel itself but Discord's notice of the thread.
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.author.id === BOT.id).map((m) => m.type)).toEqual([THREAD_CREATED]);
});

test("Post reply's Remove notices step deletes Discord's notice in the channel that the bot started the thread", async () => {
  const discord = new FakeDiscord();
  const { folder, told, find, reply } = await watching(discord);
  const asked = discord.say({ text: `<@${BOT.id}> is the build green?` });
  await find();
  await until('dispatch', () => told.keys().length === 1);
  expect(await reply(commentKey({ channel: CHANNEL.id, message: asked }), '- It is green.')).toMatchObject({ posted: expect.any(String) });
  expect(discord.messagesIn(asked).filter((m) => m.type === 0).map((m) => m.content)).toEqual([`🤖: - It is green.\n\n${instantFooter}`]);
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.type === THREAD_CREATED)).toEqual([]);
  expect(stepRecords(folder, 'Remove notices')).toEqual([{ outcome: 'success', reason: '1 removed' }]);
}, 30_000);

test("a 403 deleting the bot's notice is recorded without failing the reply", async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  discord.faults.push({ on: (r) => r.method === 'DELETE' && /\/messages\/\d+$/.test(new URL(r.url).pathname), does: { answer: () => Response.json({ message: 'Missing Permissions', code: 50013 }, { status: 403 }) } });
  const { folder, source, watch, told, find, reply } = await watching(discord);
  const asked = discord.say({ text: `<@${BOT.id}> is the build green?` });
  await find();
  await until('dispatch', () => told.keys().length === 1);
  expect(await reply(commentKey({ channel: CHANNEL.id, message: asked }), '- It is green.')).toMatchObject({ posted: expect.any(String) });
  expect(discord.messagesIn(asked).filter((m) => m.type === 0).map((m) => m.content)).toEqual([`🤖: - It is green.\n\n${instantFooter}`]);
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.type === THREAD_CREATED).length).toBe(1);
  expect(stepRecords(folder, 'Remove notices')).toEqual([{ outcome: 'success', reason: expect.stringContaining('0 removed; HTTP 403') }]);
  const place = head((await Effect.runPromise(Effect.gen(() => watch.store.watched(source)))).map(watchedPlace) as ReadonlyArray<WatchedDiscordChannel>);
  expect(Option.fromNullOr(place.failing)).toEqual(Option.none());
  expect(Option.fromNullOr(Option.getOrThrow(Option.fromNullOr(place.threads)).failing)).toEqual(Option.none());
}, 30_000);

test("a notice for the same thread by another author is never deleted", async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { event } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'test', reply: '🤖: - The test passed.' });
  const notice = findFirst(discord.messagesIn(CHANNEL.id), (m) => m.type === THREAD_CREATED);
  notice.author = OTHER_BOT;
  expect(await run(() => source.removeNotices(event))).toEqual({ removed: 0, failed: [] });
  expect(discord.requests.some((r) => r.method === 'DELETE')).toBe(false);
});

test("a person's later message in the bot's thread is the conversation's next comment only where it tags the agent or pings the bot; people talking, and a bot's message, never are", async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const first = await list(source);
  const { asked, reply, cursor } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  discord.say({ channel: asked, by: SAM, text: 'Alex, is that the main build?' });
  discord.say({ channel: asked, by: SAM, text: 'thanks', replyTo: reply.post, ping: false });
  const followUp = discord.say({ channel: asked, by: SAM, text: '@clanker and the tests?' });
  const pinged = discord.say({ channel: asked, by: SAM, text: 'and the docs?', replyTo: reply.post });
  discord.say({ channel: asked, by: OTHER_BOT, text: `<@${BOT.id}> echo` });
  discord.say({ channel: asked, by: BOT_AUTHOR, text: '🤖: - I received your message.' });
  const events = (await list(source, cursor)).events.map((e) => e.event);
  expect(events.map((e) => ({ post: e.post, kind: e.kind, text: e.text }))).toEqual([
    { post: followUp, kind: 'comment', text: '@clanker and the tests?' },
    { post: pinged, kind: 'comment', text: 'and the docs?' },
  ]);
  // What people said to each other is the conversation's context, never an order.
  expect(events[0]).toMatchObject({
    title: '#agents › is the build',
    conversation: [
      { author: 'Alex', text: '@clanker is the build green?' }, { author: 'agent', text: '🤖: - It is green.' }, { author: 'Sam', text: 'Alex, is that the main build?' },
      { author: 'Sam', text: 'thanks' }, { author: 'Sam', text: '@clanker and the tests?' },
    ],
  });
});

test('in the thread, a clanker APPROVED or a 👍 on the bot\'s plan approves it and a 👎 rejects it; a bare "yes" approves nothing', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  let cursor = (await list(source)).cursor;
  const plans: Array<{ readonly thread: string; readonly plan: string }> = [];
  for (const text of ['rename the channel', 'archive the channel', 'delete the channel', 'pin the channel']) {
    const answer = await answered({ discord, source, cursor, text, reply: `🤖: **Plan**\n- ${text.slice(0, 1).toUpperCase()}${text.slice(1)}.` });
    cursor = answer.cursor;
    plans.push({ thread: answer.asked, plan: answer.reply.post });
  }
  // The listing that reads the plans in their threads.
  const read = await list(source, cursor);
  expect(read.events).toEqual([]);
  const [renamed, archived, deleted, pinned] = plans as [typeof plans[number], typeof plans[number], typeof plans[number], typeof plans[number]];
  const approved = discord.say({ channel: renamed.thread, text: 'clanker APPROVED' });
  discord.react({ message: archived.plan, emoji: '👍', by: ALEX });
  discord.react({ message: deleted.plan, emoji: '👎', by: SAM });
  discord.say({ channel: pinned.thread, text: 'yes' });
  const pingedYes = discord.say({ channel: pinned.thread, text: 'yes', replyTo: pinned.plan });
  const events = (await list(source, read.cursor)).events.map((e) => e.event);
  const verdicts = events.filter((e) => e.kind !== 'comment').map((e) => ({ post: e.post, kind: e.kind, text: e.text, ref: JSON.parse(e.ref) }));
  expect(verdicts.sort((a, b) => a.text.localeCompare(b.text))).toEqual([
    { post: `${archived.plan}/approved`, kind: 'plan approved', text: '🤖: **Plan**\n- Archive the channel.', ref: { channel: archived.thread, message: archived.plan, thread: archived.thread } },
    { post: `${deleted.plan}/rejected`, kind: 'plan rejected', text: '🤖: **Plan**\n- Delete the channel.', ref: { channel: deleted.thread, message: deleted.plan, thread: deleted.thread } },
    { post: approved, kind: 'plan approved', text: '🤖: **Plan**\n- Rename the channel.', ref: { channel: renamed.thread, message: renamed.plan, thread: renamed.thread } },
  ]);
  // The "yes" that pings the bot is for it, as a comment; the one that doesn't is no one's.
  expect(events.filter((e) => e.kind === 'comment').map((e) => ({ post: e.post, text: e.text }))).toEqual([{ post: pingedYes, text: 'yes' }]);
});

test("the bot's thread is given whole on every read, the message it was started on first, and closed only once that message is gone", async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const { cursor } = await list(source);
  const { asked: thread, reply: plan, cursor: planned } = await answered({ discord, source, cursor, text: 'rename the channel', reply: '🤖: **Plan**\n- Rename the channel.' });
  const read = await list(source, planned);
  const approved = discord.say({ channel: thread, by: SAM, text: 'clanker APPROVED' });
  const { cursor: decided, events, threads } = await list(source, read.cursor);
  expect(threads.map(({ discussion, conversation, closed }) => ({ discussion, conversation, closed }))).toEqual([{ discussion: thread, conversation: thread, closed: false }]);
  expect(head(threads).posts.map(({ post, mine, text, approvalKey }) => ({ post, mine, text, approvalKey }))).toEqual([
    { post: thread, mine: false, text: '@clanker rename the channel', approvalKey: Option.none() },
    { post: plan.post, mine: true, text: '🤖: **Plan**\n- Rename the channel.', approvalKey: Option.some(findFirst(events, (e) => e.event.kind === 'plan approved').event.key) },
    { post: approved, mine: false, text: 'clanker APPROVED', approvalKey: Option.none() },
  ]);
  const again = await list(source, decided);
  expect(again.threads).toEqual(threads);
  // The watch deletes a thread only with the message it was started on, so without that one there is nothing left to do.
  const { messages } = channelOf(discord, CHANNEL.id);
  messages.splice(messages.findIndex((m) => m.id === thread), 1);
  expect((await list(source, again.cursor)).threads.map(({ discussion, closed }) => ({ discussion, closed }))).toEqual([{ discussion: thread, closed: true }]);
});

test("a restart restores 👀 after a style refusal dropped from Discord's cursor and a reply in the existing thread clears it", async () => {
  const discord = new FakeDiscord();
  without(discord, DISCORD_PERMISSION.CREATE_PUBLIC_THREADS);
  const jev = new FakeJev();
  const fragment = 'Test successful.';
  jev.fragmentsIn.add(fragment);
  const { folder, source, watch, told, find, reply } = await watching(discord, jev);
  const posted = discord.say({ text: `<@${BOT.id}> is the build green?` });
  const refused = discord.say({ text: `<@${BOT.id}> test` });
  await find();
  await until('both dispatches', () => told.keys().length === 2);
  expect([...messageOf(discord, posted).bot_reactions, ...messageOf(discord, refused).bot_reactions]).toEqual(['👀', '👀']);
  expect(await reply(commentKey({ channel: CHANNEL.id, message: posted }), '- It is green.')).toMatchObject({ posted: expect.any(String) });
  const refusedKey = commentKey({ channel: CHANNEL.id, message: refused });
  for (let draft = 1; draft <= 3; draft++) expect(await reply(refusedKey, `- I received message ${draft}.\n- ${fragment}`)).toEqual({ refused: expect.stringContaining('sent back to drafting') });
  await find();
  expect([...messageOf(discord, posted).bot_reactions]).toEqual([]);
  expect([...messageOf(discord, refused).bot_reactions]).toEqual(['👀']);

  // Replay 0.27.0's answer to showReceived. The following listing drops the message from the saved cursor.
  await run(() => source.showReceived({ *desired(key) { return (yield* watch.store.isQueued(key)) ? 'clear' : 'ignore'; }, requested: () => { throw new Error('unexpected add'); } }));
  await find();
  expect([...messageOf(discord, refused).bot_reactions]).toEqual([]);
  expect(JSON.parse(Option.getOrThrow(await run(() => watch.store.cursorOf(source.id)))).looking).toEqual([]);
  open.splice(open.indexOf(watch), 1);
  await watch.stop();

  discord.permissions = Option.getOrThrow(Option.fromNullOr(new URL(discordInviteLink(BOT.id)).searchParams.get('permissions')));
  expect(discord.permissions).toBe('326417624128');
  discord.channels.set(refused, { channel: { id: refused, type: 11, guild_id: GUILD, parent_id: CHANNEL.id, owner_id: BOT.id, name: 'test' }, messages: [] });
  const restarted = await watching(discord, jev, folder);
  expect([...messageOf(discord, refused).bot_reactions]).toEqual(['👀']);
  expect([...messageOf(discord, posted).bot_reactions]).toEqual([]);
  expect(lastOf(stepRecords(folder, 'Find')).reason).toStartWith('0 queued');
  const event = Option.getOrThrow(await run(() => restarted.watch.store.event(refusedKey)));
  expect(JSON.parse(event.ref)).toEqual({ channel: CHANNEL.id, message: refused });
  expect(await run(() => restarted.watch.store.isAnswered(refusedKey))).toBe(false);
  expect(await restarted.reply(refusedKey, '- It works.')).toMatchObject({ posted: expect.stringContaining(`/${refused}/`) });
  expect(await run(() => restarted.watch.store.isAnswered(refusedKey))).toBe(true);
  expect((await run(() => restarted.source.thread(event))).map((p) => p.text)).toEqual(['@clanker test', `🤖: - It works.\n\n${instantFooter}`]);
  await restarted.find();
  expect([...messageOf(discord, refused).bot_reactions]).toEqual([]);
}, 30_000);

test.each([
  { name: 'another owner', owner: OTHER_BOT.id, parent: CHANNEL.id },
  { name: 'another parent', owner: BOT.id, parent: '42' },
])('a legacy reference ignores a thread with $name', async ({ owner, parent }) => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const message = discord.say({ text: `<@${BOT.id}> test` });
  discord.channels.set(message, { channel: { id: message, type: 11, parent_id: parent, owner_id: owner }, messages: [] });
  discord.say({ channel: message, by: BOT_AUTHOR, text: '🤖: - I replied elsewhere.' });
  const ref = { channel: CHANNEL.id, message };
  const event = { key: commentKey(ref), ref: JSON.stringify(ref) };
  await run(() => source.reply(event, '🤖: - I replied here.'));
  expect(refIdOf(lastOf(discord.messagesIn(CHANNEL.id)))).toEqual(Option.some(message));
  expect((await run(() => source.thread(event))).map((p) => p.text)).toEqual(['@clanker test', '🤖: - I replied here.']);
});

test('without thread permissions the bot answers with a Discord reply to the message, and `watching` says so', async () => {
  const discord = new FakeDiscord();
  without(discord, DISCORD_PERMISSION.CREATE_PUBLIC_THREADS);
  const source = sourceOn(discord);
  const first = await list(source);
  expect(Option.flatMap(Option.fromNullOr(asWatching(first).threads), (t) => Option.map(Option.fromNullOr(t.failing), (f) => f.reason)))
    .toEqual(Option.some("the bot can't start threads here: it needs Create Public Threads and Send Messages in Threads, so it answers each message with a Discord reply to it"));
  const { asked, event, reply } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  expect(JSON.parse(event.ref)).toEqual({ channel: CHANNEL.id, message: asked });
  expect(discord.channels.has(asked)).toBe(false);
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.author.id === BOT.id).map((m) => ({ id: m.id, type: m.type, reference: refIdOf(m) }))).toEqual([{ id: reply.post, type: 19, reference: Option.some(asked) }]);
});

test.each(['with', 'without'])('%s Manage Threads the bot starts threads and watches only its own in the watched channel', async (access) => {
  const discord = new FakeDiscord();
  if (access === 'without') without(discord, DISCORD_PERMISSION.MANAGE_THREADS);
  discord.readsEveryMessage = true;
  // Threads the bot does not answer in: one a person started in the watched channel, one the bot started in a channel not watched.
  const UNWATCHED = '700000000000000007';
  discord.channels.set(UNWATCHED, { channel: { ...CHANNEL, id: UNWATCHED, name: 'elsewhere' }, messages: [] });
  const thread = (input: { readonly id: string; readonly parent: string; readonly owner: string }) =>
    discord.channels.set(input.id, { channel: { id: input.id, type: 11, guild_id: GUILD, parent_id: input.parent, owner_id: input.owner, name: 'a thread' }, messages: [] });
  thread({ id: '800000000000000008', parent: CHANNEL.id, owner: ALEX.id });
  thread({ id: '900000000000000009', parent: UNWATCHED, owner: BOT.id });
  const source = sourceOn(discord);
  const first = await list(source);
  const { asked, event, cursor } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  expect(JSON.parse(event.ref)).toEqual({ channel: CHANNEL.id, message: asked, thread: asked });
  const inBots = discord.say({ channel: asked, by: SAM, text: `<@${BOT.id}> and the tests?` });
  for (const other of ['800000000000000008', '900000000000000009']) discord.say({ channel: other, by: SAM, text: `<@${BOT.id}> not for the bot here` });
  const requests = discord.requests.length;
  const listing = await list(source, cursor);
  expect(discord.requests.slice(requests).some((r) => r.method === 'GET' && new URL(r.url).pathname === `/api/v10/guilds/${GUILD}/threads/active`)).toBe(true);
  expect(listing.events.map((e) => JSON.parse(e.event.ref))).toEqual([{ channel: asked, message: inBots, thread: asked }]);
  expect(Object.keys(JSON.parse(listing.cursor).threads)).toEqual([asked]);
});

test('an unlinked answer stays feedback even beside a pending plan', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const plan = '🤖: **Plan**\n- I will show the timings in seconds.';
  const { asked, reply, cursor } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'show the timings', reply: plan });
  const request = 'Please put the unit next to the number.';
  discord.say({ channel: asked, text: request });
  const revision = '🤖: - I’ll put the ‘s’ directly after each number and keep one metric per line.';
  const target = discord.say({ channel: asked, by: BOT_AUTHOR, text: revision });
  discord.say({ channel: asked, by: BOT_AUTHOR, text: '🤖: - The build is green.' });
  const read = await list(source, cursor);
  discord.react({ message: target, emoji: '👍🏽', by: ALEX });
  const restarted = sourceOn(discord);
  const liked = await list(restarted, read.cursor);
  expect(liked.events).toHaveLength(1);
  const event = head(liked.events).event;
  expect(event).toMatchObject({ kind: 'reaction', url: `https://discord.com/channels/${GUILD}/${asked}/${target}`, target: { kind: 'project' } });
  expect(event.text).toContain(revision);
  expect(event.text).toContain('Alex');
  const delivery = deliveryMessage({ events: [event], tag: TAG, sentBack: [] });
  expect(event.conversation).toContainEqual({ author: 'agent (pending plan)', text: plan });
  expect(delivery).toContain('> agent (pending plan): 🤖: **Plan**\n> - I will show the timings in seconds.');
  for (const words of [request, revision, 'Do not execute', 'wait for explicit approval']) expect(delivery).toContain(words);
  expect(delivery).not.toContain('Make the change');
  expect(JSON.parse(liked.cursor).plans.map((p: { message: string }) => p.message)).toEqual([reply.post]);
  expect((await list(sourceOn(discord), liked.cursor)).events).toEqual([]);
  await run(() => restarted.reply(event, '🤖: - I will keep those units in the revised plan.'));
  expect(refIdOf(lastOf(discord.messagesIn(asked)))).toEqual(Option.some(target));
  discord.react({ message: reply.post, emoji: '👍', by: ALEX });
  const approved = await list(restarted, liked.cursor);
  expect(approved.events.map(({ event }) => event.kind)).toEqual(['plan approved']);
  expect((await list(sourceOn(discord), approved.cursor)).events).toEqual([]);
});

test('a reaction on an older channel reply is for its author and target once, even after pagination, failed reads and restarts', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const first = await list(source);
  const question = discord.say({ text: `<@${BOT.id}> is it green?` });
  const target = discord.say({ by: BOT_AUTHOR, replyTo: question, text: '🤖: - The build is green.' });
  const other = discord.say({ by: OTHER_BOT, text: '🤖: - The build is red.' });
  const notice = discord.say({ by: BOT_AUTHOR, text: 'A notice' });
  messageOf(discord, notice).type = THREAD_CREATED;
  for (let i = 0; i < 215; i++) discord.say({ text: 'unrelated' });
  let cursor = (await list(source, first.cursor)).cursor;
  for (const message of [question, target, other, notice]) discord.react({ message, emoji: '👍', by: ALEX });
  discord.react({ message: target, emoji: '👎', by: SAM });
  discord.react({ message: target, emoji: '👍', by: OTHER_BOT });
  messageOf(discord, target).bot_reactions.add('👍');
  const readThroughHistory = async () => {
    const found = [];
    for (let i = 0; i < 4; i++) {
      const next = await list(sourceOn(discord), cursor);
      cursor = next.cursor;
      found.push(...next.events.map(({ event }) => event));
    }
    return found;
  };
  discord.faults.push({ on: (r) => r.url.includes(`/${target}/reactions/`), does: 'unreachable' });
  await expect(readThroughHistory()).rejects.toThrow();
  const events = await readThroughHistory();
  expect(events.map((e) => e.kind)).toEqual(['reaction']);
  expect(head(Option.getOrThrow(Option.fromNullOr(head(events).conversation))).text).toContain('is it green?');
  expect(head(events).text).toContain('The build is green.');
  expect(JSON.stringify(events)).not.toContain('unrelated');
  reactionsOf(discord, target).delete('👍');
  expect(await readThroughHistory()).toEqual([]);
  discord.react({ message: target, emoji: '👍🏻', by: ALEX });
  discord.react({ message: target, emoji: '👍', by: SAM });
  const second = await readThroughHistory();
  expect(second).toHaveLength(1);
  expect(head(second).text).toContain('Sam');
  expect(head(second).key).not.toBe(head(events).key);
});

test('first watch and an older cursor baseline past likes but still see new people on the same messages', async () => {
  const discord = new FakeDiscord();
  const target = discord.say({ by: BOT_AUTHOR, text: '🤖: - I can see this.' });
  discord.react({ message: target, emoji: '👍', by: SAM });
  const first = await list(sourceOn(discord));
  expect(first.events).toEqual([]);
  const old = JSON.stringify({ after: { [CHANNEL.id]: target }, looking: [] });
  const upgraded = await list(sourceOn(discord), old);
  expect(upgraded.events).toEqual([]);
  reactionsOf(discord, target).delete('👍');
  discord.react({ message: target, emoji: '👍', by: ALEX });
  for (const cursor of [first.cursor, upgraded.cursor]) {
    const read = await list(sourceOn(discord), cursor);
    expect(read.events).toHaveLength(1);
    expect(head(read.events).event.text).toContain('Alex');
  }
});

test('a like gets one reviewed answer even after a failed draft, a reworded retry and a daemon restart', async () => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  jev.fragmentsIn.add('All green.');
  const { watch, folder, told, find, reply } = await watching(discord, jev);
  const target = discord.say({ by: BOT_AUTHOR, text: '🤖: - The build passed.' });
  discord.react({ message: target, emoji: '👍', by: SAM });
  await find();
  await until('a reaction delivery', () => told.keys().length > 0);
  await idle(watch, 'Deliver comments');
  expect(told.woken).toHaveLength(1);
  expect(head(told.woken).message).toContain('The build passed.');
  expect(head(told.woken).message).toContain('Sam reacted 👍');
  expect(discord.posted).toEqual([]);
  const key = head(told.keys());
  expect(await reply(key, '- All green.')).toMatchObject({ refused: expect.stringContaining('sent back') });
  const made = await reply(key, '- I am glad the build passed.');
  if (!('posted' in made)) throw new Error(`the reply to the like was not posted: ${JSON.stringify(made)}`);
  // A like gets one reply: reworded, it is refused with that reply's link, never given the link as its own.
  const taken = { refused: `this comment already has a reply at ${made.posted}` };
  expect(await reply(key, '- I see the build passed.')).toEqual(taken);
  expect(discord.posted).toHaveLength(1);
  expect(refIdOf(messageOf(discord, head(discord.posted).id))).toEqual(Option.some(target));
  expect(messageOf(discord, head(discord.posted).id).content).toContain('**Read**: 0s\n**Waiting**: 0s');
  open.splice(open.indexOf(watch), 1);
  await watch.stop();
  const restarted = await watching(discord, jev, folder);
  expect(await restarted.reply(key, '- The build passed.')).toEqual(taken);
  expect(await restarted.reply(key, '- I am glad the build passed.')).toEqual(made);
  expect(discord.posted).toHaveLength(1);
  expect(messageOf(discord, target).bot_reactions.size).toBe(0);
  expect(rows(folder, 'SELECT kind FROM comments')).toEqual([{ kind: 'reaction' }]);
}, 30_000);

test.each([
  { first: '👎', next: '👍', kind: 'plan rejected' },
  { first: '👍', next: '👎', kind: 'plan approved' },
])('a focused $kind is terminal after a restart even when the reaction changes before the scan', async ({ first, next, kind }) => {
  const discord = new FakeDiscord();
  const { watch, find, folder } = await watching(discord);
  const question = discord.say({ text: 'What is next?' });
  const plan = discord.say({ by: BOT_AUTHOR, replyTo: question, text: '🤖: **Plan**\n- I will rename the channel.' });
  await find();
  const before = await run(() => watch.store.cursorOf('discord'));
  expect(JSON.parse(Option.getOrThrow(before)).plans).toHaveLength(1);
  discord.react({ message: plan, emoji: first, by: ALEX });
  const notice = { ...noticeFor(plan), kind: 'reaction' } as const;
  await watch.receive(notice);
  expect(await run(() => watch.store.cursorOf('discord'))).toEqual(before);
  expect(rows(folder, 'SELECT kind FROM comments')).toEqual([{ kind }]);
  await idle(watch, 'Deliver comments');
  open.splice(open.indexOf(watch), 1);
  await watch.stop();
  reactionsOf(discord, plan).clear();
  discord.react({ message: plan, emoji: next, by: SAM });
  const restarted = await watching(discord, new FakeJev(), folder);
  await restarted.watch.receive({ ...notice, id: 'f'.repeat(64) });
  await restarted.find();
  expect(rows(folder, 'SELECT kind FROM comments')).toEqual([{ kind }]);
}, 30000);

test('the workflow acknowledges approval before the claim and a like on the receipt cannot approve another plan', async () => {
  const discord = new FakeDiscord();
  const { watch, told, find, reply } = await watching(discord);
  const question = discord.say({ text: 'What is next?' });
  const plan = discord.say({ by: BOT_AUTHOR, replyTo: question, text: '🤖: **Plan**\n- I will rename the channel.' });
  discord.react({ message: plan, emoji: '👍', by: ALEX });
  await find();
  await until('approval', () => told.woken.length === 1);
  await idle(watch, 'Deliver comments');
  expect(discord.posted).toHaveLength(1);
  expect(head(told.woken).message).toContain('already posted there');
  const approval = head(told.keys());
  expect(await Effect.runPromise(Effect.gen(() => watch.store.isAnswered(approval)))).toBeFalse();
  const taskId = `node:delegated-task:command%3Amcp%3Ascope%3Adelegate-task%3Adiscord-${approval}-1`;
  const threadId = taskId.replace('node:', 'thread:');
  const run = `run:thread:${encodeURIComponent(threadId)}:ordinal:1`;
  const task = {
    taskId, childNodeId: taskId, childThreadId: threadId, childRunId: run, providerInstanceId: 'codex',
    status: 'starting', workState: 'working', hasPendingQuestion: false, pendingApproval: NONE,
    hasPendingChildRuns: false, latestTerminalRunId: NONE, latestTerminalStatus: NONE,
  };
  const thread = {
    threadId, parentThreadId: 'owner', projectId: PROJECT, relationshipToParent: 'subagent', providerInstanceId: 'codex',
    latestRunId: run, activeRunId: run, status: 'running', pendingRequestCount: 0, archived: false, settled: false,
  };
  expect(await reply(approval, JSON.stringify({ attempt: 1, task }))).toHaveProperty('refused');
  expect(discord.posted).toHaveLength(1);
  const claim = JSON.stringify({ attempt: 1, task, thread });
  const start = await reply(approval, claim);
  expect(start).toHaveProperty('posted');
  expect(await reply(approval, claim)).toEqual(start);
  expect(discord.posted).toHaveLength(1);
  const acknowledgement = messageOf(discord, head(discord.posted).id);
  expect(acknowledgement.content).toBe('🤖: Plan is approved, working on it...');
  expect(refIdOf(acknowledgement)).toEqual(Option.some(plan));
  discord.say({ by: BOT_AUTHOR, replyTo: question, text: '🤖: **Plan**\n- I will delete the channel.' });
  discord.react({ message: acknowledgement.id, emoji: '👍', by: ALEX });
  await find();
  await until('feedback', () => told.woken.length === 2);
  await idle(watch, 'Deliver comments');
  expect(itemAt(told.woken, 1).message).toContain('Alex reacted 👍');
  expect(itemAt(told.woken, 1).message).not.toContain('delete the channel');
  expect(itemAt(told.woken, 1).message).not.toContain('Make the change');
  expect(discord.posted).toHaveLength(1);
}, 30_000);

test('a human after a full page of bot reactions still gets a reply', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const first = await list(source);
  const target = discord.say({ by: BOT_AUTHOR, text: '🤖: - The test passed.' });
  for (let i = 1; i <= 100; i++) discord.react({ message: target, emoji: '👍', by: { ...OTHER_BOT, id: String(i) } });
  discord.react({ message: target, emoji: '👍', by: SAM });
  const read = await list(source, first.cursor);
  expect(read.events).toHaveLength(1);
  expect(head(read.events).event.text).toContain('Sam reacted 👍');
});

test('rediscovering an old thread cannot approve a historical plan or replay old likes', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { asked, reply } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'rename it', reply: '🤖: **Plan**\n- I will rename it.' });
  const answer = discord.say({ channel: asked, by: BOT_AUTHOR, text: '🤖: - That was the old name.' });
  for (const message of [reply.post, answer]) discord.react({ message, emoji: '👍', by: ALEX });
  const after = discord.say({ text: 'later in the parent channel' });
  const old = JSON.stringify({ after: { [CHANNEL.id]: after }, threads: {}, looking: [] });
  const rediscovered = await list(sourceOn(discord), old);
  expect(rediscovered.events).toEqual([]);
  discord.react({ message: answer, emoji: '👍', by: SAM });
  const fresh = await list(sourceOn(discord), rediscovered.cursor);
  expect(fresh.events.map(({ event }) => event.kind)).toEqual(['reaction']);
  expect(head(fresh.events).event.text).toContain('Sam reacted 👍');
});

test('a retry looks for its own reply on the liked message even if the bot said the same words elsewhere in the thread', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { asked, reply, cursor } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'what passed?', reply: '🤖: - The build passed.' });
  discord.react({ message: reply.post, emoji: '👍', by: ALEX });
  const event = head((await list(source, cursor)).events).event;
  const words = '🤖: - I am glad it worked.';
  discord.say({ channel: asked, by: BOT_AUTHOR, text: words });
  expect((await run(() => source.thread(event))).map((p) => p.post)).toEqual([reply.post]);
  const made = await run(() => source.reply(event, words));
  expect((await run(() => sourceOn(discord).thread(event))).map((p) => p.post)).toEqual([reply.post, made.post]);
});

const workerStatus = ({
  threadTitle, attempt = 1, status = 'running', run = `run-${attempt}`, verified, progress,
  blockedReport, blocked = false, children = false, thread = 'worker-thread', later,
}: {
  readonly threadTitle?: unknown;
  readonly attempt?: number; readonly status?: string; readonly run?: string; readonly verified?: string; readonly progress?: string;
  /** A Blocked report's bullets. */
  readonly blockedReport?: string;
  /** The worker waits on a question of its own. */
  readonly blocked?: boolean; readonly children?: boolean; readonly thread?: string;
  /**
   * A run that a follow-up sent into the same child started after the first one ended, with `status`: still active, or
   * ended. T3 never reopens the task, which shows its first run's end, and the later run as a pending child run while it goes.
   */
  readonly later?: { readonly run: string; readonly active: boolean };
} = {}) => {
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'].includes(status);
  const maybeLater = Option.fromUndefinedOr(later);
  // The thread's latest run, the one active in it and the last one that ended: the first run alone, or a later one after it.
  const runs = Option.match(maybeLater, {
    onNone: () => ({ latest: run, active: terminal ? NONE : run, ended: terminal ? run : NONE, endedStatus: terminal ? status : NONE }),
    onSome: (next) => ({ latest: next.run, active: next.active ? next.run : NONE, ended: next.active ? run : next.run, endedStatus: next.active ? 'completed' : status }),
  });
  const taskStatus = Option.isNone(maybeLater) ? status : 'completed';
  return JSON.stringify({
    attempt, verified, progress, blocked: blockedReport, threadTitle,
    task: {
      taskId: `task-${attempt}`, childNodeId: 'worker', childThreadId: thread, childRunId: run, providerInstanceId: 'provider',
      status: taskStatus, workState: children ? 'waiting_for_children' : Option.isSome(maybeLater) || terminal ? 'result_available' : 'working',
      hasPendingQuestion: Option.isNone(maybeLater) && blocked, pendingApproval: NONE,
      hasPendingChildRuns: Option.match(maybeLater, { onNone: () => children, onSome: (next) => next.active }),
      latestTerminalRunId: runs.ended, latestTerminalStatus: runs.endedStatus,
    },
    thread: {
      threadId: thread, parentThreadId: 'owner', relationshipToParent: 'subagent', projectId: PROJECT, providerInstanceId: 'provider', status,
      latestRunId: runs.latest, activeRunId: runs.active, pendingRequestCount: blocked ? 1 : 0, archived: false, settled: false,
    },
  });
};
const evidence = (summary: string) => [
  `- Done in https://github.com/example/project/commit/${'a'.repeat(40)}. ${summary}`,
  '- The [acceptance tests](https://github.com/example/project/actions/runs/123) passed.',
].join('\n');

const completion = (summary: string, attempt = 1) => workerStatus({ status: 'completed', verified: evidence(summary), attempt });

test("settle closes only the bot's own thread under a watched channel, and one closed already is settled", async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const signal = (ref: object) => ({ key: 'signal', discussion: 'discussion', conversation: 'discussion', ref: JSON.stringify(ref), target: { kind: 'project' as const }, url: 'https://discord.com', said: '✅ on the Done', open: NONE });
  const refused = async (ref: object) => (await Effect.runPromise(Effect.result(Effect.gen(() => source.settle(signal(ref))))))._tag;
  const question = discord.say({ text: 'What is next?' });
  expect(await refused({ channel: CHANNEL.id, message: question })).toBe('Failure');
  const thread = discord.say({ text: `<@${BOT.id}> Another question` });
  const channel = { id: thread, guild_id: GUILD, parent_id: CHANNEL.id, owner_id: SAM.id, type: 11,
    thread_metadata: { archived: false, locked: false, archive_timestamp: '2026-01-01T00:00:00Z' } };
  discord.channels.set(thread, { channel, messages: [] });
  const inThread = { channel: thread, thread, message: thread };
  expect(await refused(inThread)).toBe('Failure');
  channel.owner_id = BOT.id;
  channel.parent_id = '123';
  expect(await refused(inThread)).toBe('Failure');
  channel.parent_id = CHANNEL.id;
  channel.type = 0;
  expect(await refused(inThread)).toBe('Failure');
  channel.type = 11;
  channel.thread_metadata.archived = true;
  expect(await run(() => source.settle(signal(inThread)))).toEqual({ settled: 'the thread was closed already' });
  expect(discord.requests.filter((r) => r.method !== 'GET')).toEqual([]);
}, 30_000);

const approvedThread = async (input: { otherRequestBeforeClaim?: boolean; threadTitle?: unknown; jev?: FakeJev } = {}) => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const current = await watching(discord, input.jev);
  const thread = discord.say({ text: `<@${BOT.id}> Show elapsed time.` });
  await current.find();
  await current.reply(commentKey({ channel: CHANNEL.id, message: thread }), '**Plan**\n- I will show elapsed time.');
  const plan = head(discord.posted).id;
  discord.react({ message: plan, emoji: '👍', by: ALEX });
  await current.find();
  const approval = commentKey({ channel: thread, message: `${plan}/approved` });
  await until('approval', () => current.told.keys().includes(approval));
  await idle(current.watch, 'Deliver comments');
  if (input.otherRequestBeforeClaim) {
    const message = discord.say({ channel: thread, text: `<@${BOT.id}> Please change the date as well.` });
    await current.find();
    const key = commentKey({ channel: thread, message });
    await until('another request', () => current.told.keys().includes(key));
    expect(await current.reply(key, '- I will look at the date.')).toHaveProperty('posted');
  }
  expect(await current.reply(approval, workerStatus({ threadTitle: input.threadTitle }))).toHaveProperty('posted');
  return { discord, current, thread, plan, approval };
};

test('a verified worker report attaches the gate and step to the same Done and preserves its evidence', async () => {
  const { discord, current, approval } = await approvedThread();
  const folder = path.join(current.folder, 'held', 'images', approval, 'icons');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  for (const name of ['gate.png', 'step.png']) fs.writeFileSync(path.join(folder, name), png);
  const [done, checks] = evidence('I added image replies.').split('\n');
  const body = JSON.stringify({ ...JSON.parse(completion('I added image replies.')), verified: { parts: [
    { text: done }, { text: checks }, { path: 'icons/gate.png', alt: 'Decision gate' }, { path: 'icons/step.png', alt: 'Model step' },
  ] } });
  const posted = await current.reply(approval, body);
  expect(posted).toHaveProperty('posted');
  expect(await current.reply(approval, body)).toEqual(posted);
  const message = messageOf(discord, lastOf(discord.posted).id);
  expect(message.content).toContain(evidence('I added image replies.'));
  expect(Option.getOrThrow(Option.fromUndefinedOr(message.attachments)).map((a) => a.description)).toEqual(['Decision gate', 'Model step']);
  expect(rows(current.folder, 'SELECT post FROM comment_completions')).toEqual([{ post: message.id }]);
  expect(fs.existsSync(folder)).toBe(false);
}, 60_000);

const review = async (live: Awaited<ReturnType<typeof watching>>, step = 'Rename thread') => {
  const before = stepRecords(live.folder, step).length;
  await live.watch.reviewTitle();
  await until(step, () => stepRecords(live.folder, step).length > before);
  await idle(live.watch, TITLE_WORKFLOW);
};
const patch = (r: Request) => r.method === 'PATCH';
const suggested = 'Discord reply timing';
const PLAN_REPLY = '**Plan**\n- I will show elapsed time in replies.';
const ANSWER_REPLY = '- Replies already show how long each step took.';
const REPLIES = [{ kind: 'plan', text: PLAN_REPLY }, { kind: 'answer', text: ANSWER_REPLY }] as const;
const titledReply = async (threadTitle: unknown = suggested, text: string = PLAN_REPLY) => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const jev = new FakeJev();
  const current = await watching(discord, jev);
  const thread = discord.say({ text: `<@${BOT.id}> Can we show how long this took?` });
  const key = commentKey({ channel: CHANNEL.id, message: thread });
  await current.find();
  await until('title instructions', () => current.told.keys().includes(key));
  expect(head(current.told.woken).message).toContain('The conversation\'s title is "Can we show". A new title is optional.');
  expect(head(current.told.woken).message).toContain('Only the first title suggested for this message is reviewed.');
  expect(head(current.told.woken).message).toContain('1–3 words');
  const posted = await current.reply(key, JSON.stringify({ text, threadTitle, thread: CHANNEL.id }));
  expect(posted).toHaveProperty('posted');
  expect(messageOf(discord, head(discord.posted).id).content).toStartWith(`🤖: ${text}`);
  expect(jev.asked).toEqual([text]);
  return { discord, jev, current, thread, key, text, posted };
};

const tooLong = '  Show\t elapsed\nreply\u00a0time   here  ';
const correction = 'The suggested title has 5 words. Shorten it to 3 or fewer words or omit the title and resubmit.';

test.each(REPLIES.flatMap((reply) => [{ ...reply, omit: true }, { ...reply, omit: false }]))('Check style returns a long title on a $kind and accepts the same words after correction, omit: $omit', async ({ text, omit }) => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  const current = await watching(discord, jev);
  const thread = discord.say({ text: `<@${BOT.id}> How long did it take?` });
  await current.find();
  await until('the question', () => current.told.woken.length === 1);
  await idle(current.watch, 'Deliver comments');
  const key = head(current.told.keys());
  const draft = JSON.stringify({ text, threadTitle: tooLong });
  expect(await current.reply(key, draft)).toEqual({ refused: `The reply was sent back to drafting. ${correction}` });
  expect(stepRecords(current.folder, 'Check style')).toEqual([{ outcome: 'success', reason: `sent back; ${correction}` }]);
  expect(discord.channels.has(thread)).toBe(false);
  expect(discord.posted).toEqual([]);
  expect(jev.requests).toEqual([]);
  expect(await current.reply(key, draft)).toEqual({ refused: expect.stringContaining(correction) });
  await current.watch.deliver();
  await until('the title correction', () => current.told.woken.length === 2);
  await idle(current.watch, 'Deliver comments');
  expect(itemAt(current.told.woken, 1).message).toContain(correction);
  expect(itemAt(current.told.woken, 1).message).toContain(lastOf(text.split('\n')));
  const revised = omit ? text : JSON.stringify({ text, threadTitle: '  Discord   reply\u00a0timing  ' });
  const receipt = await current.reply(key, revised);
  expect(receipt).toHaveProperty('posted');
  expect(await current.reply(key, text)).toEqual(receipt);
  expect(await current.reply(key, draft)).toEqual(receipt);
  expect(jev.asked).toEqual([text]);
  if (!omit) await review(current);
  expect(channelOf(discord, thread).channel.name).toBe(omit ? 'How long did' : suggested);
  expect(discord.requests.filter(patch)).toHaveLength(omit ? 0 : 1);
  expect(discord.posted).toHaveLength(1);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test.each([{ omit: true }, { omit: false }])('a long first Claim leaves the same worker free to correct the title, omit: $omit', async ({ omit }) => {
  const { discord, current, thread } = await titledReply(NONE);
  const plan = head(discord.posted).id;
  discord.react({ message: plan, emoji: '👍', by: ALEX });
  await current.find();
  const approval = commentKey({ channel: thread, message: `${plan}/approved` });
  await until('approval', () => current.told.keys().includes(approval));
  await idle(current.watch, 'Deliver comments');
  const invalid = workerStatus({ threadTitle: tooLong });
  expect(await current.reply(approval, invalid)).toEqual({ refused: expect.stringContaining(correction) });
  expect(rows(current.folder, 'SELECT * FROM discord_attempts')).toEqual([]);
  expect(rows(current.folder, "SELECT posted_post FROM comment_posts WHERE purpose = 'acknowledgement'")).toEqual([{ posted_post: itemAt(discord.posted, 1).id }]);
  expect(await run(() => current.watch.store.toDeliver())).toEqual([]);
  expect(discord.posted).toHaveLength(2);
  expect(discord.requests.filter(patch)).toHaveLength(0);
  const retry = omit ? workerStatus() : workerStatus({ threadTitle: '  Discord  reply timing  ' });
  const claim = await current.reply(approval, retry);
  expect(claim).toHaveProperty('posted');
  expect(await current.reply(approval, retry)).toEqual(claim);
  expect(await current.reply(approval, invalid)).toEqual(claim);
  if (!omit) await review(current);
  expect(await current.reply(approval, workerStatus({ threadTitle: 'Different' }))).toEqual(claim);
  expect(rows(current.folder, 'SELECT attempt, task, run FROM discord_attempts')).toEqual([{ attempt: 1, task: 'task-1', run: 'run-1' }]);
  expect(current.told.woken).toHaveLength(2);
  expect(discord.posted).toHaveLength(2);
  expect(discord.requests.filter(patch)).toHaveLength(omit ? 0 : 1);
  expect(channelOf(discord, thread).channel.name).toBe(omit ? 'Can we show' : suggested);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test('a structured plan and the original owner’s running claim can improve the same title once each', async () => {
  const { discord, jev, current, thread, key, text, posted } = await titledReply();
  expect(await current.reply(key, JSON.stringify({ text, threadTitle: 'Another suggestion' }))).toEqual(posted);
  await review(current);
  expect(lastOf(jev.requests).state).toMatchObject({
    current: 'Can we show', proposed: suggested, answer: expect.stringContaining(text),
    discussion: [expect.stringContaining('how long')],
  });
  expect(channelOf(discord, thread).channel.name).toBe(suggested);
  const plan = head(discord.posted).id;
  discord.react({ message: plan, emoji: '👍', by: ALEX });
  await current.find();
  const approval = commentKey({ channel: thread, message: `${plan}/approved` });
  await until('approval', () => current.told.keys().includes(approval));
  expect(lastOf(current.told.woken).message).toContain('owning parent');
  expect(lastOf(current.told.woken).message).toContain('1–3 words');
  const threadTitle = 'Show elapsed seconds';
  expect(await current.reply(approval, workerStatus({ status: 'waiting', threadTitle: 'Pending' }))).toHaveProperty('waiting');
  expect(await current.reply(approval, workerStatus({ run: 'other', threadTitle: 'Conflicting' }))).toHaveProperty('refused');
  expect(await current.reply(approval, workerStatus({ threadTitle: tooLong }))).toEqual({ refused: expect.stringContaining(correction) });
  expect(rows(current.folder, 'SELECT state, claimed_at FROM discord_attempts')).toEqual([{ state: 'waiting', claimed_at: NONE }]);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
  const claim = await current.reply(approval, workerStatus({ threadTitle }));
  expect(await current.reply(approval, workerStatus({ threadTitle: 'Duplicate' }))).toEqual(claim);
  await review(current);
  expect(discord.posted.map((p) => messageOf(discord, p.id).content)).toEqual([
    expect.stringContaining(text), '🤖: Plan is approved, working on it...',
  ]);
  expect(lastOf(jev.requests).state).toMatchObject({ current: suggested, proposed: threadTitle, answer: expect.stringContaining(text) });
  expect(await current.reply(key, text)).toEqual(posted);
  const edits = discord.requests.filter(patch);
  expect(edits.map((r) => new URL(r.url).pathname)).toEqual(Array(2).fill(`/api/v10/channels/${thread}`));
  expect(await Promise.all(edits.map((r) => r.json()))).toEqual([{ name: suggested }, { name: threadTitle }]);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test('a later plan in the same thread wins over a delayed retry of the first suggestion', async () => {
  const { discord, current, thread } = await titledReply();
  discord.faults.push({ on: patch, does: 'unreachable' });
  await review(current);
  const message = discord.say({ channel: thread, text: `<@${BOT.id}> Please include time spent reading.` });
  await current.find();
  const key = commentKey({ channel: thread, message });
  await until('follow-up', () => current.told.keys().includes(key));
  const threadTitle = 'Reading and replies';
  expect(await current.reply(key, JSON.stringify({ text: '**Plan**\n- I will include reading time.', threadTitle }))).toHaveProperty('posted');
  await review(current);
  expect(channelOf(discord, thread).channel.name).toBe(threadTitle);
  open.splice(open.indexOf(current.watch), 1);
  await current.watch.stop();
  const restarted = await watching(discord, new FakeJev(), current.folder);
  expect(await run(() => restarted.watch.store.titles.pending())).toEqual([]);
  await restarted.watch.reviewTitle();
  await idle(restarted.watch, TITLE_WORKFLOW);
  expect(channelOf(discord, thread).channel.name).toBe(threadTitle);
  expect(discord.requests.filter(patch)).toHaveLength(2);
  expect(await run(() => restarted.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test('a recovery claim can suggest a title on the same acknowledgement without replaying an earlier attempt', async () => {
  const { current, approval, discord, thread } = await approvedThread({ threadTitle: 'Old title' });
  expect(await current.reply(approval, workerStatus({ status: 'failed' }))).toHaveProperty('waiting');
  expect(await current.reply(approval, workerStatus({ attempt: 2, threadTitle: tooLong }))).toEqual({ refused: expect.stringContaining(correction) });
  expect(rows(current.folder, 'SELECT attempt, state FROM discord_attempts')).toEqual([{ attempt: 1, state: 'failed' }]);
  expect(await current.reply(approval, workerStatus({ attempt: 2, threadTitle: suggested }))).toHaveProperty('posted');
  expect(await current.reply(approval, workerStatus({ threadTitle: 'Stale' }))).toHaveProperty('refused');
  await review(current);
  expect(channelOf(discord, thread).channel.name).toBe(suggested);
  expect(discord.posted).toHaveLength(2);
  expect(discord.requests.filter(patch)).toHaveLength(1);
}, 60_000);

test.each(['lost', 'rate limit', 'unreachable'].flatMap((fault) => REPLIES.map((reply) => ({ ...reply, fault }))))('a $fault rename after a $kind retries after restart only against the original title', async ({ fault, text }) => {
  const { discord, current, thread } = await titledReply(suggested, text);
  const channel = channelOf(discord, thread).channel;
  discord.faults.push({ on: patch, does: fault === 'rate limit' ? { answer: () => {
    channel.name = 'Someone changed this';
    return Response.json({}, { status: 429, headers: { 'retry-after': '0' } });
  } } : fault === 'lost' ? 'lost' : 'unreachable' });
  await review(current);
  expect(await run(() => current.watch.store.titles.pending())).toHaveLength(1);
  open.splice(open.indexOf(current.watch), 1);
  await current.watch.stop();
  const next = await watching(discord, new FakeJev(), current.folder);
  await review(next, fault === 'unreachable' ? 'Rename thread' : 'Check title');
  expect(discord.requests.filter(patch)).toHaveLength(fault === 'unreachable' ? 2 : 1);
  expect(channel.name).toBe(fault === 'rate limit' ? 'Someone changed this' : suggested);
  expect(discord.posted).toHaveLength(1);
  expect(await run(() => next.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test.each((['keep', 'unrelated', 'failed'] as const).flatMap((verdict) => REPLIES.map((reply) => ({ ...reply, verdict }))))('a $verdict judgment leaves the $kind and title alone', async ({ verdict, text }) => {
  const { discord, jev, current } = await titledReply(suggested, text);
  jev.titleVerdict = verdict;
  await review(current, 'Check title');
  expect(discord.requests.filter(patch)).toHaveLength(0);
  expect(discord.posted).toHaveLength(1);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test('a human title set before approval or a follow-up plan survives both suggestions', async () => {
  const { discord, current, thread } = await titledReply(NONE);
  const name = 'A human picked this longer name';
  const channel = channelOf(discord, thread).channel;
  channel.name = name;
  const plan = head(discord.posted).id;
  discord.react({ message: plan, emoji: '👍', by: ALEX });
  await current.find();
  const approval = commentKey({ channel: thread, message: `${plan}/approved` });
  await until('approval', () => current.told.keys().includes(approval));
  await idle(current.watch, 'Deliver comments');
  expect(await current.reply(approval, workerStatus({ threadTitle: suggested }))).toHaveProperty('posted');
  const message = discord.say({ channel: thread, text: `<@${BOT.id}> Please include reading time.` });
  await current.find();
  const key = commentKey({ channel: thread, message });
  await until('follow-up', () => current.told.keys().includes(key));
  expect(await current.reply(key, JSON.stringify({ text: '**Plan**\n- I will include reading time.', threadTitle: 'Reading time' }))).toHaveProperty('posted');
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
  expect(discord.requests.filter(patch)).toEqual([]);
  expect(channel.name).toBe(name);
}, 60_000);

test('a rename during classification wins and a refused rename never blocks completion', async () => {
  const { discord, jev, current, thread } = await titledReply();
  jev.onTitle = () => { channelOf(discord, thread).channel.name = 'A human chose this'; };
  await review(current);
  expect(discord.requests.filter(patch)).toHaveLength(0);
  const second = await approvedThread({ threadTitle: suggested });
  second.discord.faults.push({ on: patch, does: { answer: () => Response.json({}, { status: 403 }) } });
  await review(second.current);
  expect(await second.current.reply(second.approval, completion('I showed elapsed time.'))).toHaveProperty('posted');
  expect(second.discord.posted).toHaveLength(3);
  expect(await run(() => second.current.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test.each(REPLIES)('only the original watched, bot-owned, active and unlocked thread is eligible after a $kind', async ({ text }) => {
  const { discord, current, thread } = await titledReply(suggested, text);
  const id = head(await run(() => current.watch.store.titles.pending()));
  const title = Option.getOrThrow(await run(() => current.watch.store.titles.get(id)));
  const channel = channelOf(discord, thread).channel;
  const eligible = () => run(() => current.source.titleContext(title));
  expect(Option.isSome(await eligible())).toBe(true);
  for (const change of [
    { owner_id: SAM.id }, { parent_id: '123' }, { guild_id: '456' }, { type: 0 }, { id: CHANNEL.id },
    { thread_metadata: { ...channel.thread_metadata, locked: true } },
    { thread_metadata: { ...channel.thread_metadata, archived: true } },
  ]) {
    const original = { ...channel };
    Object.assign(channel, change);
    expect(Option.isNone(await eligible())).toBe(true);
    Object.assign(channel, original);
  }
  for (const change of [
    { ref: JSON.stringify({ channel: CHANNEL.id, message: thread }) },
    { suggestion: 'CAN WE SHOW!' },
    { suggestion: 'Show elapsed reply time' },
  ]) {
    expect(Option.isNone(await run(() => current.source.titleContext({ ...title, ...change })))).toBe(true);
    await run(() => current.source.applyTitle({ ...title, ...change }));
  }
  discord.faults.push({ on: (request) => request.url.endsWith('/users/@me'), does: { answer: () => Response.json(OTHER_BOT) } });
  await run(() => current.source.applyTitle(title));
  expect(discord.requests.filter(patch)).toHaveLength(0);
}, 60_000);

test('invalid metadata never changes a plan or claim', async () => {
  for (const value of ['', '  ', '@everyone', 'one\ntwo', 'x'.repeat(101), 'a\u202eb', 1, NONE, {}]) {
    expect(Option.isNone(titleSuggestion(value))).toBe(true);
  }
  expect(titleSuggestion('x'.repeat(100))).toEqual(Option.some('x'.repeat(100)));
  const plan = await titledReply({ thread: CHANNEL.id });
  const claim = await approvedThread({ threadTitle: 123 });
  for (const live of [plan.current, claim.current]) expect(await run(() => live.watch.store.titles.pending())).toEqual([]);
  expect(claim.discord.posted).toHaveLength(2);
}, 60_000);

/** A question in a thread the bot started, mentioning the bot, delivered with the thread's title. */
const followUp = async (live: Awaited<ReturnType<typeof titledReply>>, text: string) => {
  const message = live.discord.say({ channel: live.thread, text: `<@${BOT.id}> ${text}` });
  await live.current.find();
  const key = commentKey({ channel: live.thread, message });
  await until('the follow-up', () => live.current.told.keys().includes(key));
  await idle(live.current.watch, 'Deliver comments');
  return { message, key, told: lastOf(live.current.told.woken).message };
};

test.each([{ titled: true }, { titled: false }])('an ordinary answer later in the thread renames it only with a threadTitle, titled: $titled', async ({ titled }) => {
  const live = await titledReply(NONE, ANSWER_REPLY);
  const { discord, jev, current, thread } = live;
  const { message, key, told } = await followUp(live, 'Does that include time spent reading?');
  expect(told).toContain('The conversation\'s title is "Can we show". A new title is optional.');
  expect(told).toContain('Only the first title suggested for this message is reviewed.');
  const text = '- Reading time is part of the total.';
  expect(await current.reply(key, titled ? JSON.stringify({ text, threadTitle: 'Reply timing' }) : text)).toHaveProperty('posted');
  const answer = messageOf(discord, itemAt(discord.posted, 1).id);
  expect(answer.content).toStartWith(`🤖: ${text}`);
  expect(refIdOf(answer)).toEqual(Option.some(message));
  expect(jev.asked).toEqual([ANSWER_REPLY, text]);
  expect(await run(() => current.watch.store.titles.pending())).toHaveLength(titled ? 1 : 0);
  if (titled) {
    await review(current);
    expect(lastOf(jev.requests).state).toMatchObject({
      current: 'Can we show', proposed: 'Reply timing', answer: expect.stringContaining(text),
      discussion: [expect.stringContaining('how long'), expect.stringContaining(ANSWER_REPLY), `<@${BOT.id}> Does that include time spent reading?`],
    });
  }
  expect(channelOf(discord, thread).channel.name).toBe(titled ? 'Reply timing' : 'Can we show');
  expect(discord.requests.filter(patch)).toHaveLength(titled ? 1 : 0);
  expect(discord.posted).toHaveLength(2);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test('a reply to a like in the thread shows the title and can rename it once', async () => {
  const { discord, jev, current, thread } = await titledReply(NONE, ANSWER_REPLY);
  const liked = head(discord.posted).id;
  discord.react({ message: liked, emoji: '👍', by: ALEX });
  await current.find();
  const like = commentKey({ channel: thread, message: `${liked}/like/${ALEX.id}` });
  await until('the like', () => current.told.keys().includes(like));
  await idle(current.watch, 'Deliver comments');
  const told = lastOf(current.told.woken).message;
  for (const words of ['Alex reacted 👍', 'The conversation\'s title is "Can we show". A new title is optional.', 'Only the first title suggested for this message is reviewed.']) expect(told).toContain(words);
  const text = '- I am glad the timing helps.';
  const posted = await current.reply(like, JSON.stringify({ text, threadTitle: 'Reply timing' }));
  if (!('posted' in posted)) throw new Error(`the reply to the like was not posted: ${JSON.stringify(posted)}`);
  expect(await current.reply(like, JSON.stringify({ text: '- Thanks for checking it.', threadTitle: 'Other title' }))).toEqual({ refused: `this comment already has a reply at ${posted.posted}` });
  expect(refIdOf(messageOf(discord, itemAt(discord.posted, 1).id))).toEqual(Option.some(liked));
  await review(current);
  expect(lastOf(jev.requests).state).toMatchObject({ current: 'Can we show', proposed: 'Reply timing', answer: expect.stringContaining(text) });
  expect(await current.reply(like, JSON.stringify({ text, threadTitle: 'Reply timing' }))).toEqual(posted);
  await current.watch.reviewTitle();
  await idle(current.watch, TITLE_WORKFLOW);
  expect(channelOf(discord, thread).channel.name).toBe('Reply timing');
  expect(discord.requests.filter(patch)).toHaveLength(1);
  expect(discord.posted).toHaveLength(2);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
}, 60_000);

test('the first of two agents answering one message keeps its answer and title choice, and retries post and rename once', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const current = await watching(discord);
  const ask = async (question: string) => {
    const thread = discord.say({ text: `<@${BOT.id}> ${question}` });
    const key = commentKey({ channel: CHANNEL.id, message: thread });
    await current.find();
    await until('the question', () => current.told.keys().includes(key));
    await idle(current.watch, 'Deliver comments');
    return { thread, key };
  };
  const raced = await ask('Is the main build green?');
  const answers = [
    { text: '- The main build is green.', threadTitle: 'Main build status' },
    { text: '- Every job on main passed.', threadTitle: 'Passing main jobs' },
  ];
  const receipts = await Promise.all(answers.map((answer) => current.watch.reply({ key: raced.key, text: JSON.stringify(answer) })));
  await idle(current.watch, 'Post reply');
  // The answer handed over first is posted. The other is refused while that one waits to be posted, never given its link.
  const receipt = head(receipts);
  if (!('posted' in receipt)) throw new Error(`the first answer was not posted: ${JSON.stringify(receipts)}`);
  expect(itemAt(receipts, 1)).toEqual({ refused: 'this comment already has an answer waiting to be posted' });
  expect(discord.posted).toHaveLength(1);
  const first = findFirst(answers, (answer) => messageOf(discord, head(discord.posted).id).content.startsWith(`🤖: ${answer.text}`));
  expect(rows(current.folder, 'SELECT suggestion FROM comment_title_suggestions')).toEqual([{ suggestion: first.threadTitle }]);
  // A plan is a reply of its own. Its title comes second for this message, so only the first agent's is reviewed.
  const plan = JSON.stringify({ text: '**Plan**\n- I will pin the build badge.', threadTitle: 'Build badge' });
  const planned = await current.reply(raced.key, plan);
  expect(planned).toHaveProperty('posted');
  expect(await run(() => current.watch.store.titles.pending())).toHaveLength(1);
  await review(current);
  expect(channelOf(discord, raced.thread).channel.name).toBe(first.threadTitle);
  for (const answer of answers) {
    expect(await current.reply(raced.key, JSON.stringify(answer))).toEqual(answer === first ? receipt : { refused: `this comment already has an answer at ${receipt.posted}` });
  }
  expect(await current.reply(raced.key, plan)).toEqual(planned);
  await current.watch.reviewTitle();
  await idle(current.watch, TITLE_WORKFLOW);
  expect(discord.posted).toHaveLength(2);
  expect(discord.requests.filter(patch)).toHaveLength(1);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);

  // Leaving threadTitle out is the first agent's choice too: a later answer cannot add a title.
  const kept = await ask('Did the deploy finish?');
  const plain = await current.reply(kept.key, '- The deploy finished.');
  if (!('posted' in plain)) throw new Error(`the answer was not posted: ${JSON.stringify(plain)}`);
  expect(await current.reply(kept.key, JSON.stringify({ text: '- The deploy is live.', threadTitle: 'Deploy status' }))).toEqual({ refused: `this comment already has an answer at ${plain.posted}` });
  expect(discord.posted).toHaveLength(3);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
  expect(channelOf(discord, kept.thread).channel.name).toBe('Did the deploy');
  expect(discord.requests.filter(patch)).toHaveLength(1);
}, 60_000);

test('an answer, an addendum to the pending plan and a new plan to one message each post with their own link; other words of a kind it has are refused with that reply’s link', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const current = await watching(discord);
  const thread = discord.say({ text: `<@${BOT.id}> Show elapsed time.` });
  await current.find();
  const planned = await current.reply(commentKey({ channel: CHANNEL.id, message: thread }), '**Plan**\n- I will report elapsed time.');
  if (!('posted' in planned)) throw new Error(`the plan was not posted: ${JSON.stringify(planned)}`);
  const message = discord.say({ channel: thread, text: `<@${BOT.id}> Which unit would you use?` });
  await current.find();
  const key = commentKey({ channel: thread, message });
  await until('the follow-up delivery', () => current.told.keys().includes(key));
  await idle(current.watch, 'Deliver comments');
  const opening = `- For [this plan](${planned.posted}), `;
  expect(lastOf(current.told.woken).message).toContain(opening);
  // As the delivery asks: the answer first, then the addendum to the pending plan.
  const answer = await current.reply(key, '- Seconds are the clearest unit for short runs.');
  const addendum = await current.reply(key, `${opening}I propose seconds.`);
  if (!('posted' in answer) || !('posted' in addendum)) throw new Error(`not posted: ${JSON.stringify({ answer, addendum })}`);
  expect(addendum.posted).not.toBe(answer.posted);
  expect(discord.posted.map((p) => messageOf(discord, p.id).content)).toEqual([
    expect.stringContaining('I will report elapsed time.'),
    expect.stringContaining('Seconds are the clearest unit for short runs.'),
    expect.stringContaining(`${opening}I propose seconds.`),
  ]);
  expect(await current.reply(key, '- The clearest unit is seconds.')).toEqual({ refused: `this comment already has an answer at ${answer.posted}` });
  expect(await current.reply(key, `${opening}I propose minutes.`)).toEqual({ refused: `this comment already has an addendum at ${addendum.posted}` });
  expect(await current.reply(key, '- Seconds are the clearest unit for short runs.')).toEqual(answer);
  expect(discord.posted).toHaveLength(3);
  // A plan is a kind of its own beside the answer and the addendum.
  const replacement = await current.reply(key, '**Plan**\n- I will report elapsed time in seconds.');
  if (!('posted' in replacement)) throw new Error(`the new plan was not posted: ${JSON.stringify(replacement)}`);
  expect(new Set([answer.posted, addendum.posted, replacement.posted]).size).toBe(3);
  expect(discord.posted).toHaveLength(4);
}, 60_000);

test('a person’s name for the thread survives an ordinary answer’s suggestion made before or after it', async () => {
  const live = await titledReply(suggested, ANSWER_REPLY);
  const { discord, current, thread } = live;
  const channel = channelOf(discord, thread).channel;
  channel.name = 'Picked by a person';
  await review(current, 'Check title');
  expect(lastOf(stepRecords(current.folder, 'Check title')).reason).toBe('kept: its source does not change this title');
  const { key } = await followUp(live, 'And the reading time?');
  expect(await current.reply(key, JSON.stringify({ text: '- The total includes reading time.', threadTitle: 'Reading time' }))).toHaveProperty('posted');
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
  expect(discord.requests.filter(patch)).toEqual([]);
  expect(channel.name).toBe('Picked by a person');
}, 60_000);

test('a refused rename leaves the ordinary answer posted and the thread answering', async () => {
  const live = await titledReply(suggested, ANSWER_REPLY);
  const { discord, current, thread } = live;
  discord.faults.push({ on: patch, does: { answer: () => Response.json({ message: 'Missing Permissions', code: 50013 }, { status: 403 }) } });
  await review(current);
  expect(discord.requests.filter(patch)).toHaveLength(1);
  expect(channelOf(discord, thread).channel.name).toBe('Can we show');
  expect(messageOf(discord, head(discord.posted).id).content).toStartWith(`🤖: ${ANSWER_REPLY}`);
  expect(await run(() => current.watch.store.titles.pending())).toEqual([]);
  const { key } = await followUp(live, 'Does it include reading time?');
  expect(await current.reply(key, '- It includes reading time.')).toHaveProperty('posted');
  expect(discord.posted).toHaveLength(2);
}, 60_000);

type LiveWatch = Awaited<ReturnType<typeof watching>>;
const resolving = '🤖: Marked as done. Resolving conversation…';
const removed = 'archived and deleted the thread and its original channel message';
const settleTurn = async (live: LiveWatch) => {
  const before = stepRecords(live.folder, 'Check work').length;
  // The platform only requeues a finished item on a listing strictly newer than its outcome.
  await Bun.sleep(2);
  await live.watch.settle();
  await until('the settlement check', () => stepRecords(live.folder, 'Check work').length > before);
  await idle(live.watch, 'Settle plan');
};
const pendingSignals = (live: LiveWatch) => run(() => live.watch.store.settlements.pending());
/** One turn for the notice, one for deletion and at most three for Discord to reflect the deletion. */
const settleAll = async (live: LiveWatch) => {
  const pending = await pendingSignals(live);
  for (let turn = 0; turn < pending.length * 5; turn++) {
    if ((await run(() => live.watch.store.settlements.pending(Option.some(live.now())))).length === 0) live.advance(5);
    await settleTurn(live);
    if ((await pendingSignals(live)).length === 0) return;
  }
  expect(await pendingSignals(live)).toEqual([]);
};
const restart = async (discord: FakeDiscord, live: LiveWatch) => {
  open.splice(open.indexOf(live.watch), 1);
  await live.watch.stop();
  return watching(discord, new FakeJev(), live.folder, live.now);
};
const signals = (folder: string) => rows<{ said: string; outcome: Nullable<string>; settled: number }>(folder, 'SELECT said, outcome, settled FROM comment_settle_signals ORDER BY rowid');

test.each(['✅ on the Done', '✅ on the first post', 'COMPLETE'] as const)("a human's %s shows one notice before removing the thread and only its original message", async (given) => {
  const { discord, current, thread, plan, approval } = await approvedThread();
  // The archive response and subsequent read of the same thread on Discord.
  discord.archiveTimes = { patch: '2026-12-18T16:40:40.027134+00:00', get: '2026-12-18T16:40:40.027000+00:00' };
  const neighbour = discord.say({ text: 'Another message in the watched channel.' });
  expect(await current.reply(approval, completion('I showed elapsed time.'))).toHaveProperty('posted');
  const done = lastOf(discord.posted).id;
  // A bot's ✅ or COMPLETE, another's or the watch's own, is no signal.
  discord.react({ message: done, emoji: '✅', by: OTHER_BOT });
  messageOf(discord, done).bot_reactions.add('✅');
  discord.say({ by: OTHER_BOT, channel: thread, text: 'clanker COMPLETE' });
  await current.find();
  await settleAll(current);
  expect(signals(current.folder)).toEqual([]);
  messageOf(discord, done).bot_reactions.clear();
  const original = messageOf(discord, thread);
  const start = discord.requests.length;
  const posts = [plan, done, thread].map((id) => messageOf(discord, id));
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  const woken = current.told.woken.length;
  if (given === '✅ on the Done') discord.react({ message: done, emoji: '✅', by: SAM });
  if (given === '✅ on the first post') discord.react({ message: thread, emoji: '✅', by: SAM });
  if (given === 'COMPLETE') discord.say({ channel: thread, by: SAM, text: 'CLANKER COMPLETE, thanks' });
  await current.find();
  await settleTurn(current);
  expect(discord.messagesIn(thread).at(-1)).toMatchObject({ author: { id: BOT.id }, content: resolving, mentions: [] });
  expect(lastOf(discord.posted).body).toMatchObject({ content: resolving, allowed_mentions: { parse: [] } });
  current.advance(4);
  expect(await run(() => current.watch.store.settlements.pending(Option.some(current.now())))).toEqual([]);
  await current.watch.settle();
  await idle(current.watch, 'Settle plan');
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  expect(discord.messagesIn(CHANNEL.id)).toContain(original);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['POST']);
  current.advance(1);
  await settleTurn(current);
  expect(signals(current.folder)).toEqual([{ said: given === 'COMPLETE' ? 'clanker COMPLETE' : given, outcome: removed, settled: 1 }]);
  expect(discord.channels.has(thread)).toBe(false);
  expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
  expect(messageOf(discord, neighbour).content).toBe('Another message in the watched channel.');
  // A COMPLETE is the watch's: no agent is asked to answer it.
  expect(current.told.woken).toHaveLength(woken);
  const writes = discord.requests.slice(start).filter((r) => r.method !== 'GET');
  expect(writes.map((r) => r.method + ' ' + decodeURIComponent(new URL(r.url).pathname))).toEqual([
    `POST /api/v10/channels/${thread}/messages`,
    `PATCH /api/v10/channels/${thread}`,
    `DELETE /api/v10/channels/${thread}`,
    `DELETE /api/v10/channels/${CHANNEL.id}/messages/${thread}`,
  ]);
  expect(await itemAt(writes, 1).json()).toEqual({ archived: true });
  expect(posts.map((m) => m.bot_reactions.has('✅'))).toEqual([false, false, false]);
}, 60_000);

const deleting = (thread: string) => (request: Request) =>
  request.method === 'DELETE' && new URL(request.url).pathname === `/api/v10/channels/${thread}`;
const deletingStarter = (thread: string) => (request: Request) =>
  request.method === 'DELETE' && new URL(request.url).pathname === `/api/v10/channels/${CHANNEL.id}/messages/${thread}`;
const missingPermissions = { answer: () => Response.json({ message: 'Missing Permissions', code: 50013 }, { status: 403 }) };
const rateLimited = { answer: () => Response.json({ message: 'Slow down' }, { status: 429, headers: { 'retry-after': '0' } }) };
const afterNotice = async (live: LiveWatch) => {
  await settleTurn(live);
  expect(await pendingSignals(live)).toHaveLength(1);
  live.advance(5);
  await settleTurn(live);
};

const readyToSettle = async () => {
  const { discord, current, thread, approval } = await approvedThread();
  await current.reply(approval, completion('I showed elapsed time.'));
  const done = lastOf(discord.posted).id;
  discord.react({ message: done, emoji: '✅', by: SAM });
  await current.find();
  return { discord, current, thread, done };
};

test('after an unconfirmed archive leaves a signal open, a later COMPLETE on the reopened thread removes it', async () => {
  const { discord, current, thread } = await readyToSettle();
  discord.archiveTimes = { ...discord.archiveTimes, get: '2026-12-15T10:00:03.001000+00:00' };
  await afterNotice(current);
  const metadata = channelOf(discord, thread).channel.thread_metadata;
  expect(metadata.archived).toBeTrue();
  expect(signals(current.folder)).toEqual([{ said: '✅ on the Done', outcome: expect.stringMatching(/^left open:/), settled: 0 }]);
  const start = discord.requests.length;
  metadata.archived = false;
  metadata.archive_timestamp = '2026-12-15T10:00:09Z';
  discord.archiveTimes = { patch: '2026-12-15T10:00:16.000134+00:00', get: '2026-12-15T10:00:16.000000+00:00' };
  const command = discord.say({ channel: thread, by: SAM, text: 'clanker COMPLETE' });
  messageOf(discord, command).timestamp = '2026-12-15T10:00:10Z';
  current.advance(3);
  const restarted = await restart(discord, current);
  expect(await pendingSignals(restarted)).toHaveLength(1);
  await settleAll(restarted);
  expect(signals(current.folder).map(s => [s.said, s.settled])).toEqual([['✅ on the Done', 0], ['clanker COMPLETE', 1]]);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['PATCH', 'DELETE', 'DELETE']);
  expect(discord.channels.has(thread)).toBeFalse();
  expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
}, 60_000);

test('a COMPLETE and checks given while the watch was stopped remove the thread once after a restart', async () => {
  const { discord, current, thread, approval } = await approvedThread();
  expect(await current.reply(approval, completion('I showed elapsed time.'))).toHaveProperty('posted');
  const done = lastOf(discord.posted).id;
  open.splice(open.indexOf(current.watch), 1);
  await current.watch.stop();
  discord.say({ channel: thread, by: SAM, text: 'clanker COMPLETE' });
  for (const message of [thread, done]) discord.react({ message, emoji: '✅', by: SAM });
  const restarted = await watching(discord, new FakeJev(), current.folder, current.now);
  await restarted.find();
  await settleAll(restarted);
  const kept = signals(current.folder);
  expect(kept.map(s => s.said).sort()).toEqual(['clanker COMPLETE', '✅ on the Done', '✅ on the first post']);
  expect(kept.filter(s => s.settled === 1).map(s => s.outcome)).toEqual([removed]);
  expect(kept.filter(s => s.settled === 0).every(s => Option.exists(Option.fromNullOr(s.outcome), (o) => o.startsWith('already settled: ')))).toBeTrue();
  expect(discord.requests.filter(deleting(thread))).toHaveLength(1);
  expect(discord.channels.has(thread)).toBeFalse();
  expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
}, 60_000);

test.each(['its owner changed', 'its original channel message was removed'])('a COMPLETE cannot delete a thread after %s', async (scenario) => {
  const { discord, current, thread, approval } = await approvedThread();
  expect(await current.reply(approval, completion('I showed elapsed time.'))).toHaveProperty('posted');
  if (scenario === 'its owner changed') channelOf(discord, thread).channel.owner_id = SAM.id;
  if (scenario === 'its original channel message was removed') {
    const parent = channelOf(discord, CHANNEL.id);
    const at = parent.messages.findIndex(m => m.id === thread);
    expect(at).toBeGreaterThanOrEqual(0);
    parent.messages.splice(at, 1);
  }
  const start = discord.requests.length;
  discord.say({ channel: thread, by: JO, text: 'clanker COMPLETE' });
  await current.find();
  await settleAll(current);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET')).toEqual([]);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBeFalse();
  expect(signals(current.folder).some(s => s.settled === 1)).toBeFalse();
}, 60_000);

test.each(['restart', 'lost notice response', 'competing signals'])('a single notice survives %s before cleanup', async (scenario) => {
  const { discord, current, thread, done } = await readyToSettle();
  const start = discord.requests.length;
  if (scenario === 'lost notice response') discord.faults.push({ on: r => r.method === 'POST' && r.url.endsWith(`/channels/${thread}/messages`), does: 'lost' });
  if (scenario === 'competing signals') {
    discord.react({ message: done, emoji: '✅', by: JO });
    await current.find();
    expect(await pendingSignals(current)).toHaveLength(2);
  }
  await settleTurn(current);
  expect(lastOf(discord.messagesIn(thread)).content).toBe(resolving);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  const restarted = await restart(discord, current);
  // Until then the thread may not show a post whose answer was lost.
  if (scenario === 'lost notice response') restarted.advance(61);
  if (scenario !== 'restart') await settleTurn(restarted);
  expect(await pendingSignals(restarted)).toHaveLength(1);
  expect(await run(() => restarted.watch.store.settlements.pending(Option.some(restarted.now())))).toEqual([]);
  expect(discord.messagesIn(thread).filter(m => m.content === resolving)).toHaveLength(1);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
  restarted.advance(5);
  await settleTurn(restarted);
  await restarted.find();
  await restarted.watch.settle();
  await idle(restarted.watch, 'Settle plan');
  expect(await pendingSignals(restarted)).toEqual([]);
  expect(signals(current.folder).filter(s => s.settled === 1)).toEqual([{ said: '✅ on the Done', outcome: removed, settled: 1 }]);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['POST', 'PATCH', 'DELETE', 'DELETE']);
  expect(discord.channels.has(thread)).toBe(false);
  expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
}, 60_000);

test('a refused notice leaves the thread and original message intact', async () => {
  const { discord, current, thread } = await readyToSettle();
  const start = discord.requests.length;
  discord.faults.push({ on: r => r.method === 'POST' && r.url.endsWith(`/channels/${thread}/messages`), does: missingPermissions });
  await settleAll(current);
  expect(head(signals(current.folder))).toMatchObject({ settled: 0, outcome: 'left open: the settlement notice could not be confirmed' });
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['POST']);
  expect(discord.messagesIn(thread).some(m => m.content === resolving)).toBe(false);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
}, 60_000);

test.each(['id', 'channel', 'author', 'bot', 'type', 'content', 'edit time', 'attachment'])('when the original message changes its %s the watch says it is resolving and removes nothing', async (change) => {
  const { discord, current, thread } = await readyToSettle();
  const start = discord.requests.length;
  const starter = messageOf(discord, thread);
  if (change === 'id') discord.faults.push({
    on: r => r.method === 'GET' && r.url.endsWith(`/channels/${CHANNEL.id}/messages/${thread}`) && Option.contains(Option.map(EffectArray.last(discord.messagesIn(thread)), (m) => m.content), resolving),
    does: { answer: () => Response.json({ ...starter, id: '123' }) },
  });
  if (change === 'channel') starter.channel_id = '123';
  if (change === 'author') starter.author = SAM;
  if (change === 'bot') starter.author = OTHER_BOT;
  if (change === 'type') starter.type = THREAD_CREATED;
  if (change === 'content') starter.content += ' I have a new request.';
  if (change === 'edit time') starter.edited_timestamp = '2026-12-15T10:01:00Z';
  if (change === 'attachment') starter.attachments = [{ id: '123', filename: 'other.txt' }];
  await settleAll(current);
  expect(head(signals(current.folder)).settled).toBe(0);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['POST']);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  expect(discord.messagesIn(CHANNEL.id)).toContain(starter);
}, 60_000);

test.each(['feedback', 'approval withdrawn', 'reopened', 'edited starter', 'removed notice', 'changed notice', 'thread vanished'])('a change during the notice prevents cleanup (%s)', async (change) => {
  const { discord, current, thread, done } = await readyToSettle();
  await settleTurn(current);
  const notice = lastOf(discord.messagesIn(thread));
  expect(notice.content).toBe(resolving);
  const start = discord.requests.length;
  if (change === 'feedback') discord.say({ channel: thread, text: `<@${BOT.id}> Wait, I have a question.` });
  if (change === 'approval withdrawn') reactionsOf(discord, done).clear();
  if (change === 'reopened') channelOf(discord, thread).channel.thread_metadata.archive_timestamp = '2026-12-15T10:00:04Z';
  if (change === 'edited starter') messageOf(discord, thread).content += ' Please keep this.';
  if (change === 'removed notice') channelOf(discord, thread).messages.pop();
  if (change === 'changed notice') notice.content = 'A different reply.';
  if (change === 'thread vanished') discord.channels.delete(thread);
  await settleAll(current);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET')).toEqual([]);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
  if (change !== 'thread vanished') expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
}, 60_000);

test.each([
  { name: 'the next millisecond', patch: '2026-12-18T16:40:40.027999+00:00', get: '2026-12-18T16:40:40.028000+00:00' },
  { name: 'malformed PATCH time', patch: 'invalid', get: '2026-12-18T16:40:40.027000+00:00' },
  { name: 'malformed GET time', patch: '2026-12-18T16:40:40.027134+00:00', get: 'invalid' },
  { name: 'impossible calendar date', patch: '2026-02-30T16:40:40.027134+00:00', get: '2026-03-02T16:40:40.027000+00:00' },
])('an unconfirmed archive prevents both deletions ($name)', async ({ patch, get }) => {
  const { discord, current, thread } = await readyToSettle();
  discord.archiveTimes = { patch, get };
  const start = discord.requests.length;
  await settleAll(current);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['POST', 'PATCH']);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(true);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
  expect(head(signals(current.folder)).settled).toBe(0);
}, 60_000);

test.each(['reply', 'feedback', 'new Done', 'reopen', 'rearchive', 'lock', 'owner', 'parent', 'type', 'identity', 'removed signal', 'edited starter'])('a change after archive prevents deletion (%s)', async (change) => {
  const { discord, current, thread, done } = await readyToSettle();
  const { channel } = channelOf(discord, thread);
  let changed = false;
  discord.faults.push({ on: () => {
    if (!changed && channel.thread_metadata.archived) {
      changed = true;
      if (change === 'reply') discord.say({ channel: thread, text: 'Wait!' });
      if (change === 'feedback') discord.say({ channel: thread, text: '@clanker please wait.' });
      if (change === 'new Done') discord.say({ channel: thread, by: BOT_AUTHOR, text: messageOf(discord, done).content });
      if (change === 'removed signal') reactionsOf(discord, done).clear();
      if (change === 'edited starter') messageOf(discord, thread).content += ' Keep this.';
      if (change === 'reopen') channel.thread_metadata.archived = false;
      if (change === 'rearchive') channel.thread_metadata.archive_timestamp = '2026-12-15T11:00:00Z';
      if (change === 'lock') channel.thread_metadata.locked = true;
      if (change === 'owner') channel.owner_id = SAM.id;
      if (change === 'parent') channel.parent_id = '123';
      if (change === 'type') channel.type = 0;
      if (change === 'identity') channel.id = CHANNEL.id;
    }
    return false;
  }, does: 'unreachable' });
  await settleAll(current);
  expect(changed).toBe(true);
  expect(discord.channels.has(thread)).toBe(true);
  expect(discord.requests.some(deleting(thread))).toBe(false);
  expect(discord.requests.some(deletingStarter(thread))).toBe(false);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
  expect(Option.getOrElse(Option.fromNullOr(head(signals(current.folder)).outcome), () => '')).not.toContain('and deleted');
}, 60_000);

test.each([
  { missing: 'Manage Threads', bits: DISCORD_PERMISSION.MANAGE_THREADS },
  { missing: 'Manage Messages', bits: DISCORD_PERMISSION.MANAGE_MESSAGES },
  { missing: 'Manage Threads and Manage Messages', bits: DISCORD_PERMISSION.MANAGE_THREADS | DISCORD_PERMISSION.MANAGE_MESSAGES },
])('without $missing the thread says once which permission is missing and how to give it, and stays open', async ({ missing, bits }) => {
  const { discord, current, thread, done } = await readyToSettle();
  const granted = discord.permissions;
  without(discord, bits);
  const start = discord.requests.length;
  discord.react({ message: done, emoji: '✅', by: JO });
  await current.find();
  await settleAll(current);
  const permission = `the ${missing} permission${missing.includes(' and ') ? 's' : ''} in <#${CHANNEL.id}>`;
  const leftOpen = { said: '✅ on the Done', outcome: `left open: I need ${permission}`, settled: 0 };
  expect(signals(current.folder)).toEqual([leftOpen, leftOpen]);
  expect(itemAt(discord.messagesIn(thread), -2).content).toBe(resolving);
  expect(discord.messagesIn(thread).at(-1)).toMatchObject({ author: { id: BOT.id }, mentions: [], content:
    `🤖: I can’t resolve this conversation, so I left it open. I need ${permission}. To grant it, hover over <#${CHANNEL.id}> in the channel list, click its cog icon, open Permissions, add this bot and allow ${missing}. Then reply “clanker COMPLETE” here.` });
  discord.permissions = granted;
  const restarted = await restart(discord, current);
  await settleAll(restarted);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['POST', 'POST']);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
  restarted.advance(1);
  discord.say({ channel: thread, by: SAM, text: 'clanker COMPLETE' });
  await restarted.find();
  await settleAll(restarted);
  expect(discord.channels.has(thread)).toBe(false);
  expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
}, 60_000);

test('a thread whose deletion was refused stays archived and is not tried again until it is reopened with a new post, which has it removed', async () => {
  const { discord, current, thread, done } = await readyToSettle();
  discord.react({ message: done, emoji: '✅', by: JO });
  discord.faults.push({ on: deleting(thread), does: missingPermissions });
  await current.find();
  await settleAll(current);
  expect(signals(current.folder)).toHaveLength(2);
  expect(signals(current.folder).filter((s) => s.settled)).toEqual([
    { said: '✅ on the Done', outcome: expect.stringMatching(/archived.*403.*Missing Permissions/), settled: 1 },
  ]);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(true);
  const restarted = await restart(discord, current);
  await settleAll(restarted);
  expect(discord.requests.filter(deleting(thread))).toHaveLength(1);
  // Its discussion is settled, so once it is open again it is settled again, for whatever it holds by then.
  channelOf(discord, thread).channel.thread_metadata.archived = false;
  const next = discord.say({ channel: thread, by: BOT_AUTHOR, text: messageOf(discord, done).content });
  messageOf(discord, next).timestamp = '2026-12-15T10:01:00Z';
  discord.react({ message: next, emoji: '✅', by: ALEX });
  await restarted.find();
  await settleAll(restarted);
  expect(signals(current.folder).filter((s) => s.settled)).toEqual([{ said: '✅ on the Done', outcome: removed, settled: 1 }]);
  expect(Option.getOrThrow(Option.fromNullOr(lastOf(signals(current.folder)).outcome))).toStartWith('already settled:');
  expect(discord.posted.filter(({ body }) => JSON.stringify(body).includes(resolving))).toHaveLength(1);
  expect(discord.channels.has(thread)).toBe(false);
  expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
}, 60_000);

test('a legacy signal cannot delete a thread, and a newer Done invalidates a pending signal', async () => {
  const { discord, current, thread, done } = await readyToSettle();
  const pending = await run(() => current.watch.store.settlements.pending());
  const kept = Option.getOrThrow(await run(() => current.watch.store.settlements.get(head(pending))));
  const start = discord.requests.length;
  const legacy = { channel: thread, thread, message: done };
  const archiveTimestamp = channelOf(discord, thread).channel.thread_metadata.archive_timestamp;
  const snapshot = { parent: CHANNEL.id, last: done, archiveTimestamp, archived: false };
  for (const old of [legacy, { ...legacy, settlement: snapshot }]) {
    expect(await run(() => current.source.settle({ ...kept, ref: JSON.stringify(old) }))).toHaveProperty('open');
  }
  discord.say({ channel: thread, by: BOT_AUTHOR, text: messageOf(discord, done).content });
  await settleAll(current);
  expect(head(signals(current.folder)).settled).toBe(0);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['POST']);
  expect(discord.channels.has(thread)).toBe(true);
}, 60_000);

test('a thread whose notice an earlier release posted is removed with no second notice', async () => {
  const { discord, current, thread } = await readyToSettle();
  const key = head(await pendingSignals(current));
  const signal = Option.getOrThrow(await run(() => current.watch.store.settlements.get(key)));
  const ref = JSON.parse(signal.ref);
  ref.settlement.cleanup.stage = 'notifying';
  expect(await run(() => current.watch.store.settlements.advance({ signal, ref: JSON.stringify(ref), outcome: 'posting the settlement notice', resumeAt: Option.none() }))).toBeTrue();
  discord.say({ channel: thread, by: BOT_AUTHOR, text: 'Marked as done. Resolving conversation…' });
  const start = discord.requests.length;
  const restarted = await restart(discord, current);
  await settleAll(restarted);
  expect(signals(current.folder)).toEqual([{ said: '✅ on the Done', outcome: removed, settled: 1 }]);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(['PATCH', 'DELETE', 'DELETE']);
}, 60_000);

test('a pending archive saved before starter verification cannot delete anything after an upgrade', async () => {
  const { discord, current, thread, done } = await readyToSettle();
  const keys = await pendingSignals(current);
  const signal = Option.getOrThrow(await run(() => current.watch.store.settlements.get(head(keys))));
  const metadata = channelOf(discord, thread).channel.thread_metadata;
  metadata.archived = true;
  const ref = JSON.stringify({ channel: thread, thread, message: done,
    settlement: { parent: CHANNEL.id, last: done, archiveTimestamp: metadata.archive_timestamp, archived: true } });
  expect(await run(() => current.watch.store.settlements.advance({ signal, ref, outcome: 'archived the thread, deletion pending', resumeAt: Option.none() }))).toBeTrue();
  const start = discord.requests.length;
  const restarted = await restart(discord, current);
  await settleAll(restarted);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET')).toEqual([]);
  expect(discord.channels.has(thread)).toBe(true);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
}, 60_000);

test.each(['retry', 'lost', 'reopened', 'rearchived', 'other owner', 'new reply', 'thread hidden'])('a delete retry rechecks only the confirmed archive after restart (%s)', async (scenario) => {
  const { discord, current, thread } = await readyToSettle();
  discord.faults.push({ on: deleting(thread), does: scenario === 'lost' ? 'lost' : rateLimited });
  await afterNotice(current);
  expect(discord.requests.filter(deleting(thread))).toHaveLength(1);
  expect(discord.requests.filter(deletingStarter(thread))).toHaveLength(0);
  expect(await run(() => current.watch.store.settlements.pending())).toHaveLength(1);
  open.splice(open.indexOf(current.watch), 1);
  await current.watch.stop();
  if (scenario === 'reopened') channelOf(discord, thread).channel.thread_metadata.archived = false;
  if (scenario === 'rearchived') channelOf(discord, thread).channel.thread_metadata.archive_timestamp = '2026-12-15T10:00:03.001000+00:00';
  if (scenario === 'new reply') discord.say({ channel: thread, text: 'Please keep this conversation.' });
  if (scenario === 'other owner') channelOf(discord, thread).channel.owner_id = SAM.id;
  const restarted = await watching(discord, new FakeJev(), current.folder, current.now);
  if (scenario === 'thread hidden') discord.faults.push({
    on: r => r.method === 'GET' && r.url.endsWith(`/channels/${thread}`),
    does: { answer: () => Response.json({ code: 10003, message: 'Unknown Channel' }, { status: 404 }) },
  });
  const before = restarted.now();
  await settleAll(restarted);
  if (scenario === 'thread hidden') {
    expect(restarted.now() - before).toBe(15);
    expect(head(signals(current.folder)).outcome).toContain('the thread still appears attached');
  }
  expect(discord.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
  expect(discord.requests.filter(deleting(thread))).toHaveLength(scenario === 'retry' ? 2 : 1);
  expect(discord.channels.has(thread)).toBe(!['lost', 'retry'].includes(scenario));
  if (scenario === 'lost' || scenario === 'retry') {
    expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
    expect(discord.requests.filter(deletingStarter(thread))).toHaveLength(1);
    expect(head(signals(current.folder)).settled).toBe(1);
  } else {
    expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
    expect(discord.requests.filter(deletingStarter(thread))).toHaveLength(0);
  }
}, 60_000);

test.each(['stale thread', 'stale starter flag', 'replacement thread'])('the watch rechecks deletion without repeating it after a %s', async (scenario) => {
  const { discord, current, thread } = await readyToSettle();
  const original = channelOf(discord, thread);
  const starter = messageOf(discord, thread);
  const start = discord.requests.length;
  // Only the first read after a successful thread DELETE still shows the previous association.
  discord.faults.push(scenario === 'stale thread' ? {
    on: r => !discord.channels.has(thread) && r.method === 'GET' && r.url.endsWith(`/channels/${thread}`),
    does: { answer: () => Response.json({ ...original.channel, last_message_id: lastOf(original.messages).id }) },
  } : {
    on: r => !discord.channels.has(thread) && r.method === 'GET' && r.url.endsWith(`/channels/${CHANNEL.id}/messages/${thread}`),
    does: { answer: () => Response.json({ ...starter, flags: 1 << 5 }) },
  });
  await afterNotice(current);
  expect(discord.channels.has(thread)).toBe(false);
  expect(discord.message(thread)).toBe(starter);
  expect(await pendingSignals(current)).toHaveLength(1);
  expect(discord.requests.filter(deletingStarter(thread))).toHaveLength(0);
  if (scenario === 'replacement thread') {
    discord.channels.set(thread, { channel: { ...original.channel, thread_metadata: {
      ...original.channel.thread_metadata, archived: false, archive_timestamp: '2026-12-15T10:00:09Z',
    } }, messages: [] });
    discord.say({ channel: thread, text: 'A new discussion on this message.' });
  }
  current.advance(4);
  expect(await run(() => current.watch.store.settlements.pending(Option.some(current.now())))).toEqual([]);
  current.advance(1);
  await settleTurn(current);
  expect(await pendingSignals(current)).toEqual([]);
  expect(discord.requests.slice(start).filter(r => r.method !== 'GET').map(r => r.method)).toEqual(
    scenario === 'replacement thread' ? ['POST', 'PATCH', 'DELETE'] : ['POST', 'PATCH', 'DELETE', 'DELETE']);
  expect(discord.requests.filter(deleting(thread))).toHaveLength(1);
  if (scenario === 'replacement thread') {
    expect(lastOf(discord.messagesIn(thread)).content).toBe('A new discussion on this message.');
    expect(discord.message(thread)).toBe(starter);
    expect(head(signals(current.folder)).outcome).not.toBe(removed);
  } else {
    expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
    expect(head(signals(current.folder)).outcome).toBe(removed);
  }
}, 60_000);

test.each(['rate limited', 'lost response', 'refused', 'edited before retry', 'permission revoked'])('after thread deletion only the original message can be retried (%s)', async (scenario) => {
  const { discord, current, thread } = await readyToSettle();
  const neighbour = discord.say({ text: 'Keep this other message.' });
  const start = discord.requests.length;
  discord.faults.push({ on: deletingStarter(thread), does: scenario === 'lost response' ? 'lost' : scenario === 'refused' ? missingPermissions : rateLimited });
  await afterNotice(current);
  expect(discord.channels.has(thread)).toBe(false);
  expect(discord.requests.filter(deletingStarter(thread))).toHaveLength(1);
  expect(Option.isNone(Option.fromUndefinedOr(discord.message(thread)))).toBe(scenario === 'lost response');
  expect(await pendingSignals(current)).toHaveLength(scenario === 'refused' ? 0 : 1);
  if (scenario === 'refused') expect(head(signals(current.folder)).outcome).toContain('403');
  if (scenario === 'edited before retry') messageOf(discord, thread).content += ' Do not remove this.';
  if (scenario === 'permission revoked') without(discord, DISCORD_PERMISSION.MANAGE_MESSAGES);
  const restarted = await restart(discord, current);
  await settleAll(restarted);
  expect(discord.requests.slice(start).filter(r => r.method === 'POST' || r.method === 'PATCH').map(r => r.method)).toEqual(['POST', 'PATCH']);
  expect(discord.requests.filter(deleting(thread))).toHaveLength(1);
  expect(discord.requests.filter(deletingStarter(thread))).toHaveLength(scenario === 'rate limited' ? 2 : 1);
  if (scenario === 'rate limited' || scenario === 'lost response') {
    expect(Option.fromUndefinedOr(discord.message(thread))).toEqual(Option.none());
    expect(head(signals(current.folder)).settled).toBe(1);
  } else {
    expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
    expect(head(signals(current.folder)).outcome).not.toBe(removed);
  }
  expect(messageOf(discord, neighbour).content).toBe('Keep this other message.');
}, 60_000);

test('a refused archive is recorded once, and a lost one is found closed after a restart, settling the thread once', async () => {
  const { discord, current, thread, approval } = await approvedThread();
  await current.reply(approval, completion('I showed elapsed time.'));
  const done = lastOf(discord.posted).id;
  const folder = current.folder;
  const closing = (r: Request) => r.method === 'PATCH';
  discord.faults.push({ on: closing, does: missingPermissions });
  discord.react({ message: done, emoji: '✅', by: SAM });
  await current.find();
  await settleAll(current);
  expect(signals(folder)).toEqual([{ said: '✅ on the Done', outcome: expect.stringMatching(/^not settled: /), settled: 0 }]);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  discord.faults.push({ on: closing, does: 'lost' });
  discord.say({ channel: thread, by: ALEX, text: 'clanker COMPLETE' });
  await current.find();
  await afterNotice(current);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(true);
  expect(await run(() => current.watch.store.settlements.pending())).toHaveLength(1);
  const restarted = await restart(discord, current);
  await settleAll(restarted);
  expect(signals(folder).map((r) => ({ said: r.said, settled: r.settled }))).toEqual([
    { said: '✅ on the Done', settled: 0 }, { said: 'clanker COMPLETE', settled: 1 },
  ]);
  expect(itemAt(signals(folder), 1).outcome).toBe('the thread was closed already');
  expect(discord.requests.filter(deleting(thread))).toHaveLength(0);
  expect(discord.requests.filter(deletingStarter(thread))).toHaveLength(0);
  expect(messageOf(discord, thread).author.id).toBe(ALEX.id);
  expect(discord.requests.filter(closing)).toHaveLength(2);
}, 90_000);

test('a follow-up during a rate-limited archive keeps the thread open, including after a restart', async () => {
  const { discord, current, thread, approval } = await approvedThread();
  await current.reply(approval, completion('I showed elapsed time.'));
  const done = lastOf(discord.posted).id;
  const closing = (r: Request) => r.method === 'PATCH';
  discord.faults.push({ on: closing, does: { answer: () => {
    discord.say({ channel: thread, text: `<@${BOT.id}> Wait, I have a new request.` });
    return Response.json({ message: 'Slow down' }, { status: 429, headers: { 'retry-after': '0' } });
  } } });
  discord.react({ message: done, emoji: '✅', by: SAM });
  await current.find();
  await afterNotice(current);
  expect(lastOf(stepRecords(current.folder, 'Settle')).reason).toContain('429');
  const restarted = await restart(discord, current);
  await settleAll(restarted);
  expect(signals(restarted.folder)).toEqual([{ said: '✅ on the Done', outcome: 'left open: the thread changed while it was checked', settled: 0 }]);
  expect(discord.requests.filter(closing)).toHaveLength(1);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
}, 60_000);

test('a ✅ on a later Done removes the thread while an earlier approved plan is unfinished', async () => {
  const { discord, current, thread } = await approvedThread();
  const next = discord.say({ by: BOT_AUTHOR, channel: thread, text: '🤖: **Plan**\n- I will show the unit.' });
  discord.react({ message: next, emoji: '👍', by: ALEX });
  await current.find();
  const other = commentKey({ channel: thread, message: `${next}/approved` });
  await until('second approval', () => current.told.keys().includes(other));
  await idle(current.watch, 'Deliver comments');
  const distinct = (text: string) => text.replaceAll('worker-thread', 'other-thread').replaceAll('task-1', 'other-task').replaceAll('run-1', 'other-run');
  expect(await current.reply(other, distinct(workerStatus()))).toHaveProperty('posted');
  expect(await current.reply(other, distinct(completion('I showed the unit.')))).toHaveProperty('posted');
  discord.react({ message: lastOf(discord.posted).id, emoji: '✅', by: SAM });
  await current.find();
  await settleAll(current);
  expect(signals(current.folder)).toEqual([{ said: '✅ on the Done', outcome: removed, settled: 1 }]);
  expect(discord.channels.has(thread)).toBe(false);
}, 60_000);

test.each(['new question', 'other plan', 'new like', 'lowercase complete'])('a ✅ removes the thread with a %s after the Done: nothing holds a signal back', async (change) => {
  const { discord, current, thread, plan, approval } = await approvedThread();
  if (change === 'new like') discord.react({ message: plan, emoji: '👍', by: SAM });
  await current.reply(approval, completion('I showed elapsed time.'));
  const done = lastOf(discord.posted).id;
  if (change === 'new question') discord.say({ channel: thread, text: `<@${BOT.id}> Can you change the date too?` });
  if (change === 'other plan') discord.say({ channel: thread, by: BOT_AUTHOR, text: '🤖: **Plan**\n- I will change the date.' });
  // The words of a command must be capitals: in lower case, with the tag, this is a comment for the agent.
  if (change === 'lowercase complete') discord.say({ channel: thread, text: '@clanker complete' });
  discord.react({ message: done, emoji: '✅', by: SAM });
  await current.find();
  await settleAll(current);
  expect(signals(current.folder)).toEqual([{ said: '✅ on the Done', outcome: removed, settled: 1 }]);
  expect(discord.channels.has(thread)).toBe(false);
}, 60_000);

test.each(['locked', 'newest changed', 'reopened', 'missing time'])('a ✅ keeps the thread open for %s', async (change) => {
  const { discord, current, thread, approval } = await approvedThread();
  await current.reply(approval, completion('I showed elapsed time.'));
  const done = lastOf(discord.posted).id;
  const metadata = channelOf(discord, thread).channel.thread_metadata;
  if (change === 'locked') metadata.locked = true;
  if (change === 'missing time') delete messageOf(discord, done).timestamp;
  if (change === 'reopened') metadata.archive_timestamp = '2099-01-01T00:00:00Z';
  discord.react({ message: done, emoji: '✅', by: SAM });
  await current.find();
  if (change === 'newest changed') {
    let checkedHistory = false;
    discord.faults.push({ on: (request) => {
      if (request.url.includes(`/${thread}/messages?after=`)) checkedHistory = true;
      if (checkedHistory && request.url.endsWith('/channels/' + thread) && request.method === 'GET') {
        discord.say({ channel: thread, text: 'Wait, I have a follow-up.' });
        checkedHistory = false;
      }
      return false;
    }, does: 'unreachable' });
  }
  await settleAll(current);
  expect(signals(current.folder)).toEqual([{ said: '✅ on the Done', outcome: expect.stringMatching(/^left open: /), settled: 0 }]);
  expect(metadata.archived).toBe(false);
  // The workflow says so before the thread is checked, except in a locked thread, which it leaves as it is.
  expect(discord.messagesIn(thread).some(m => m.content === resolving)).toBe(change !== 'locked');
  expect(discord.requests.some((r) => r.method === 'PATCH')).toBe(false);
}, 60_000);

test('people talking in the thread after the Done, without the tag or a ping, leave nothing open: a ✅ closes it', async () => {
  const { discord, current, thread, approval } = await approvedThread();
  await current.reply(approval, completion('I showed elapsed time.'));
  const done = lastOf(discord.posted).id;
  const woken = current.told.woken.length;
  discord.say({ channel: thread, by: SAM, text: 'Looks good to me, Alex.' });
  discord.say({ channel: thread, text: 'Thanks Sam.', replyTo: done, ping: false });
  discord.react({ message: done, emoji: '✅', by: SAM });
  await current.find();
  await settleAll(current);
  expect(current.told.woken).toHaveLength(woken);
  expect(signals(current.folder)).toEqual([{ said: '✅ on the Done', outcome: removed, settled: 1 }]);
  expect(discord.channels.has(thread)).toBe(false);
}, 60_000);

test('three different people request, approve a linked revision and settle the work, with only one start across retries', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const jev = new FakeJev();
  const first = await watching(discord, jev);
  const thread = discord.say({ text: `<@${BOT.id}> Show elapsed time.` });
  await first.find();
  const key = commentKey({ channel: CHANNEL.id, message: thread });
  const plan = '**Plan**\n- I will report elapsed time.';
  const posted = await first.reply(key, plan);
  if (!('posted' in posted)) throw new Error('plan missing');
  const planId = head(discord.posted).id;
  const revise = async (question: string, proposal: string, heading = '') => {
    const message = discord.say({ channel: thread, text: `<@${BOT.id}> ${question}` });
    await first.find();
    const target = commentKey({ channel: thread, message });
    await until('a follow-up delivery', () => first.told.keys().includes(target));
    expect(lastOf(first.told.woken).message).toContain(posted.posted);
    expect(await first.reply(target, `${heading}- For [this plan](${posted.posted}), ${proposal}`)).toHaveProperty('posted');
    return lastOf(discord.posted).id;
  };
  const addendum = await revise('Which unit?', 'I propose seconds.');
  const example = await revise('Show an example.', 'I would show “3 seconds”.');
  const correction = await revise('Use a suffix.', 'I will show “3s”.', '**Plan**\n');
  await first.find();
  await idle(first.watch, 'Deliver comments');
  first.told.faults.push('lost');
  discord.react({ message: example, emoji: '👍', by: SAM });
  await first.find();
  const approval = commentKey({ channel: thread, message: `${planId}/approved` });
  await until('approval', () => first.told.keys().includes(approval));
  await idle(first.watch, 'Deliver comments');
  const delivery = lastOf(first.told.woken);
  for (const text of [itemAt(plan.split('\n'), 1), 'I propose seconds.', '3 seconds', '3s', 'Claim', 'Verified']) expect(delivery.message).toContain(text);
  expect(delivery.message).toContain('already posted there');
  expect(discord.posted).toHaveLength(5);
  open.splice(open.indexOf(first.watch), 1);
  await first.watch.stop();
  discord.react({ message: correction, emoji: '👍🏽', by: SAM });
  const second = await watching(discord, jev, first.folder);
  await second.watch.deliver();
  await until('retried webhook', () => second.told.posts.length > 0);
  await idle(second.watch, 'Deliver comments');
  expect(second.told.posts).toEqual([delivery]);
  expect(discord.posted).toHaveLength(5);
  const done = completion('I added the suffix.');
  expect(await second.reply(approval, done)).toHaveProperty('refused');
  const claim = await second.reply(approval, workerStatus());
  expect(claim).toHaveProperty('posted');
  expect(await second.reply(approval, workerStatus())).toEqual(claim);
  expect(await second.reply(approval, workerStatus({ run: 'other' }))).toHaveProperty('refused');
  for (const bad of ['- Done.', done.replace('passed.', 'failed.'), done.replace('worker-thread', 'wrong-thread'), workerStatus({ status: 'failed', verified: evidence('I changed it.') }), completion('I changed it.', 2), workerStatus({ status: 'completed', verified: head(evidence('I changed it.').split('\n')) })]) {
    expect(await second.reply(approval, bad)).toHaveProperty('refused');
  }
  expect(await run(() => second.watch.store.isAnswered(approval))).toBe(false);
  expect(rows(first.folder, 'SELECT * FROM comment_completions')).toEqual([]);
  expect(discord.posted).toHaveLength(5);
  jev.fragmentsIn.add('Suffix added.');
  expect(await second.reply(approval, completion('Suffix added.'))).toEqual({ refused: expect.stringContaining('sent back') });
  await second.watch.deliver();
  await until('redraft', () => second.told.woken.length === 2);
  expect(lastOf(second.told.woken).message).toContain('Redraft only the verified bullets');
  expect(lastOf(second.told.woken).message).toContain('Use JSON for worker reports.');
  const result = await second.reply(approval, done);
  if (!('posted' in result)) throw new Error(`the completion was not posted: ${JSON.stringify(result)}`);
  // The same completion again gives its link. Another is refused with that link, never given it as its own.
  expect(await second.reply(approval, done)).toEqual(result);
  expect(await second.reply(approval, completion('I changed the suffix.'))).toEqual({ refused: `this comment already has a reply at ${result.posted}` });
  expect(await run(() => second.watch.store.isAnswered(approval))).toBe(true);
  expect(rows(first.folder, 'SELECT * FROM comment_completions')).toMatchObject([{
    work_id: approval, source: 'discord', ref: JSON.stringify({ channel: thread, message: planId, thread }),
    run_id: 'run-1', post: lastOf(discord.posted).id,
    evidence: 'https://github.com/example/project/actions/runs/123',
  }]);
  for (const message of [planId, addendum]) discord.react({ message, emoji: '👍', by: SAM });
  await second.find();
  expect(rows(first.folder, "SELECT kind FROM comments WHERE kind <> 'comment'")).toEqual([{ kind: 'plan approved' }]);
  expect(discord.posted.slice(4).map(({ id }) => messageOf(discord, id).content)).toEqual([
    '🤖: Plan is approved, working on it...', expect.stringContaining('acceptance tests'),
  ]);
  expect(discord.posted.slice(4).every(({ id }) => Option.contains(refIdOf(messageOf(discord, id)), planId))).toBe(true);
  // The workflow adds no ✅ of its own: the Done closes the thread once someone gives one.
  await settleAll(second);
  expect(channelOf(discord, thread).channel.thread_metadata.archived).toBe(false);
  const proposals = [planId, addendum, example, correction].map((id) => messageOf(discord, id));
  discord.react({ message: lastOf(discord.posted).id, emoji: '✅', by: JO });
  await second.find();
  await settleAll(second);
  for (const update of proposals) expect(update.bot_reactions.has('✅')).toBe(false);
  expect(signals(second.folder)).toEqual([{ said: '✅ on the Done', outcome: removed, settled: 1 }]);
  expect(discord.channels.has(thread)).toBe(false);
}, 90_000);

test('only a confirmed failure resumes the same child once and fences late reports across a restart', async () => {
  const discord = new FakeDiscord();
  const first = await watching(discord);
  const request = discord.say({ text: 'Please change it.' });
  const plan = discord.say({ by: BOT_AUTHOR, replyTo: request, text: '🤖: **Plan**\n- I will change it.' });
  discord.react({ message: plan, emoji: '👍', by: ALEX });
  await first.find();
  await until('approval', () => first.told.woken.length === 1);
  await idle(first.watch, 'Deliver comments');
  const key = head(first.told.keys());
  const claim = await first.reply(key, workerStatus());
  expect(claim).toHaveProperty('posted');
  for (const status of [
    workerStatus({ status: 'waiting', blocked: true }), workerStatus({ status: 'failed', children: true }),
    workerStatus({ status: 'failed', blocked: true }), workerStatus({ status: 'completed', children: true }),
  ]) {
    expect(await first.reply(key, status)).toHaveProperty('waiting');
    expect(await run(() => first.watch.store.toDeliver())).toEqual([]);
  }
  expect(await first.reply(key, workerStatus())).toEqual(claim);
  expect(await first.reply(key, workerStatus({ attempt: 2 }))).toHaveProperty('refused');
  const failed = workerStatus({ status: 'failed' });
  expect(await first.reply(key, failed)).toHaveProperty('waiting');
  expect(await first.reply(key, failed)).toHaveProperty('waiting');
  first.told.faults.push('lost');
  await first.watch.deliver();
  await until('resume', () => first.told.woken.length === 2);
  await idle(first.watch, 'Deliver comments');
  const recovery = itemAt(first.told.woken, 1);
  for (const text of ['owner', 'task-1', 'run-1', 'worker-thread', 't3_thread_send', recovery.id, key]) expect(recovery.message).toContain(text);
  open.splice(open.indexOf(first.watch), 1);
  await first.watch.stop();
  const second = await watching(discord, new FakeJev(), first.folder);
  await second.watch.deliver();
  await until('resume replay', () => second.told.posts.length > 0);
  await idle(second.watch, 'Deliver comments');
  expect(second.told.posts).toEqual([recovery]);
  expect(await second.reply(key, workerStatus({ attempt: 2, thread: 'elsewhere' }))).toHaveProperty('refused');
  expect(await second.reply(key, workerStatus({ attempt: 2 }))).toEqual(claim);
  expect(await second.reply(key, completion('I changed it.'))).toHaveProperty('refused');
  expect(await second.reply(key, failed)).toHaveProperty('refused');
  expect(await second.reply(key, workerStatus({ attempt: 2, status: 'completed' }))).toHaveProperty('waiting');
  expect(rows(first.folder, 'SELECT * FROM comment_completions')).toEqual([]);
  expect(await second.reply(key, completion('I changed it.', 2))).toHaveProperty('posted');
  expect(rows(first.folder, 'SELECT run, state FROM discord_attempts ORDER BY attempt')).toEqual([
    { run: 'run-1', state: 'failed' }, { run: 'run-2', state: 'completed' },
  ]);
  expect(rows(first.folder, 'SELECT run_id FROM comment_completions')).toEqual([{ run_id: 'run-2' }]);
  expect(discord.posted).toHaveLength(2);
}, 60_000);

test("a follow-up's run in the claimed child is the attempt's run, going on or ended; another child's report is not", async () => {
  const { discord, current, approval } = await approvedThread();
  const attempts = () => rows(current.folder, 'SELECT task, thread, run, state FROM discord_attempts');
  const claimed = { task: 'task-1', thread: 'worker-thread', run: 'run-1', state: 'running' };
  // The owning thread sent a correction into the same child, which started run-2 in its thread.
  const ended = workerStatus({ status: 'completed', verified: evidence('I showed elapsed time in seconds.'), later: { run: 'run-2', active: false } });
  for (const report of [
    ended.replace('"threadId":"worker-thread"', '"threadId":"other-thread"'),
    ended.replaceAll('worker-thread', 'other-thread').replaceAll('task-1', 'other-task').replaceAll('"run-', '"other-run-'),
  ]) expect(await current.reply(approval, report)).toHaveProperty('refused');
  expect(attempts()).toEqual([claimed]);
  expect(rows(current.folder, 'SELECT * FROM comment_completions')).toEqual([]);
  // While run-2 goes on, the attempt holds it, and the start message stays the one there is.
  expect(await current.reply(approval, workerStatus({ later: { run: 'run-2', active: true } }))).toHaveProperty('posted');
  expect(attempts()).toEqual([{ ...claimed, run: 'run-2' }]);
  expect(discord.posted).toHaveLength(2);
  expect(await current.reply(approval, ended)).toHaveProperty('posted');
  expect(attempts()).toEqual([{ ...claimed, run: 'run-2', state: 'completed' }]);
  expect(rows(current.folder, 'SELECT run_id, commit_url, evidence FROM comment_completions')).toEqual([{
    run_id: 'run-2', commit_url: `https://github.com/example/project/commit/${'a'.repeat(40)}`,
    evidence: 'https://github.com/example/project/actions/runs/123',
  }]);
  // Once a later run has ended the attempt, a report of the first run is stale, and the receipt keeps the run it verified.
  expect(await current.reply(approval, completion('I showed elapsed time.'))).toHaveProperty('refused');
  expect(await current.reply(approval, workerStatus({ status: 'completed', later: { run: 'run-3', active: false } }))).toHaveProperty('waiting');
  expect(attempts()).toEqual([{ ...claimed, run: 'run-2', state: 'completed' }]);
  expect(rows(current.folder, 'SELECT run_id FROM comment_completions')).toEqual([{ run_id: 'run-2' }]);
}, 60_000);

test('a verified completion sent back to drafting can be replaced by a later run’s, and the receipt names that run', async () => {
  const jev = new FakeJev();
  const { current, approval } = await approvedThread({ jev });
  jev.fragmentsIn.add('Elapsed time shown.');
  const draft = workerStatus({ status: 'completed', verified: evidence('Elapsed time shown.'), later: { run: 'run-2', active: false } });
  expect(await current.reply(approval, draft)).toEqual({ refused: expect.stringContaining('sent back') });
  // Before the redraft, a further correction ran as run-3, and its commit is the one verified.
  const commit = `https://github.com/example/project/commit/${'b'.repeat(40)}`;
  const verified = `- Done in ${commit}. I showed elapsed time in seconds.\n- The [acceptance tests](https://github.com/example/project/actions/runs/456) passed.`;
  expect(await current.reply(approval, workerStatus({ status: 'completed', verified, later: { run: 'run-3', active: false } }))).toHaveProperty('posted');
  expect(rows(current.folder, 'SELECT run_id, commit_url, evidence FROM comment_completions')).toEqual([{
    run_id: 'run-3', commit_url: commit, evidence: 'https://github.com/example/project/actions/runs/456',
  }]);
}, 60_000);

test('a follow-up run that failed is the run its recovery names', async () => {
  const { current, approval } = await approvedThread();
  const before = current.told.woken.length;
  expect(await current.reply(approval, workerStatus({ status: 'failed', later: { run: 'run-2', active: false } }))).toHaveProperty('waiting');
  expect(rows(current.folder, 'SELECT run, state FROM discord_attempts')).toEqual([{ run: 'run-2', state: 'failed' }]);
  await current.watch.deliver();
  await until('the recovery', () => current.told.woken.length > before);
  await idle(current.watch, 'Deliver comments');
  expect(lastOf(current.told.woken).message).toContain('Run run-2 must still be the latest failed run');
}, 60_000);

test.each(['lost', 'unreachable'] as const)('a %s Discord response cannot duplicate the start or verified completion', async (fault) => {
  const discord = new FakeDiscord();
  const jev = new FakeJev();
  const folder = scratch('lost-approval');
  let clock = Date.now() / 1000;
  const now = () => clock;
  let live = await watching(discord, jev, folder, now);
  const question = discord.say({ text: 'Rename it.' });
  const plan = discord.say({ by: BOT_AUTHOR, text: '🤖: **Plan**\n- I will rename it.', replyTo: question });
  const failPost = () => discord.faults.push({ on: request => request.method === 'POST' && request.url.endsWith('/messages'), does: fault });
  const restart = async () => {
    open.splice(open.indexOf(live.watch), 1);
    await live.watch.stop();
    clock += 90;
    live = await watching(discord, jev, folder, now);
  };
  failPost();
  discord.react({ message: plan, by: ALEX, emoji: '👍' });
  await live.find();
  await until('the attempted acknowledgement', () => stepRecords(folder, 'Prepare').length > 0);
  await idle(live.watch, 'Deliver comments');
  expect(live.told.woken).toEqual([]);
  expect(discord.posted).toHaveLength(fault === 'lost' ? 1 : 0);
  expect(rows(folder, 'SELECT * FROM discord_attempts')).toEqual([]);

  await restart();
  await live.watch.deliver();
  await until('the approval', () => live.told.woken.length === 1);
  await idle(live.watch, 'Deliver comments');
  const key = head(live.told.keys());
  expect(discord.posted).toHaveLength(1);
  expect(rows(folder, 'SELECT * FROM discord_attempts')).toEqual([]);
  expect(await live.reply(key, workerStatus())).toHaveProperty('posted');
  expect(discord.posted).toHaveLength(1);

  const text = completion('I renamed it.');
  const handed = await Effect.runPromise(handOver({ store: live.watch.store, sources: [live.source], tag: TAG, now, t3Project: PROJECT })({ key, text: withModel(text) }));
  expect(handed).toHaveProperty('id');
  failPost();
  await live.watch.post();
  await idle(live.watch, 'Post reply');
  expect(discord.posted).toHaveLength(fault === 'lost' ? 2 : 1);
  expect(rows(folder, 'SELECT * FROM comment_completions')).toEqual([]);
  await restart();
  await live.watch.post();
  await until('completion receipt', () => rows(folder, 'SELECT 1 FROM comment_completions').length === 1);
  await idle(live.watch, 'Post reply');
  expect(await live.reply(key, text)).toHaveProperty('posted');
  expect(discord.posted).toHaveLength(2);
  for (const { body } of discord.posted) expect(body).toMatchObject({ flags: 4, enforce_nonce: true, nonce: expect.stringMatching(/^[0-9a-f]{24}$/) });
  expect(rows(folder, 'SELECT post FROM comment_completions')).toEqual([{ post: itemAt(discord.posted, 1).id }]);
  expect(jev.asked).toEqual([evidence('I renamed it.')]);
}, 90_000);

test.each(['cancelled', 'interrupted'])('a %s run cannot be reclaimed or reported as successful', async (status) => {
  const discord = new FakeDiscord();
  const live = await watching(discord);
  const question = discord.say({ text: 'Rename it.' });
  const plan = discord.say({ by: BOT_AUTHOR, text: '🤖: **Plan**\n- I will rename it.', replyTo: question });
  discord.react({ message: plan, by: ALEX, emoji: '👍' });
  await live.find();
  await until('the approval', () => live.told.woken.length === 1);
  await idle(live.watch, 'Deliver comments');
  const key = head(live.told.keys());
  expect(await live.reply(key, workerStatus())).toHaveProperty('posted');
  expect(await live.reply(key, workerStatus({ status }))).toHaveProperty('waiting');
  for (const report of [workerStatus({ status: 'failed' }), workerStatus({ attempt: 2 }), completion('I renamed it.')]) {
    expect(await live.reply(key, report)).toHaveProperty('refused');
  }
  expect(await run(() => live.watch.store.toDeliver())).toEqual([]);
  expect(rows(live.folder, 'SELECT * FROM comment_completions')).toEqual([]);
  expect(discord.posted).toHaveLength(1);
}, 60_000);

/** An approved plan's Discord thread, its worker claimed, on a clock the test moves, with the turns it needs and what the bot said there. */
const claimedOnClock = async (jev = new FakeJev()) => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const clock = { now: messageTime + 3 };
  const live = await watching(discord, jev, scratch('updates'), () => clock.now);
  const thread = discord.say({ text: `<@${BOT.id}> Show elapsed time.` });
  await live.find();
  await live.reply(commentKey({ channel: CHANNEL.id, message: thread }), '**Plan**\n- I will show elapsed time.');
  discord.react({ message: head(discord.posted).id, emoji: '👍', by: ALEX });
  await live.find();
  const approval = commentKey({ channel: thread, message: `${head(discord.posted).id}/approved` });
  await until('approval', () => live.told.keys().includes(approval));
  await idle(live.watch, 'Deliver comments');
  expect(await live.reply(approval, workerStatus())).toHaveProperty('posted');
  /** One turn: Ask for progress, the delivery it queues and the post it keeps, each waited for to its end. */
  const turn = async () => {
    await live.watch.askForProgress();
    await idle(live.watch, 'Ask for progress');
    await live.watch.deliver();
    await idle(live.watch, 'Deliver comments');
    await live.watch.post();
    await idle(live.watch, 'Post reply');
  };
  const said = () => discord.messagesIn(thread).filter((m) => m.author.id === BOT.id && m.content !== '').map((m) => m.content);
  return { discord, live, clock, thread, approval, turn, said, claimedAt: clock.now };
};

test("an approved plan's thread gets a check-in each hour its worker turn runs, from its owning parent or saying it gave no update, and none after the Done", async () => {
  const jev = new FakeJev();
  const { live, clock, approval, turn, said, claimedAt } = await claimedOnClock(jev);
  clock.now = claimedAt + 3599;
  await turn();
  expect(live.told.woken).toHaveLength(2);
  clock.now = claimedAt + 3600;
  await turn();
  await until('the request for a check-in', () => live.told.woken.length === 3);
  const request = itemAt(live.told.woken, 2);
  for (const words of ['Forward this progress request to the owning topical thread owner', 'task_status for task-1', 'worker-thread', `skill-sync reply ${approval} <file>`, '"- Done: "', '"- Remaining: "']) {
    expect(request.message).toContain(words);
  }
  const update = '- Done: I added the elapsed time to the footer.\n- Remaining: CI is running on the branch now.';
  for (const { progress, why } of [
    { progress: '- Done: I added the elapsed time. I added its tests.\n- Remaining: CI is running now. The docs come next.', why: 'at most 3 sentences' },
    { progress: '- I added the elapsed time to the footer.\n- CI is running on the branch now.', why: 'a check-in is two bullets in order' },
  ]) expect(await live.reply(approval, workerStatus({ progress }))).toEqual({ refused: expect.stringContaining(why) });
  expect(await live.reply(approval, workerStatus({ progress: update }))).toHaveProperty('posted');
  // Check style judged it, and the footer times it as it times any reply: an hour of work since the approval.
  expect(jev.asked.at(-1)).toBe(`1 hour check-in:\n${update}`);
  expect(said().at(-1)).toBe(`🤖: 1 hour check-in:\n${update}\n\n**Harness:** t3\n**Model:** test-model-1\n**Read**: 0s\n**Waiting**: 0s\n**Agentic**: 1h\n**Total**: 1h`);
  // The next hour counts from that check-in; with no report within two minutes of the ask, the check-in says so.
  clock.now += 3600;
  await turn();
  await until('the second request', () => live.told.woken.length === 4);
  clock.now += 2 * 60 - 1;
  await turn();
  expect(lastOf(said()).startsWith(`🤖: 1 hour check-in:\n${update}`)).toBe(true);
  const judged = jev.asked.length;
  clock.now += 1;
  await turn();
  expect(said().at(-1)).toBe("🤖: 2 hour check-in: (@clanker didn't give an update)");
  expect(jev.asked).toHaveLength(judged);
  expect(await live.reply(approval, workerStatus({ progress: update }))).toEqual({ refused: expect.stringContaining("this hour's check-in says you gave no update") });
  // The Done ends the turn: no request and no check-in follows it, however long the thread waits.
  expect(await live.reply(approval, completion('I showed elapsed time.'))).toHaveProperty('posted');
  const after = said().length;
  for (let hours = 1; hours <= 3; hours += 1) {
    clock.now += 3600;
    await turn();
  }
  expect([said().length, live.told.woken.length]).toEqual([after, 4]);
  expect(lastOf(said()).startsWith('🤖: - Done in')).toBe(true);
}, 90_000);

const BLOCKED_REPORT = [
  '- Done: I added the elapsed time to the footer.',
  '- Remaining: The format is yours to choose, so the work stops here.',
  '- Which format should the footer use?',
  '  - Show seconds, as replies do now (recommended).',
  '  - Show minutes and seconds.',
].join('\n');
const ANSWER_LINE = "- Answer by replying with @clanker: a reply without the tag doesn't reach the agent.";

test.each(['progress', 'blocked'] as const)('repeated %s redrafts stay on the same worker and post only the correction', async (field) => {
  const jev = new FakeJev();
  const { live, clock, approval, turn, said } = await claimedOnClock(jev);
  if (field === 'progress') {
    clock.now += 3600;
    await turn();
  }
  const report = (done: string) => field === 'progress'
    ? workerStatus({ progress: `- Done: ${done}\n- Remaining: CI is running.` })
    : workerStatus({ status: 'completed', blockedReport: BLOCKED_REPORT.replace('I added the elapsed time to the footer.', done) });
  const before = said().length;
  for (const words of ['Time added.', 'Elapsed time added.', 'Footer timing added.']) {
    jev.fragmentsIn.add(words);
    expect(await live.reply(approval, report(words))).toEqual({ refused: expect.stringContaining('sent back to drafting') });
    await live.watch.deliver();
    await idle(live.watch, 'Deliver comments');
    const prompt = lastOf(live.told.woken).message;
    expect(prompt).toContain(`Redraft only the bullets of "${field}"`);
    expect(prompt).toContain('Use JSON for worker reports.');
    expect(prompt).toContain(`skill-sync reply ${approval} <worker report JSON file>`);
    expect(prompt).toContain(words);
    expect(said()).toHaveLength(before);
  }
  const correction = report('I added elapsed time.');
  const result = await live.reply(approval, correction);
  expect(result).toHaveProperty('posted');
  expect(await live.reply(approval, correction)).toEqual(result);
  expect(said()).toHaveLength(before + 1);
  expect(said().at(-1)).toContain('I added elapsed time.');
  expect(rows(live.folder, 'SELECT * FROM comment_completions')).toEqual([]);
}, 60_000);

test("a Blocked post ends the worker's turn and is no Done: the person's tagged answer starts the child's next turn, whose check-ins count from its start", async () => {
  const jev = new FakeJev();
  const { discord, live, clock, thread, approval, turn, said, claimedAt } = await claimedOnClock(jev);
  // A Blocked report ends a turn: one from a turn still going is refused, as is one missing a part, each with why.
  expect(await live.reply(approval, workerStatus({ blockedReport: BLOCKED_REPORT }))).toEqual({ refused: expect.stringContaining('a Blocked report ends its turn') });
  expect(await live.reply(approval, workerStatus({ status: 'completed', blockedReport: BLOCKED_REPORT.split('\n').slice(0, 3).join('\n') })))
    .toEqual({ refused: expect.stringContaining('put each option of the question on a bullet of its own') });
  // Check style judges it as any reply: a draft it sends back goes back to the owning thread to redraft.
  clock.now = claimedAt + 1800;
  jev.fragmentsIn.add('The format is yours to choose');
  expect(await live.reply(approval, workerStatus({ status: 'completed', blockedReport: BLOCKED_REPORT }))).toEqual({ refused: expect.stringContaining('sent back to drafting') });
  await live.watch.deliver();
  await until('the draft sent back', () => live.told.woken.length === 3);
  expect(itemAt(live.told.woken, 2).message).toContain('Redraft only the bullets of "blocked"');
  jev.fragmentsIn.clear();
  const redrafted = BLOCKED_REPORT.replace('The format is yours to choose', 'You choose the format');
  const ended = workerStatus({ status: 'completed', blockedReport: redrafted });
  expect(await live.reply(approval, ended)).toHaveProperty('posted');
  expect(jev.asked.at(-1)).toBe(`**Blocked**\n${redrafted}\n${ANSWER_LINE}`);
  const posted = lastOf(said());
  expect(posted.startsWith(`🤖: **Blocked**\n${redrafted}\n${ANSWER_LINE}\n\n**Harness:** t3\n**Model:** test-model-1\n**Read**: 0s\n`)).toBe(true);
  expect(posted).toContain('\n**Total**: 30m');
  // The same words again are that post; other words for the same turn are refused while it stands.
  expect(await live.reply(approval, ended)).toHaveProperty('posted');
  expect(await live.reply(approval, workerStatus({ status: 'completed', blockedReport: redrafted.replace('so the work stops here', 'so I stopped') })))
    .toEqual({ refused: expect.stringContaining("this turn's Blocked post is already at") });
  // It is no Done: nothing is complete, and no check-in is asked while no turn runs.
  expect(rows(live.folder, 'SELECT * FROM comment_completions')).toEqual([]);
  clock.now += 2 * 3600;
  await turn();
  expect(live.told.woken).toHaveLength(3);
  // The person answers in the thread, tagging the bot: an ordinary comment, which the owning thread is told of.
  discord.say({ channel: thread, text: `<@${BOT.id}> Show seconds.` });
  await live.find();
  await until('the answer', () => live.told.woken.length === 4);
  expect(itemAt(live.told.woken, 3).message).toContain('Show seconds.');
  // The owning thread sends it into the same child, and reports the turn it starts there, which reopens the attempt.
  const answeredAt = clock.now;
  expect(await live.reply(approval, workerStatus({ later: { run: 'run-2', active: true } }))).toHaveProperty('posted');
  expect(rows(live.folder, 'SELECT run, state, claimed_at FROM discord_attempts')).toEqual([{ run: 'run-2', state: 'running', claimed_at: answeredAt }]);
  clock.now = answeredAt + 3599;
  await turn();
  expect(live.told.woken).toHaveLength(4);
  clock.now = answeredAt + 3600;
  await turn();
  await until('the request for a check-in', () => live.told.woken.length === 5);
  const update = '- Done: I switched the footer to seconds.\n- Remaining: CI is running on the branch now.';
  expect(await live.reply(approval, workerStatus({ progress: update, later: { run: 'run-2', active: true } }))).toHaveProperty('posted');
  expect(lastOf(said()).startsWith(`🤖: 1 hour check-in:\n${update}\n\n**Harness:** t3\n**Model:** test-model-1\n**Read**: `)).toBe(true);
  // That turn's Done is the plan's.
  const done = workerStatus({ status: 'completed', verified: evidence('I showed elapsed time in seconds.'), later: { run: 'run-2', active: false } });
  expect(await live.reply(approval, done)).toHaveProperty('posted');
  expect(rows(live.folder, 'SELECT run_id FROM comment_completions')).toEqual([{ run_id: 'run-2' }]);
}, 90_000);

test.each(['approve', 'reject', 'reject update', 'reject by reply', 'supersede', 'other requester', 'another thread', 'bot'])('two linked reactions in one poll with %s', async (scenario) => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const { asked, reply, cursor } = await answered({
    discord, source, cursor: (await list(source)).cursor, text: 'show dates', reply: '🤖: **Plan**\n- I will show dates.',
  });
  const channel = scenario === 'another thread'
    ? (await answered({ discord, source, cursor, text: 'other', reply: '🤖: - It is ready.' })).asked : asked;
  const linked = ['I propose June 1.', 'I will use 1 June.'].map((words) =>
    discord.say({ channel, by: BOT_AUTHOR, text: `🤖: - For [this plan](${reply.url}), ${words}` }));
  const by = scenario === 'bot' ? OTHER_BOT : scenario === 'other requester' ? { ...SAM, global_name: ALEX.global_name } : ALEX;
  for (const message of linked) discord.react({ message, by, emoji: '👍' });
  if (scenario === 'reject') discord.react({ message: reply.post, by: ALEX, emoji: '👎' });
  if (scenario === 'reject update') discord.react({ message: head(linked), by: ALEX, emoji: '👎' });
  if (scenario === 'reject by reply') discord.say({ channel, replyTo: head(linked), text: '👎' });
  if (scenario === 'supersede') discord.say({ channel, by: BOT_AUTHOR, text: '🤖: **Plan**\n- I will hide dates.' });
  const listing = await list(sourceOn(discord), cursor);
  const decisions = listing.events.map(({ event }) => event.kind).filter((kind) => kind !== 'comment');
  expect(decisions).toEqual(scenario === 'approve' || scenario === 'other requester' ? ['plan approved'] : scenario.startsWith('reject') ? ['plan rejected']
    : scenario === 'bot' ? [] : ['reaction', 'reaction']);
  expect((await list(sourceOn(discord), listing.cursor)).events).toEqual([]);
});

test('only humans decide a pending plan and simultaneous approvals become one event across restarts', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const { asked, reply, cursor } = await answered({
    discord, source, cursor: (await list(source)).cursor, text: 'dates', reply: '🤖: **Plan**\n- I will show dates.',
  });
  discord.react({ message: reply.post, emoji: '👍', by: OTHER_BOT });
  discord.say({ channel: asked, by: OTHER_BOT, replyTo: reply.post, text: 'clanker APPROVED' });
  const ignored = await list(source, cursor);
  expect(ignored.events).toEqual([]);
  discord.react({ message: reply.post, emoji: '👍', by: SAM });
  discord.react({ message: reply.post, emoji: '👍🏽', by: JO });
  const approved = await list(sourceOn(discord), ignored.cursor);
  expect(approved.events.map(({ event }) => event.kind)).toEqual(['plan approved']);
  expect((await list(sourceOn(discord), approved.cursor)).events).toEqual([]);
});

test('a clanker APPROVED on an older proposal cannot authorize a replacement, but one on its linked update can', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const { asked, reply, event, cursor } = await answered({
    discord, source, cursor: (await list(source)).cursor, text: 'dates', reply: '🤖: **Plan**\n- I will hide dates.',
  });
  const replacement = await run(() => source.reply(event, '🤖: **Plan**\n- I will show dates.'));
  const update = discord.say({ channel: asked, by: BOT_AUTHOR, text: `🤖: - For [this plan](${replacement.url}), I will use 1 June.` });
  discord.say({ channel: asked, replyTo: reply.post, text: 'clanker APPROVED' });
  const stale = await list(source, cursor);
  expect(stale.events.map(({ event }) => event.kind)).toEqual(['comment']);
  const approved = discord.say({ channel: asked, replyTo: update, by: SAM, text: 'clanker APPROVED' });
  discord.say({ channel: asked, replyTo: replacement.post, by: JO, text: 'clanker APPROVED' });
  discord.react({ message: replacement.post, emoji: '👍', by: JO });
  const fresh = await list(sourceOn(discord), stale.cursor);
  expect(head(fresh.events).event.post).toBe(approved);
  expect(fresh.events.map(({ event }) => [event.kind, event.url])).toEqual([['plan approved', replacement.url]]);
});

test('an edited update or empty plan cannot turn a like into an approval', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { asked, reply, cursor } = await answered({
    discord, source, cursor: (await list(source)).cursor, text: 'dates', reply: '🤖: **Plan**\n- I will show dates.',
  });
  const update = discord.say({ channel: asked, by: BOT_AUTHOR, text: `🤖: - For [this plan](${reply.url}), I will use 1 June.` });
  const initial = await list(source, cursor);
  messageOf(discord, update).content = '🤖: - Something else.';
  discord.react({ message: update, by: ALEX, emoji: '👍' });
  const changed = await list(sourceOn(discord), initial.cursor);
  expect(changed.events.map(({ event }) => event.kind)).toEqual(['reaction']);
  const empty = discord.say({ channel: asked, by: BOT_AUTHOR, text: '🤖: **Plan**' });
  discord.react({ message: empty, by: ALEX, emoji: '👍' });
  expect((await list(source, changed.cursor)).events.map(({ event }) => event.kind)).toEqual(['reaction']);
});

test("the bot's own mention or its tag in any case starts explicit feedback, an untagged FEEDBACK: in the bot's thread is not for the agent at all, and a follow-up while its plan waits names the plan", async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const plan = '🤖: **Plan**\n- Rename #agents to #bots.';
  const { asked, event, cursor } = await answered({ discord, source, cursor: (await list(source)).cursor, text: 'FEEDBACK: link the failing run', reply: plan });
  expect(event).toMatchObject({ kind: 'comment', text: '@clanker FEEDBACK: link the failing run', explicitFeedback: 'link the failing run' });
  expect(Option.fromUndefinedOr(event.pendingPlan)).toEqual(Option.none());
  // The listing that reads the plan in its thread.
  const noted = await list(source, cursor);
  expect(noted.events).toEqual([]);
  discord.say({ channel: asked, text: 'FEEDBACK: not tagged' });
  const typed = discord.say({ channel: asked, text: '@Clanker FEEDBACK: typed tag' });
  const nickname = discord.say({ channel: asked, text: `<@!${BOT.id}> FEEDBACK: nickname mention` });
  const events = (await list(source, noted.cursor)).events.map((e) => e.event);
  expect(events.map((e) => ({ post: e.post, explicitFeedback: e.explicitFeedback, pendingPlan: e.pendingPlan }))).toEqual([
    { post: typed, explicitFeedback: 'typed tag', pendingPlan: plan },
    { post: nickname, explicitFeedback: 'nickname mention', pendingPlan: plan },
  ]);
});
