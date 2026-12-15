/**
 * Discord conversations in threads: the source over the fake Discord, and Post reply's notice removal and Find's 👀 on the real
 * engine and platform storage in a scratch folder.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { discordInviteLink } from '../../../wire';
import { FakeJev } from '../../fakes/fake-jev.test';
import { FakeT3 } from '../../fakes/fake-t3.test';
import { keyOf } from '../../key';
import { watchDatabase } from '../../paths';
import { makeCommentWatch } from '../../service';
import { SENDS_BACK } from '../../style';
import { watchedPlace } from '../../watched';
import { afterRead, type WatchedDiscordChannel } from '../../watching';
import type { Listing } from '../interface';
import { DiscordApi } from './api';
import { ALEX, BOT, CHANNEL, FakeDiscord, GUILD, OTHER_BOT, SAM } from './fake-discord.test';
import { DiscordChannelSource } from './impl';
import { THREAD_CREATED } from './messages';
import { DISCORD_PERMISSION } from './permissions';

const PROJECT = 'a-project';
const TAG = 'clanker';
const BOT_AUTHOR = { ...BOT, global_name: null, bot: true };
const root = path.join(import.meta.dir, '../../../../../.synctest', `discord-threads-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

let made = 0;
const scratch = (name: string) => { made += 1; fs.mkdirSync(root, { recursive: true }); return path.join(root, `${name}-${made}`); };
const sourceOn = (discord: FakeDiscord) => {
  const tokenFile = scratch('token');
  fs.writeFileSync(tokenFile, 'bot-token\n', { mode: 0o600 });
  return new DiscordChannelSource({ channels: [{ kind: 'discord-channel', channel: CHANNEL.id, project: PROJECT }], tag: TAG }, new DiscordApi({ client: discord.client(), tokenFile }));
};
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));
const list = (source: DiscordChannelSource, cursor: string | null): Promise<Listing> => run(() => source.newSince(Option.fromNullishOr(cursor)));
const without = (discord: FakeDiscord, bit: bigint) => { discord.permissions = String(BigInt(discord.permissions) & ~bit); };
const commentKey = (input: { readonly channel: string; readonly message: string }) => keyOf({ of: 'discord', id: `${input.channel}/${input.message}` });
/** A watched place as `skill-sync watching` gives it, from what one listing read. */
const asWatching = (listing: Listing) => watchedPlace(afterRead({ kept: null, read: listing.watched[0]!, at: 1_800_000_000 })) as WatchedDiscordChannel;

/** A comment in the channel, listed, and the bot's reply to it posted through the source. */
const answered = async (input: { readonly discord: FakeDiscord; readonly source: DiscordChannelSource; readonly cursor: string; readonly text: string; readonly reply: string }) => {
  const asked = input.discord.say({ text: `<@${BOT.id}> ${input.text}` });
  const listing = await list(input.source, input.cursor);
  const event = listing.events.map((e) => e.event).find((e) => e.post === asked)!;
  const reply = await run(() => input.source.reply(event, input.reply));
  return { asked, event, reply, cursor: listing.cursor };
};

// ------------------------------------------------------------------------------------------------- the watch's workflows

type Watch = ReturnType<typeof makeCommentWatch>;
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

/** A watch on the fake Discord, read once, so what is said from now on is new. */
const watching = async (discord: FakeDiscord, jev = new FakeJev(), folder = scratch('watch')) => {
  const source = sourceOn(discord);
  const watch = makeCommentWatch({ folder, sources: [source], told: new FakeT3(), jev, tag: TAG });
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
  return { folder, source, watch, find, reply };
};

// ------------------------------------------------------------------------------------------------------------- tests

test('a message that mentions the bot gets a public thread started on it by the bot, and the reply is posted inside it', async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const first = await list(source, null);
  const { asked, reply } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  expect(discord.channels.get(asked)!.channel).toMatchObject({ id: asked, type: 11, parent_id: CHANNEL.id, owner_id: BOT.id, name: 'is the build green?' });
  const inThread = discord.messagesIn(asked).filter((m) => m.type === 0);
  expect(inThread.map((m) => ({ author: m.author.id, content: m.content, reference: m.message_reference }))).toEqual([{ author: BOT.id, content: '🤖: - It is green.', reference: undefined }]);
  expect(reply).toMatchObject({ post: inThread[0]!.id, url: `https://discord.com/channels/${GUILD}/${asked}/${inThread[0]!.id}`, mine: true });
  // Nothing of the bot's in the channel itself but Discord's notice of the thread.
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.author.id === BOT.id).map((m) => m.type)).toEqual([THREAD_CREATED]);
});

