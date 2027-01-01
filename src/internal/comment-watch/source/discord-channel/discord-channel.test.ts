import { afterAll, expect, test } from 'bun:test';
import { Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { keyOf } from '../../key';
import { sameWords } from '../../protocol';
import type { Listing } from '../interface';
import { DiscordApi } from '../../../discord/api';
import { discordBotOf, saveBotToken } from '../../../discord/bot';
import { ALEX, BOT, CHANNEL, FakeDiscord, GUILD, OTHER_BOT, SAM } from '../../../discord/fake-discord.test';
import { DiscordChannelSource } from './impl';
import { MAX_MESSAGE_LENGTH, splitForDiscord } from '../../../discord/text';

const TOKEN = 'bot-token';
// View Channel, Send Messages, Add Reactions and Read Message History: what 0.25.0 asked for.
const PERMISSIONS_WITHOUT_THREADS = '68672';
const root = path.join(import.meta.dir, '../../../../../.synctest', `discord-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** A token file holding `token`, or none. */
const tokenFile = (token: string | null) => {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, `token-${Math.random().toString(36).slice(2)}`);
  if (token !== null) fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  return file;
};
const make = (input: { readonly discord?: FakeDiscord; readonly token?: string | null; readonly channels?: ReadonlyArray<string> } = {}) => {
  const discord = input.discord ?? new FakeDiscord();
  const file = tokenFile(input.token === undefined ? TOKEN : input.token);
  const api = new DiscordApi({ client: discord.client(), tokenFile: file });
  const source = new DiscordChannelSource({ channels: (input.channels ?? [CHANNEL.id]).map((channel) => ({ kind: 'discord-channel', channel })), tag: 'clanker' }, api);
  return { discord, source, file };
};
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));
const tried = <A, E>(effect: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.result(Effect.gen(effect)));
const list = (source: DiscordChannelSource, cursor: string | null): Promise<Listing> => run(() => source.newSince(Option.fromNullishOr(cursor)));
test('a Gateway wake validates the guild, bot, cursor and explicit mention before marking only that request', async () => {
  const { discord, source } = make();
  const old = discord.say({ text: '<@' + BOT.id + '> before the watch' });
  const cursor = Option.some((await list(source, null)).cursor);
  const chatter = discord.say({ text: 'just talking' });
  const post = discord.say({ text: '<@' + BOT.id + '> please check' });
  const seen: number[] = [];
  const wake = (message: string, tenant = GUILD, bot = BOT.id) => run(() => source.newSince(cursor, undefined, undefined, {
    notice: { type: 'commentEvent', platform: 'discord', bot, tenant, resource: CHANNEL.id, conversation: CHANNEL.id,
      post: message, id: '1'.repeat(64), kind: 'comment', fallback: false },
    *eligible() { return true; }, requested: (_, messageAt) => function* () { seen.push(messageAt); },
  }));
  await wake(post, 'other');
  await wake(post, GUILD, 'other');
  await wake(chatter);
  await wake(old);
  expect(seen).toEqual([]);
  const read = await wake(post);
  expect(read.events.map(e => e.event.post)).toEqual([post]);
  expect(seen).toEqual([Date.parse(discord.message(post)!.timestamp!) / 1000]);
  expect(discord.message(post)!.bot_reactions.has('👀')).toBe(true);
  expect(discord.message(chatter)!.bot_reactions.size).toBe(0);
  expect(discord.message(old)!.bot_reactions.size).toBe(0);
  expect((await list(source, read.cursor)).events).toHaveLength(0);
});

/** The cursor of a channel read up to the message just before the documented page. */
const beforeThePage = JSON.stringify({ after: { [CHANNEL.id]: '1582300000000000000' }, looking: [] });
const link = (message: string) => `https://discord.com/channels/${GUILD}/${CHANNEL.id}/${message}`;

test("the documented page: only someone's message that mentions the bot is a comment, with each mention as a name", async () => {
  const { source } = make({ discord: FakeDiscord.documented() });
  const listing = await list(source, beforeThePage);
  // Not the join, not the message the bot can't read, not the other bot's mention.
  expect(listing.events.map((e) => e.event)).toEqual([{
    key: keyOf({ of: 'discord', id: `${CHANNEL.id}/1582300000000000002` }), post: '1582300000000000002', kind: 'comment', title: '#agents', where: null,
    text: '@clanker what does @Sam need for the release?', ref: JSON.stringify({ channel: CHANNEL.id, message: '1582300000000000002', thread: '1582300000000000002' }), url: link('1582300000000000002'),
    conversationTitle: { conversation: '1582300000000000002', title: 'what does @Sam', givenByWatch: true },
    target: { kind: 'project' }, opening: null, acknowledgementLine: null,
    conversation: [{ author: 'Alex', text: '@clanker what does @Sam need for the release?' }],
  }]);
  expect(listing.events.every((e) => !e.before)).toBe(true);
  const channelLink = `https://discord.com/channels/${GUILD}/${CHANNEL.id}`;
  expect(listing.watched).toEqual([{ id: CHANNEL.id, kind: 'discord-channel', name: '#agents', link: channelLink, missing: null, entries: [{
    id: 'threads', name: 'replies in threads', link: channelLink, pulls: null, coveredBy: null,
    missing: "a message in the bot's threads is read only where it mentions the bot: turn on Message Content Intent at https://discord.com/developers/applications/1535369508280078396/bot",
  }] }]);
  expect(JSON.parse(listing.cursor).after).toEqual({ [CHANNEL.id]: '1582300000000000004' });
});

test.each([
  { name: 'limited', intent: 1 << 19 },
  { name: 'approved', intent: 1 << 18 },
])('a channel watch respects a manual $name Message Content grant and its withdrawal', async ({ intent }) => {
  const { discord, source } = make();
  const otherFlags = (1 << 13) | (1 << 15) | (1 << 23);
  discord.applicationFlags = otherFlags;
  const first = await list(source, null);
  const settings = `https://discord.com/developers/applications/${BOT.id}/bot`;
  expect(first.watched[0]!.entries[0]!.missing).toContain(settings);
  discord.say({ text: '@clanker hidden tag' });
  const mentioned = discord.say({ text: `<@${BOT.id}> direct mention` });
  const mentionsOnly = await list(source, first.cursor);
  expect(mentionsOnly.events.map(({ event }) => event.post)).toEqual([mentioned]);
  expect(mentionsOnly.watched[0]!.entries[0]!.missing).toContain(settings);
  expect(JSON.stringify(mentionsOnly)).not.toContain(TOKEN);

  discord.applicationFlags = otherFlags | intent;
  const tagged = discord.say({ text: '@clanker visible tag' });
  discord.say({ text: 'just talking' });
  const enabled = await list(source, mentionsOnly.cursor);
  expect(enabled.events.map(({ event }) => event.post)).toEqual([tagged]);
  expect(enabled.watched[0]!.entries[0]!.missing).toBeNull();
  const repeated = await list(source, enabled.cursor);
  expect(repeated.events).toEqual([]);
  expect(repeated.watched[0]!.entries[0]!.missing).toBeNull();
  expect(discord.applicationFlags).toBe(otherFlags | intent);

  discord.applicationFlags = otherFlags;
  discord.say({ text: '@clanker hidden again' });
  const withdrawn = await list(source, repeated.cursor);
  expect(withdrawn.events).toEqual([]);
  expect(withdrawn.watched[0]!.entries[0]!.missing).toContain(settings);
  const restarted = await list(make({ discord }).source, withdrawn.cursor);
  expect(restarted.watched[0]!.entries[0]!.missing).toContain(settings);
  expect(discord.applicationFlags).toBe(otherFlags);
  expect(discord.requests.filter(request => request.method !== 'GET')).toEqual([]);
  expect(discord.requests.every(request => request.headers.get('authorization') === `Bot ${TOKEN}`)).toBe(true);
});

test('an application with no flags reported keeps the manual Message Content instructions', async () => {
  const { discord, source } = make();
  discord.faults.push({
    on: request => request.method === 'GET' && request.url.endsWith('/applications/@me'),
    does: { answer: () => Response.json({ id: BOT.id, name: BOT.username }) },
  });
  const listing = await list(source, null);
  expect(listing.watched[0]!.entries[0]!.missing).toContain(`https://discord.com/developers/applications/${BOT.id}/bot`);
  expect(discord.requests.filter(request => request.method !== 'GET')).toEqual([]);
});

test('the dashboard omits the bot credential and response body when Discord refuses the application lookup', async () => {
  const { discord, file } = make();
  discord.faults.push({
    on: request => request.method === 'GET' && request.url.endsWith('/applications/@me'),
    does: { answer: () => Response.json({ code: 50013, message: `private details for Bot ${TOKEN}` }, { status: 403 }) },
  });
  const bot = await run(() => discordBotOf({ client: discord.client(), tokenFile: file }));
  expect(bot.state).toBe('invalid');
  expect(JSON.stringify(bot)).not.toContain(TOKEN);
  expect(JSON.stringify(bot)).not.toContain('private details');
  expect(discord.requests.filter(request => request.method !== 'GET')).toEqual([]);
});

test('what is in a channel when it is first watched is not new, and the next read gives only what came after', async () => {
  const { discord, source } = make({ discord: FakeDiscord.documented() });
  const first = await list(source, null);
  expect(first.events).toEqual([]);
  const asked = discord.say({ text: `<@${BOT.id}> is the build green?` });
  discord.say({ text: 'lunch?' });
  const second = await list(source, first.cursor);
  expect(second.events.map((e) => e.event.post)).toEqual([asked]);
  expect((await list(source, second.cursor)).events).toEqual([]);
});

test('a reply that pings the bot is a comment, one that does not ping it is none, and a bot never is', async () => {
  const { discord, source } = make();
  const first = await list(source, null);
  const answer = discord.say({ by: { ...BOT, global_name: null, bot: true }, text: '🤖: - It is green.' });
  const pinged = discord.say({ by: SAM, text: 'and the tests?', replyTo: answer });
  discord.say({ by: SAM, text: 'thanks', replyTo: answer, ping: false });
  discord.say({ by: OTHER_BOT, text: `<@${BOT.id}> echo`, replyTo: answer });
  const [event, ...rest] = (await list(source, first.cursor)).events.map((e) => e.event);
  expect(rest).toEqual([]);
  expect(event).toMatchObject({ post: pinged, kind: 'comment', text: 'and the tests?', conversation: [{ author: 'agent', text: '🤖: - It is green.' }, { author: 'Sam', text: 'and the tests?' }] });
});

test("a conversation reads up its chain of replies, and says so of a message the bot can't read", async () => {
  const { discord, source } = make();
  const first = await list(source, null);
  const said = discord.say({ by: SAM, text: 'the deploy failed' });
  const asked = discord.say({ text: `<@${BOT.id}> why?`, replyTo: said, ping: false });
  const answer = discord.say({ by: { ...BOT, global_name: null, bot: true }, text: '🤖: - The token expired.' });
  discord.message(answer)!.message_reference = { message_id: asked };
  discord.say({ text: 'which one?', replyTo: answer });
  const events = (await list(source, first.cursor)).events.map((e) => e.event);
  expect(events.map((e) => e.conversation!.map((p) => p.author))).toEqual([['Sam', 'Alex'], ['Sam', 'Alex', 'agent', 'Alex']]);
  expect(events[0]!.conversation![0]!.text).toBe("(the bot can't read this message: it doesn't mention the bot)");
});

test('a clanker APPROVED in reply to the bot\'s plan approves that plan; a "yes", in a reply that pings the bot or beside its mention, is a comment', async () => {
  const { discord, source } = make();
  const first = await list(source, null);
  const asked = discord.say({ text: `<@${BOT.id}> rename the channel` });
  const plan = discord.say({ by: { ...BOT, global_name: null, bot: true }, text: '🤖: **Plan**\n- Rename #agents to #bots.' });
  discord.message(plan)!.message_reference = { message_id: asked };
  const yes = discord.say({ text: 'yes', replyTo: plan });
  const approved = discord.say({ text: 'clanker APPROVED', replyTo: plan });
  const other = discord.say({ text: `<@${BOT.id}> yes` });
  const events = (await list(source, first.cursor)).events.map((e) => e.event);
  expect(events.map((e) => ({ post: e.post, kind: e.kind, text: e.text }))).toEqual([
    { post: asked, kind: 'comment', text: '@clanker rename the channel' },
    { post: yes, kind: 'comment', text: 'yes' },
    { post: approved, kind: 'plan approved', text: '🤖: **Plan**\n- Rename #agents to #bots.' },
    { post: other, kind: 'comment', text: '@clanker yes' },
  ]);
});

test("where the bot can't start threads, a reply is a Discord reply to the comment that pings no one else, split to Discord's length, and reads back as one post", async () => {
  const discord = new FakeDiscord();
  discord.permissions = PERMISSIONS_WITHOUT_THREADS;
  const { source } = make({ discord });
  const first = await list(source, null);
  const asked = discord.say({ text: `<@${BOT.id}> write it all out` });
  const [event] = (await list(source, first.cursor)).events.map((e) => e.event);
  const words = `🤖: ${'- I did not ping @everyone.\n'.repeat(100)}- I finished.`;
  const made = await run(() => source.reply(event!, words));
  const posted = discord.botMessages();
  expect(posted.length).toBe(2);
  expect(posted.every((m) => m.message_reference?.message_id === asked && m.content.length <= MAX_MESSAGE_LENGTH)).toBe(true);
  expect(discord.posted.every((p) => JSON.stringify((p.body as { allowed_mentions: unknown }).allowed_mentions) === '{"parse":[],"replied_user":true}')).toBe(true);
  expect(made).toMatchObject({ post: posted[0]!.id, url: link(posted[0]!.id), mine: true });
  const thread = await run(() => source.thread(event!));
  expect(thread.map((p) => ({ post: p.post, mine: p.mine }))).toEqual([{ post: asked, mine: false }, { post: posted[0]!.id, mine: true }]);
  // What post-once compares to find a post an earlier try made.
  expect(sameWords(thread[1]!.text, words)).toBe(true);
  const plan = await run(() => source.reply(event!, '🤖: **Plan**\n- Do it.'));
  expect((await run(() => source.thread(event!))).map((p) => p.post)).toEqual([asked, posted[0]!.id, plan.post]);
});

test.each([
  { name: 'thread message', nativeReply: false },
  { name: 'native reply', nativeReply: true },
])('every part of a $name suppresses previews and preserves links and mentions', async ({ nativeReply }) => {
  const { discord, source } = make();
  if (nativeReply) discord.permissions = PERMISSIONS_WITHOUT_THREADS;
  const first = await list(source, null);
  const asked = discord.say({ text: `<@${BOT.id}> where are the release notes?` });
  const [event] = (await list(source, first.cursor)).events.map((e) => e.event);
  const prefix = '🤖: - @everyone '.padEnd(MAX_MESSAGE_LENGTH - 12, 'x');
  const links = '[the release notes](<https://example.org/notes>) or https://example.org/build';
  await run(() => source.reply(event!, `${prefix} ${links}`));
  expect(discord.posted.map((p) => p.body)).toEqual([prefix, links].map((content) => ({
    content, flags: 4,
    ...(nativeReply
      ? { message_reference: { message_id: asked, fail_if_not_exists: true }, allowed_mentions: { parse: [], replied_user: true } }
      : { allowed_mentions: { parse: [] } }),
  })));
});

test('a reply to a message that is gone is refused, and posts nothing', async () => {
  const { discord, source } = make();
  const first = await list(source, null);
  const asked = discord.say({ text: `<@${BOT.id}> hello` });
  const [event] = (await list(source, first.cursor)).events.map((e) => e.event);
  discord.channels.get(CHANNEL.id)!.messages.splice(discord.channels.get(CHANNEL.id)!.messages.findIndex((m) => m.id === asked), 1);
  const got = await tried(() => source.reply(event!, '🤖: - I received your message.'));
  expect(Result.isFailure(got) && got.failure._tag).toBe('Refused');
  expect(discord.botMessages()).toEqual([]);
  const thread = await tried(() => source.thread(event!));
  expect(Result.isFailure(thread) && thread.failure.plain).toBe('the message is no longer in the channel');
});

test('👀 shows on each queued comment until its reply is recorded, through a restart, and never on one not queued here', async () => {
  const { discord, source, file } = make();
  const first = await list(source, null);
  const asked = discord.say({ text: `<@${BOT.id}> one` });
  const before = discord.say({ text: `<@${BOT.id}> not queued` });
  const second = await list(source, first.cursor);
  const key = keyOf({ of: 'discord', id: `${CHANNEL.id}/${asked}` });
  const queued = new Set([key]);
  const answered = new Set<string>();
  const show = (s: DiscordChannelSource) => run(() => s.showReceived({ *desired(k) { return !queued.has(k) ? 'ignore' : answered.has(k) ? 'clear' : 'show'; }, requested: () => function* () {} }));
  expect(await show(source)).toEqual({ changed: 1, failed: [] });
  expect([...discord.message(asked)!.bot_reactions]).toEqual(['👀']);
  expect([...discord.message(before)!.bot_reactions]).toEqual([]);
  // A restarted daemon: a new source, from the cursor the store kept.
  const restarted = new DiscordChannelSource({ channels: [{ kind: 'discord-channel', channel: CHANNEL.id }], tag: 'clanker' }, new DiscordApi({ client: discord.client(), tokenFile: file }));
  const third = await list(restarted, second.cursor);
  expect(await show(restarted)).toEqual({ changed: 0, failed: [] });
  answered.add(key);
  const fourth = await list(restarted, third.cursor);
  expect(await show(restarted)).toEqual({ changed: 1, failed: [] });
  expect([...discord.message(asked)!.bot_reactions]).toEqual([]);
  // Seen right, it is looked at no more.
  const fifth = await list(restarted, fourth.cursor);
  expect(JSON.parse(fifth.cursor).looking).toEqual([]);
});

test('a channel the bot may not read, or is not in, says why, and the others are read', async () => {
  const discord = new FakeDiscord();
  discord.channels.set('42', { channel: { ...CHANNEL, id: '42', name: 'secret' }, messages: [] });
  discord.forbidden.add('42');
  const { source } = make({ discord, channels: [CHANNEL.id, '42', '43'] });
  const first = await list(source, null);
  expect(first.watched.map((p) => [p.id, p.missing])).toEqual([
    [CHANNEL.id, null],
    ['42', "the bot can't read this channel: it needs View Channel and Read Message History there"],
    ['43', "the channel is not there, or the bot isn't in it"],
  ]);
  discord.forbidden.delete('42');
  discord.say({ channel: '42', text: `<@${BOT.id}> from before the bot could read it` });
  // Readable at last: what is there is from before.
  const second = await list(source, first.cursor);
  expect(second.events).toEqual([]);
  discord.say({ channel: '42', text: `<@${BOT.id}> now` });
  expect((await list(source, second.cursor)).events.map((e) => e.event.title)).toEqual(['#secret']);
});

test('more messages than one listing gives are all read', async () => {
  const { discord, source } = make();
  const first = await list(source, null);
  for (let i = 0; i < 250; i++) discord.say({ text: i % 50 === 0 ? `<@${BOT.id}> number ${i}` : `chatter ${i}` });
  expect((await list(source, first.cursor)).events.map((e) => e.event.text)).toEqual([0, 50, 100, 150, 200].map((i) => `@clanker number ${i}`));
});

test("a limit reached is waited out as Discord's answer says, and read again", async () => {
  const { discord, source } = make();
  const first = await list(source, null);
  discord.say({ text: `<@${BOT.id}> hi` });
  discord.limited = 2;
  expect((await list(source, first.cursor)).events.length).toBe(1);
});

test('no token says where to set one, and a token Discord refuses says to set a new one', async () => {
  const none = await tried(() => make({ token: null }).source.newSince(Option.none()));
  expect(Result.isFailure(none) && none.failure).toMatchObject({ _tag: 'SignInExpired' });
  expect(Result.isFailure(none) && 'plain' in none.failure && none.failure.plain).toStartWith('Discord has no bot token on this machine: set one on the skill-sync dashboard, or put it in ');
  const { source, file } = make({ token: 'a-token-discord-refuses' });
  const refused = await tried(() => source.newSince(Option.none()));
  expect(Result.isFailure(refused) && 'plain' in refused.failure && refused.failure.plain).toBe(`Discord refused the bot token in ${file}: set a new one on the skill-sync dashboard`);
});

test('the bot the dashboard shows: none, who Discord says it is, or why Discord refuses it', async () => {
  const discord = new FakeDiscord();
  const of = (file: string) => run(() => discordBotOf({ client: discord.client(), tokenFile: file }));
  expect(await of(path.join(root, 'no-such-token'))).toEqual({ state: 'none' });
  expect(await of(tokenFile(TOKEN))).toEqual({ state: 'valid', name: 'Jive', applicationId: '1535369508280078396' });
  expect((await of(tokenFile('refused'))).state).toBe('invalid');
});

test('a token from the dashboard is kept readable by its user alone, and what is no token is refused', () => {
  const file = path.join(root, 'kept', 'comment-watch-discord-token');
  // Shaped to pass the check, not as a real token is: push protection refuses one that looks real.
  const token = `not-a-real-bot-token.${'x'.repeat(50)}`;
  Effect.runSync(saveBotToken({ file, token: `  ${token}\n` }));
  expect(fs.readFileSync(file, 'utf8')).toBe(token + '\n');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  for (const junk of ['', 'short', `${token} and more`, `${token}\nsecond line`]) expect(Result.isFailure(Effect.runSync(Effect.result(saveBotToken({ file, token: junk }))))).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe(token + '\n');
});

test.each([
  { name: 'short text', text: 'hello', parts: ['hello'] },
  { name: 'at a line break', text: `${'a'.repeat(1500)}\n${'b'.repeat(1000)}`, parts: ['a'.repeat(1500), 'b'.repeat(1000)] },
  { name: 'at a space', text: `${'a'.repeat(1999)} ${'b'.repeat(10)}`, parts: ['a'.repeat(1999), 'b'.repeat(10)] },
  { name: 'anywhere, but never inside a character', text: `${'a'.repeat(1999)}😀${'b'.repeat(10)}`, parts: ['a'.repeat(1999), `😀${'b'.repeat(10)}`] },
])('split for Discord: $name', ({ text, parts }) => {
  expect(splitForDiscord(text)).toEqual(parts);
});

test.each([
  { link: '[the release notes](https://example.org/notes)' },
  { link: '[the release notes](<https://example.org/notes>)' },
])('a cut inside a multi-word label keeps $link intact', ({ link }) => {
  const prefix = 'a'.repeat(MAX_MESSAGE_LENGTH - 10);
  expect(splitForDiscord(`${prefix} ${link}`)).toEqual([prefix, link]);
});

test('a hard cut just inside a bare URL moves before it', () => {
  const prefix = `${'a'.repeat(MAX_MESSAGE_LENGTH - 10)}\t`;
  const url = 'https://example.org/release?build=42#notes';
  expect(splitForDiscord(prefix + url)).toEqual([prefix, url]);
});

test('a full message can hold one Markdown link even when its label contains spaces', () => {
  const full = '[Read the release notes](https://example.org/'.padEnd(MAX_MESSAGE_LENGTH - 1, 'x') + ')';
  expect(splitForDiscord(full + '!')).toEqual([full, '!']);
});

test('a URL longer than a message still splits at the limit', () => {
  const full = 'https://example.org/'.padEnd(MAX_MESSAGE_LENGTH, 'x');
  expect(splitForDiscord(full + 'y')).toEqual([full, 'y']);
});

test('every name used is one the documented page holds', () => {
  expect([ALEX.id, SAM.id]).toEqual(['100000000000000001', '200000000000000002']);
});

test('reminders stay in a currently watched channel or active bot-owned thread', async () => {
  const { source, discord } = make();
  discord.readsEveryMessage = true;
  const first = await list(source, null);
  const starter = discord.say({ text: `<@${BOT.id}> check this` });
  const second = await list(source, first.cursor);
  const channelEvent = second.events[0]!.event;
  expect(source.acceptsReminder(channelEvent)).toBe(true);
  expect(source.acceptsReminder({ ...channelEvent, ref: '{' })).toBe(false);
  await run(() => source.reply(channelEvent, '🤖: - I checked it.'));
  discord.say({ channel: starter, text: `<@${BOT.id}> and the other one?` });
  const third = await list(source, second.cursor);
  const threadEvent = third.events[0]!.event;
  expect(source.acceptsReminder(threadEvent)).toBe(true);
  discord.channels.get(starter)!.channel.thread_metadata.archived = true;
  await list(source, third.cursor);
  expect(source.acceptsReminder(threadEvent)).toBe(false);
  discord.forbidden.add(CHANNEL.id);
  await list(source, third.cursor);
  expect(source.acceptsReminder(channelEvent)).toBe(false);
});
