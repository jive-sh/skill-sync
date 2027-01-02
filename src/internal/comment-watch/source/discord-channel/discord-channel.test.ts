import { afterAll, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { keyOf } from '../../key';
import { sameWords } from '../../protocol';
import { afterRead } from '../../watching';
import { NO_NEW_SINCE_OPTIONS, type Listing } from '../interface';
import { DiscordApi } from '../../../discord/api';
import { discordBotOf, saveBotToken } from '../../../discord/bot';
import { ALEX, BOT, CHANNEL, FakeDiscord, GUILD, OTHER_BOT, SAM } from '../../../discord/fake-discord.test';
import { DiscordChannelSource } from './impl';
import { discordChannelKind } from './kind';
import { botReplies, nameOf, postsOf, textOf } from './messages';
import { replyParts } from './reply-parts';
import { channelOfLink, discordLink } from './settings';
import { MAX_MESSAGE_LENGTH, splitForDiscord } from '../../../discord/text';

const TOKEN = 'bot-token';
const NONE = Option.getOrNull(Option.none());
const BOT_AUTHOR = { ...BOT, global_name: NONE, bot: true };
const at = <A>(items: ReadonlyArray<A>, index: number): A => Option.getOrThrow(EffectArray.get(items, index));
const head = <A>(items: ReadonlyArray<A>): A => Option.getOrThrow(EffectArray.head(items));
const messageOf = (discord: FakeDiscord, id: string) => Option.getOrThrow(Option.fromUndefinedOr(discord.message(id)));
const channelOf = (discord: FakeDiscord, id: string) => Option.getOrThrow(Option.fromUndefinedOr(discord.channels.get(id)));
// View Channel, Send Messages, Add Reactions and Read Message History: what 0.25.0 asked for.
const PERMISSIONS_WITHOUT_THREADS = '68672';
const root = path.join(import.meta.dir, '../../../../../.synctest', `discord-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** A token file holding `token`, or none. */
const tokenFile = (token: Option.Option<string>) => {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, `token-${Math.random().toString(36).slice(2)}`);
  if (Option.isSome(token)) fs.writeFileSync(file, token.value + '\n', { mode: 0o600 });
  return file;
};
const make = ({ discord = new FakeDiscord(), token = Option.some(TOKEN), channels = [CHANNEL.id] }: {
  readonly discord?: FakeDiscord; readonly token?: Option.Option<string>; readonly channels?: ReadonlyArray<string>;
} = {}) => {
  const file = tokenFile(token);
  const api = new DiscordApi({ client: discord.client(), tokenFile: file });
  const source = new DiscordChannelSource({ channels: channels.map((channel) => ({ kind: 'discord-channel', channel })), tag: 'clanker' }, api);
  return { discord, source, file };
};
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));
const tried = <A, E>(effect: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.result(Effect.gen(effect)));
const list = (source: DiscordChannelSource, cursor: Option.Option<string> = Option.none()): Promise<Listing> => run(() => source.newSince(cursor));
test('a Gateway wake validates the guild, bot, cursor and explicit mention before marking only that request', async () => {
  const { discord, source } = make();
  const old = discord.say({ text: '<@' + BOT.id + '> before the watch' });
  const cursor = Option.some((await list(source)).cursor);
  const chatter = discord.say({ text: 'just talking' });
  const post = discord.say({ text: '<@' + BOT.id + '> please check' });
  const seen: number[] = [];
  const wake = (message: string, tenant = GUILD, bot = BOT.id) => run(() => source.newSince(cursor, {
    ...NO_NEW_SINCE_OPTIONS,
    pickup: Option.some({
      notice: { type: 'commentEvent', platform: 'discord', bot, tenant, resource: CHANNEL.id, conversation: CHANNEL.id,
        post: message, id: '1'.repeat(64), kind: 'comment', fallback: false },
      *eligible() { return true; }, requested: (_, messageAt) => function* () { seen.push(messageAt); },
    }),
  }));
  await wake(post, 'other');
  await wake(post, GUILD, 'other');
  await wake(chatter);
  await wake(old);
  expect(seen).toEqual([]);
  const read = await wake(post);
  expect(read.events.map(e => e.event.post)).toEqual([post]);
  expect(seen).toEqual([Date.parse(Option.getOrThrow(Option.fromNullishOr(messageOf(discord, post).timestamp))) / 1000]);
  expect(messageOf(discord, post).bot_reactions.has('👀')).toBe(true);
  expect(messageOf(discord, chatter).bot_reactions.size).toBe(0);
  expect(messageOf(discord, old).bot_reactions.size).toBe(0);
  expect((await list(source, Option.some(read.cursor))).events).toHaveLength(0);
});

/** The cursor of a channel read up to the message just before the documented page. */
const beforeThePage = JSON.stringify({ after: { [CHANNEL.id]: '1582300000000000000' }, looking: [] });
const link = (message: string) => `https://discord.com/channels/${GUILD}/${CHANNEL.id}/${message}`;

test("the documented page: only someone's message that mentions the bot is a comment, with each mention as a name", async () => {
  const { source } = make({ discord: FakeDiscord.documented() });
  const listing = await list(source, Option.some(beforeThePage));
  // Not the join, not the message the bot can't read, not the other bot's mention.
  expect(listing.events.map((e) => e.event)).toEqual([{
    key: keyOf({ of: 'discord', id: `${CHANNEL.id}/1582300000000000002` }), post: '1582300000000000002', kind: 'comment', title: '#agents', where: NONE,
    text: '@clanker what does @Sam need for the release?', ref: JSON.stringify({ channel: CHANNEL.id, message: '1582300000000000002', thread: '1582300000000000002' }), url: link('1582300000000000002'),
    conversationTitle: { conversation: '1582300000000000002', title: 'what does @Sam', givenByWatch: true },
    target: { kind: 'project' }, opening: NONE, acknowledgementLine: NONE,
    conversation: [{ author: 'Alex', text: '@clanker what does @Sam need for the release?' }],
  }]);
  expect(listing.events.every((e) => !e.before)).toBe(true);
  const channelLink = `https://discord.com/channels/${GUILD}/${CHANNEL.id}`;
  expect(listing.watched).toEqual([{ id: CHANNEL.id, kind: 'discord-channel', name: '#agents', link: channelLink, missing: NONE, entries: [{
    id: 'threads', name: 'replies in threads', link: channelLink, pulls: NONE, coveredBy: NONE,
    missing: "a message in the bot's threads is read only where it mentions the bot: turn on Message Content Intent at https://discord.com/developers/applications/1535369508280078396/bot",
  }] }]);
  expect(JSON.parse(listing.cursor).after).toEqual({ [CHANNEL.id]: '1582300000000000004' });
});

test('what is in a channel when it is first watched is not new, and the next read gives only what came after', async () => {
  const { discord, source } = make({ discord: FakeDiscord.documented() });
  const first = await list(source);
  expect(first.events).toEqual([]);
  const asked = discord.say({ text: `<@${BOT.id}> is the build green?` });
  discord.say({ text: 'lunch?' });
  const second = await list(source, Option.some(first.cursor));
  expect(second.events.map((e) => e.event.post)).toEqual([asked]);
  expect((await list(source, Option.some(second.cursor))).events).toEqual([]);
});

test('a reply that pings the bot is a comment, one that does not ping it is none, and a bot never is', async () => {
  const { discord, source } = make();
  const first = await list(source);
  const answer = discord.say({ by: BOT_AUTHOR, text: '🤖: - It is green.' });
  const pinged = discord.say({ by: SAM, text: 'and the tests?', replyTo: answer });
  discord.say({ by: SAM, text: 'thanks', replyTo: answer, ping: false });
  discord.say({ by: OTHER_BOT, text: `<@${BOT.id}> echo`, replyTo: answer });
  const [event, ...rest] = (await list(source, Option.some(first.cursor))).events.map((e) => e.event);
  expect(rest).toEqual([]);
  expect(event).toMatchObject({ post: pinged, kind: 'comment', text: 'and the tests?', conversation: [{ author: 'agent', text: '🤖: - It is green.' }, { author: 'Sam', text: 'and the tests?' }] });
});

test("a conversation reads up its chain of replies, and says so of a message the bot can't read", async () => {
  const { discord, source } = make();
  const first = await list(source);
  const said = discord.say({ by: SAM, text: 'the deploy failed' });
  const asked = discord.say({ text: `<@${BOT.id}> why?`, replyTo: said, ping: false });
  const answer = discord.say({ by: BOT_AUTHOR, text: '🤖: - The token expired.' });
  messageOf(discord, answer).message_reference = { message_id: asked };
  discord.say({ text: 'which one?', replyTo: answer });
  const events = (await list(source, Option.some(first.cursor))).events.map((e) => e.event);
  expect(events.map((e) => Option.getOrThrow(Option.fromNullOr(e.conversation)).map((p) => p.author))).toEqual([['Sam', 'Alex'], ['Sam', 'Alex', 'agent', 'Alex']]);
  expect(head(Option.getOrThrow(Option.fromNullOr(head(events).conversation))).text).toBe("(the bot can't read this message: it doesn't mention the bot)");
});

test('a clanker APPROVED in reply to the bot\'s plan approves that plan; a "yes", in a reply that pings the bot or beside its mention, is a comment', async () => {
  const { discord, source } = make();
  const first = await list(source);
  const asked = discord.say({ text: `<@${BOT.id}> rename the channel` });
  const plan = discord.say({ by: BOT_AUTHOR, text: '🤖: **Plan**\n- Rename #agents to #bots.' });
  messageOf(discord, plan).message_reference = { message_id: asked };
  const yes = discord.say({ text: 'yes', replyTo: plan });
  const approved = discord.say({ text: 'clanker APPROVED', replyTo: plan });
  const other = discord.say({ text: `<@${BOT.id}> yes` });
  const events = (await list(source, Option.some(first.cursor))).events.map((e) => e.event);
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
  const first = await list(source);
  const asked = discord.say({ text: `<@${BOT.id}> write it all out` });
  const event = head((await list(source, Option.some(first.cursor))).events).event;
  const words = `🤖: ${'- I did not ping @everyone.\n'.repeat(100)}- I finished.`;
  const made = await run(() => source.reply(event, words));
  const posted = discord.botMessages();
  expect(posted.length).toBe(2);
  expect(posted.every((m) => Option.contains(Option.flatMap(Option.fromUndefinedOr(m.message_reference), (ref) => Option.fromUndefinedOr(ref.message_id)), asked) && m.content.length <= MAX_MESSAGE_LENGTH)).toBe(true);
  expect(discord.posted.every((p) => JSON.stringify((p.body as { allowed_mentions: unknown }).allowed_mentions) === '{"parse":[],"replied_user":true}')).toBe(true);
  expect(made).toMatchObject({ post: head(posted).id, url: link(head(posted).id), mine: true });
  const thread = await run(() => source.thread(event));
  expect(thread.map((p) => ({ post: p.post, mine: p.mine }))).toEqual([{ post: asked, mine: false }, { post: head(posted).id, mine: true }]);
  // What post-once compares to find a post an earlier try made.
  expect(sameWords(at(thread, 1).text, words)).toBe(true);
  const plan = await run(() => source.reply(event, '🤖: **Plan**\n- Do it.'));
  expect((await run(() => source.thread(event))).map((p) => p.post)).toEqual([asked, head(posted).id, plan.post]);
});

test.each([
  { name: 'thread message', nativeReply: false },
  { name: 'native reply', nativeReply: true },
])('every part of a $name suppresses previews and preserves links and mentions', async ({ nativeReply }) => {
  const { discord, source } = make();
  if (nativeReply) discord.permissions = PERMISSIONS_WITHOUT_THREADS;
  const first = await list(source);
  const asked = discord.say({ text: `<@${BOT.id}> where are the release notes?` });
  const event = head((await list(source, Option.some(first.cursor))).events).event;
  const prefix = '🤖: - @everyone '.padEnd(MAX_MESSAGE_LENGTH - 12, 'x');
  const links = '[the release notes](<https://example.org/notes>) or https://example.org/build';
  await run(() => source.reply(event, `${prefix} ${links}`));
  expect(discord.posted.map((p) => p.body)).toEqual([prefix, links].map((content) => ({
    content, flags: 4,
    ...(nativeReply
      ? { message_reference: { message_id: asked, fail_if_not_exists: true }, allowed_mentions: { parse: [], replied_user: true } }
      : { allowed_mentions: { parse: [] } }),
  })));
});

test('a reply to a message that is gone is refused, and posts nothing', async () => {
  const { discord, source } = make();
  const first = await list(source);
  const asked = discord.say({ text: `<@${BOT.id}> hello` });
  const event = head((await list(source, Option.some(first.cursor))).events).event;
  const messages = channelOf(discord, CHANNEL.id).messages;
  messages.splice(messages.findIndex((m) => m.id === asked), 1);
  const got = await tried(() => source.reply(event, '🤖: - I received your message.'));
  expect(Result.isFailure(got) && got.failure._tag).toBe('Refused');
  expect(discord.botMessages()).toEqual([]);
  const thread = await tried(() => source.thread(event));
  expect(Result.isFailure(thread) && thread.failure.plain).toBe('the message is no longer in the channel');
});

test('👀 shows on each queued comment until its reply is recorded, through a restart, and never on one not queued here', async () => {
  const { discord, source, file } = make();
  const first = await list(source);
  const asked = discord.say({ text: `<@${BOT.id}> one` });
  const before = discord.say({ text: `<@${BOT.id}> not queued` });
  const second = await list(source, Option.some(first.cursor));
  const key = keyOf({ of: 'discord', id: `${CHANNEL.id}/${asked}` });
  const queued = new Set([key]);
  const answered = new Set<string>();
  const show = (s: DiscordChannelSource) => run(() => s.showReceived({ *desired(k) { return !queued.has(k) ? 'ignore' : answered.has(k) ? 'clear' : 'show'; }, requested: () => function* () {} }));
  expect(await show(source)).toEqual({ changed: 1, failed: [] });
  expect([...messageOf(discord, asked).bot_reactions]).toEqual(['👀']);
  expect([...messageOf(discord, before).bot_reactions]).toEqual([]);
  // A restarted daemon: a new source, from the cursor the store kept.
  const restarted = new DiscordChannelSource({ channels: [{ kind: 'discord-channel', channel: CHANNEL.id }], tag: 'clanker' }, new DiscordApi({ client: discord.client(), tokenFile: file }));
  const third = await list(restarted, Option.some(second.cursor));
  expect(await show(restarted)).toEqual({ changed: 0, failed: [] });
  answered.add(key);
  const fourth = await list(restarted, Option.some(third.cursor));
  expect(await show(restarted)).toEqual({ changed: 1, failed: [] });
  expect([...messageOf(discord, asked).bot_reactions]).toEqual([]);
  // Seen right, it is looked at no more.
  const fifth = await list(restarted, Option.some(fourth.cursor));
  expect(JSON.parse(fifth.cursor).looking).toEqual([]);
});

test('a channel the bot may not read, or is not in, says why, and the others are read', async () => {
  const discord = new FakeDiscord();
  discord.channels.set('42', { channel: { ...CHANNEL, id: '42', name: 'secret' }, messages: [] });
  discord.forbidden.add('42');
  const { source } = make({ discord, channels: [CHANNEL.id, '42', '43'] });
  const first = await list(source);
  expect(first.watched.map((p) => [p.id, p.missing])).toEqual([
    [CHANNEL.id, NONE],
    ['42', "the bot can't read this channel: it needs View Channel and Read Message History there"],
    ['43', "the channel is not there, or the bot isn't in it"],
  ]);
  discord.forbidden.delete('42');
  discord.say({ channel: '42', text: `<@${BOT.id}> from before the bot could read it` });
  // Readable at last: what is there is from before.
  const second = await list(source, Option.some(first.cursor));
  expect(second.events).toEqual([]);
  discord.say({ channel: '42', text: `<@${BOT.id}> now` });
  expect((await list(source, Option.some(second.cursor))).events.map((e) => e.event.title)).toEqual(['#secret']);
});

test('more messages than one listing gives are all read', async () => {
  const { discord, source } = make();
  const first = await list(source);
  for (let i = 0; i < 250; i++) discord.say({ text: i % 50 === 0 ? `<@${BOT.id}> number ${i}` : `chatter ${i}` });
  expect((await list(source, Option.some(first.cursor))).events.map((e) => e.event.text)).toEqual([0, 50, 100, 150, 200].map((i) => `@clanker number ${i}`));
});

test("a limit reached is waited out as Discord's answer says, and read again", async () => {
  const { discord, source } = make();
  const first = await list(source);
  discord.say({ text: `<@${BOT.id}> hi` });
  discord.limited = 2;
  expect((await list(source, Option.some(first.cursor))).events.length).toBe(1);
});

test('no token says where to set one, and a token Discord refuses says to set a new one', async () => {
  const none = await tried(() => make({ token: Option.none() }).source.newSince(Option.none()));
  expect(Result.isFailure(none) && none.failure).toMatchObject({ _tag: 'SignInExpired' });
  expect(Result.isFailure(none) && 'plain' in none.failure && none.failure.plain).toStartWith('Discord has no bot token on this machine: set one on the skill-sync dashboard, or put it in ');
  const { source, file } = make({ token: Option.some('a-token-discord-refuses') });
  const refused = await tried(() => source.newSince(Option.none()));
  expect(Result.isFailure(refused) && 'plain' in refused.failure && refused.failure.plain).toBe(`Discord refused the bot token in ${file}: set a new one on the skill-sync dashboard`);
});

test('the bot the dashboard shows: none, who Discord says it is, or why Discord refuses it', async () => {
  const discord = new FakeDiscord();
  const of = (file: string) => run(() => discordBotOf({ client: discord.client(), tokenFile: file }));
  expect(await of(path.join(root, 'no-such-token'))).toEqual({ state: 'none' });
  expect(await of(tokenFile(Option.some(TOKEN)))).toEqual({ state: 'valid', name: 'Jive', applicationId: '1535369508280078396' });
  expect((await of(tokenFile(Option.some('refused')))).state).toBe('invalid');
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
  const first = await list(source);
  const starter = discord.say({ text: `<@${BOT.id}> check this` });
  const second = await list(source, Option.some(first.cursor));
  const channelEvent = head(second.events).event;
  expect(source.acceptsReminder(channelEvent)).toBe(true);
  expect(source.acceptsReminder({ ...channelEvent, ref: '{' })).toBe(false);
  await run(() => source.reply(channelEvent, '🤖: - I checked it.'));
  discord.say({ channel: starter, text: `<@${BOT.id}> and the other one?` });
  const third = await list(source, Option.some(second.cursor));
  const threadEvent = head(third.events).event;
  expect(source.acceptsReminder(threadEvent)).toBe(true);
  channelOf(discord, starter).channel.thread_metadata.archived = true;
  await list(source, Option.some(third.cursor));
  expect(source.acceptsReminder(threadEvent)).toBe(false);
  discord.forbidden.add(CHANNEL.id);
  await list(source, Option.some(third.cursor));
  expect(source.acceptsReminder(channelEvent)).toBe(false);
});

test('Discord settings, kind, message, and reply-part helpers handle absent and boundary values', () => {
  expect(channelOfLink(' 1582289554248048710 ')).toEqual(Option.some('1582289554248048710'));
  expect(channelOfLink('https://discord.com/channels/@me/1582289554248048710')).toEqual(Option.some('1582289554248048710'));
  expect(channelOfLink('https://ptb.discord.com/channels/123/456/789')).toEqual(Option.some('456'));
  expect(channelOfLink('https://canary.discordapp.com/channels/123/456/')).toEqual(Option.some('456'));
  expect(channelOfLink('http://discord.com/channels/123/456')).toEqual(Option.none());
  expect(channelOfLink('https://example.com/channels/123/456')).toEqual(Option.none());

  expect(discordLink({ guild: Option.none(), channel: '456' })).toBe('https://discord.com/channels/@me/456');
  expect(discordLink({ guild: Option.some('123'), channel: '456', message: '789' })).toBe('https://discord.com/channels/123/456/789');

  expect(nameOf({ id: '1', username: 'sam', global_name: NONE })).toBe('sam');
  expect(nameOf({ id: '1', username: 'sam', global_name: 'Sam' })).toBe('Sam');
  const msg = {
    id: '10', channel_id: '456', author: ALEX, content: `<@${BOT.id}> ping <@${SAM.id}> and <@999>`,
    type: 0, mentions: [SAM],
  };
  expect(textOf({ message: msg, bot: BOT.id, tag: 'clanker' })).toBe('@clanker ping @Sam and <@999>');

  const grouped = postsOf({
    bot: BOT.id,
    messages: [
      { id: '1', channel_id: '456', author: BOT, content: '🤖: part 1', type: 0, mentions: [] },
      { id: '2', channel_id: '456', author: BOT, content: 'part 2', type: 0, mentions: [] },
      { id: '3', channel_id: '456', author: BOT, content: '🤖: next reply', type: 0, mentions: [], message_reference: { message_id: '9' } },
    ],
  });
  expect(grouped.map((p) => p.parts.map((m) => m.id))).toEqual([['1', '2'], ['3']]);
  expect(botReplies({
    bot: BOT.id,
    to: '9',
    messages: [
      { id: '3', channel_id: '456', author: BOT, content: '🤖: matched', type: 19, mentions: [], message_reference: { message_id: '9' } },
      { id: '4', channel_id: '456', author: BOT, content: '🤖: other', type: 19, mentions: [] },
    ],
  }).map((r) => r.first)).toEqual(['3']);

  expect(replyParts({ text: 'hello', footer: '' })).toEqual(['hello']);
  expect(replyParts({ text: 'hello', footer: '\n-- footer' })).toEqual(['hello\n-- footer']);
  const full = 'a'.repeat(MAX_MESSAGE_LENGTH - 2);
  expect(replyParts({ text: full, footer: '\n-- footer' })).toEqual([full, '-- footer']);

  const unnamed = discordChannelKind.watched(afterRead({
    kept: NONE,
    read: { id: '456', kind: 'discord-channel', name: NONE, missing: NONE, link: 'https://discord.com/channels/@me/456', entries: [] },
    at: 1,
  }));
  expect(unnamed).toMatchObject({ kind: 'discord-channel', channel: '456', threads: NONE });
  const rendered = discordChannelKind.lines({
    place: unnamed,
    line: ({ depth, name }) => `${depth}:${name}`,
  });
  expect(rendered).toEqual(['0:Discord channel 456']);
});