test("Post reply's Remove notices step deletes Discord's notice in the channel that the bot started the thread", async () => {
  const discord = new FakeDiscord();
  const { folder, find, reply } = await watching(discord);
  const asked = discord.say({ text: `<@${BOT.id}> is the build green?` });
  await find();
  expect(await reply(commentKey({ channel: CHANNEL.id, message: asked }), '- It is green.')).toMatchObject({ posted: expect.any(String) });
  expect(discord.messagesIn(asked).filter((m) => m.type === 0).map((m) => m.content)).toEqual(['🤖: - It is green.']);
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.type === THREAD_CREATED)).toEqual([]);
  expect(stepRecords(folder, 'Remove notices')).toEqual([{ outcome: 'success', reason: '1 removed' }]);
}, 30_000);

test("a 403 deleting the bot's notice is recorded without failing the reply", async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  discord.faults.push({ on: (r) => r.method === 'DELETE', does: { answer: () => Response.json({ message: 'Missing Permissions', code: 50013 }, { status: 403 }) } });
  const { folder, source, watch, find, reply } = await watching(discord);
  const asked = discord.say({ text: `<@${BOT.id}> is the build green?` });
  await find();
  expect(await reply(commentKey({ channel: CHANNEL.id, message: asked }), '- It is green.')).toMatchObject({ posted: expect.any(String) });
  expect(discord.messagesIn(asked).filter((m) => m.type === 0).map((m) => m.content)).toEqual(['🤖: - It is green.']);
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.type === THREAD_CREATED).length).toBe(1);
  expect(stepRecords(folder, 'Remove notices')).toEqual([{ outcome: 'success', reason: expect.stringContaining('0 removed; HTTP 403') }]);
  const [place] = (await Effect.runPromise(Effect.gen(() => watch.store.watched(source)))).map(watchedPlace) as ReadonlyArray<WatchedDiscordChannel>;
  expect(place!.failing).toBeNull();
  expect(place!.threads?.failing).toBeNull();
}, 30_000);

test("a notice for the same thread by another author is never deleted", async () => {
  const discord = new FakeDiscord();
  const source = sourceOn(discord);
  const { event } = await answered({ discord, source, cursor: (await list(source, null)).cursor, text: 'test', reply: '🤖: - The test passed.' });
  const notice = discord.messagesIn(CHANNEL.id).find((m) => m.type === THREAD_CREATED)!;
  notice.author = OTHER_BOT;
  expect(await run(() => source.removeNotices(event))).toEqual({ removed: 0, failed: [] });
  expect(discord.requests.some((r) => r.method === 'DELETE')).toBe(false);
});

test("a person's later message in the bot's thread is the conversation's next comment, with no mention needed; a bot's message never is", async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  const first = await list(source, null);
  const { asked, cursor } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  const followUp = discord.say({ channel: asked, by: SAM, text: 'and the tests?' });
  discord.say({ channel: asked, by: OTHER_BOT, text: `<@${BOT.id}> echo` });
  discord.say({ channel: asked, by: BOT_AUTHOR, text: '🤖: - I received your message.' });
  const events = (await list(source, cursor)).events.map((e) => e.event);
  expect(events.map((e) => ({ post: e.post, kind: e.kind, text: e.text, title: e.title, conversation: e.conversation }))).toEqual([{
    post: followUp, kind: 'comment', text: 'and the tests?', title: '#agents › is the build green?',
    conversation: [{ author: 'Alex', text: '@clanker is the build green?' }, { author: 'agent', text: '🤖: - It is green.' }, { author: 'Sam', text: 'and the tests?' }],
  }]);
});

test('in the thread, a "yes" or a 👍 on the bot\'s plan approves it, and a 👎 rejects it', async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const source = sourceOn(discord);
  let cursor = (await list(source, null)).cursor;
  const plans: Array<{ readonly thread: string; readonly plan: string }> = [];
  for (const text of ['rename the channel', 'archive the channel', 'delete the channel']) {
    const answer = await answered({ discord, source, cursor, text, reply: `🤖: **Plan**\n- ${text[0]!.toUpperCase()}${text.slice(1)}.` });
    cursor = answer.cursor;
    plans.push({ thread: answer.asked, plan: answer.reply.post });
  }
  // The listing that reads the plans in their threads.
  const read = await list(source, cursor);
  expect(read.events).toEqual([]);
  const [renamed, archived, deleted] = plans as [typeof plans[number], typeof plans[number], typeof plans[number]];
  const yes = discord.say({ channel: renamed.thread, text: 'yes' });
  discord.react({ message: archived.plan, emoji: '👍', by: ALEX });
  discord.react({ message: deleted.plan, emoji: '👎', by: SAM });
  const events = (await list(source, read.cursor)).events.map((e) => e.event);
  const verdicts = events.map((e) => ({ post: e.post, kind: e.kind, text: e.text, ref: JSON.parse(e.ref) }));
  expect(verdicts.sort((a, b) => a.text.localeCompare(b.text))).toEqual([
    { post: `${archived.plan}/approved`, kind: 'plan approved', text: '🤖: **Plan**\n- Archive the channel.', ref: { channel: archived.thread, message: archived.plan, thread: archived.thread } },
    { post: `${deleted.plan}/rejected`, kind: 'plan rejected', text: '🤖: **Plan**\n- Delete the channel.', ref: { channel: deleted.thread, message: deleted.plan, thread: deleted.thread } },
    { post: yes, kind: 'plan approved', text: '🤖: **Plan**\n- Rename the channel.', ref: { channel: renamed.thread, message: yes, thread: renamed.thread } },
  ]);
});

test("a restart restores 👀 after a style refusal dropped from Discord's cursor and a reply in the existing thread clears it", async () => {
  const discord = new FakeDiscord();
  without(discord, DISCORD_PERMISSION.CREATE_PUBLIC_THREADS);
  const jev = new FakeJev();
  const fragment = 'Test successful.';
  jev.fragmentsIn.add(fragment);
  const { folder, source, watch, find, reply } = await watching(discord, jev);
  const posted = discord.say({ text: `<@${BOT.id}> is the build green?` });
  const refused = discord.say({ text: `<@${BOT.id}> test` });
  await find();
  expect([...discord.message(posted)!.bot_reactions, ...discord.message(refused)!.bot_reactions]).toEqual(['👀', '👀']);
  expect(await reply(commentKey({ channel: CHANNEL.id, message: posted }), '- It is green.')).toMatchObject({ posted: expect.any(String) });
  const refusedKey = commentKey({ channel: CHANNEL.id, message: refused });
  for (let draft = 1; draft <= SENDS_BACK; draft++) expect(await reply(refusedKey, `- I received message ${draft}.\n- ${fragment}`)).toEqual({ refused: expect.stringContaining('sent back to drafting') });
  expect(await reply(refusedKey, `- I received your message.\n- ${fragment}`)).toEqual({ refused: expect.stringContaining('still fails the style guide') });
  await find();
  expect([...discord.message(posted)!.bot_reactions]).toEqual([]);
  expect([...discord.message(refused)!.bot_reactions]).toEqual(['👀']);

  // Replay 0.27.0's answer to showReceived. The following listing drops the message from the saved cursor.
  await run(() => source.showReceived({ isQueued: (key) => watch.store.isQueued(key), isAnswered: () => true }));
  await find();
  expect([...discord.message(refused)!.bot_reactions]).toEqual([]);
  expect(JSON.parse(Option.getOrThrow(await run(() => watch.store.cursorOf(source.id)))).looking).toEqual([]);
  open.splice(open.indexOf(watch), 1);
  await watch.stop();

  discord.permissions = new URL(discordInviteLink(BOT.id)).searchParams.get('permissions')!;
  expect(discord.permissions).toBe('309237713984');
  discord.channels.set(refused, { channel: { id: refused, type: 11, guild_id: GUILD, parent_id: CHANNEL.id, owner_id: BOT.id, name: 'test' }, messages: [] });
  const restarted = await watching(discord, jev, folder);
  expect([...discord.message(refused)!.bot_reactions]).toEqual(['👀']);
  expect([...discord.message(posted)!.bot_reactions]).toEqual([]);
  expect(stepRecords(folder, 'Find').at(-1)!.reason).toStartWith('0 queued');
  const event = Option.getOrThrow(await run(() => restarted.watch.store.event(refusedKey)));
  expect(JSON.parse(event.ref)).toEqual({ channel: CHANNEL.id, message: refused });
  expect(restarted.watch.store.isAnswered(refusedKey)).toBe(false);
  expect(await restarted.reply(refusedKey, '- It works.')).toMatchObject({ posted: expect.stringContaining(`/${refused}/`) });
  expect(restarted.watch.store.isAnswered(refusedKey)).toBe(true);
  expect((await run(() => restarted.source.thread(event))).map((p) => p.text)).toEqual(['@clanker test', '🤖: - It works.']);
  await restarted.find();
  expect([...discord.message(refused)!.bot_reactions]).toEqual([]);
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
  expect(discord.messagesIn(CHANNEL.id).at(-1)!.message_reference?.message_id).toBe(message);
  expect((await run(() => source.thread(event))).map((p) => p.text)).toEqual(['@clanker test', '🤖: - I replied here.']);
});

test('without thread permissions the bot answers with a Discord reply to the message, and `watching` says so', async () => {
  const discord = new FakeDiscord();
  without(discord, DISCORD_PERMISSION.CREATE_PUBLIC_THREADS);
  const source = sourceOn(discord);
  const first = await list(source, null);
  expect(asWatching(first).threads?.failing?.reason).toBe("the bot can't start threads here: it needs Create Public Threads and Send Messages in Threads, so it answers each message with a Discord reply to it");
  const { asked, event, reply } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  expect(JSON.parse(event.ref)).toEqual({ channel: CHANNEL.id, message: asked });
  expect(discord.channels.has(asked)).toBe(false);
  expect(discord.messagesIn(CHANNEL.id).filter((m) => m.author.id === BOT.id).map((m) => ({ id: m.id, type: m.type, reference: m.message_reference?.message_id }))).toEqual([{ id: reply.post, type: 19, reference: asked }]);
});

test("refs are {channel, message, thread?}, and the bot's threads are the active threads it owns under a watched channel", async () => {
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  // Threads the bot does not answer in: one a person started in the watched channel, one the bot started in a channel not watched.
  const UNWATCHED = '700000000000000007';
  discord.channels.set(UNWATCHED, { channel: { ...CHANNEL, id: UNWATCHED, name: 'elsewhere' }, messages: [] });
  const thread = (input: { readonly id: string; readonly parent: string; readonly owner: string }) =>
    discord.channels.set(input.id, { channel: { id: input.id, type: 11, guild_id: GUILD, parent_id: input.parent, owner_id: input.owner, name: 'a thread' }, messages: [] });
  thread({ id: '800000000000000008', parent: CHANNEL.id, owner: ALEX.id });
  thread({ id: '900000000000000009', parent: UNWATCHED, owner: BOT.id });
  const source = sourceOn(discord);
  const first = await list(source, null);
  const { asked, event, cursor } = await answered({ discord, source, cursor: first.cursor, text: 'is the build green?', reply: '🤖: - It is green.' });
  expect(JSON.parse(event.ref)).toEqual({ channel: CHANNEL.id, message: asked, thread: asked });
  const inBots = discord.say({ channel: asked, by: SAM, text: 'and the tests?' });
  for (const other of ['800000000000000008', '900000000000000009']) discord.say({ channel: other, by: SAM, text: `<@${BOT.id}> not for the bot here` });
  const requests = discord.requests.length;
  const listing = await list(source, cursor);
  expect(discord.requests.slice(requests).some((r) => r.method === 'GET' && new URL(r.url).pathname === `/api/v10/guilds/${GUILD}/threads/active`)).toBe(true);
  expect(listing.events.map((e) => JSON.parse(e.event.ref))).toEqual([{ channel: asked, message: inBots, thread: asked }]);
  expect(Object.keys(JSON.parse(listing.cursor).threads)).toEqual([asked]);
});
