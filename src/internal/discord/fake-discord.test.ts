/**
 * A FAKE DISCORD behind `fetch`, answering the requests the source makes in the shapes Discord's API reference gives
 * (`documented/`: shaped from the reference, not recorded, since no bot token was on the machine that wrote them). It keeps
 * what is written so a test can read it back, gives a listing newest first as Discord does, and lets only what Discord lets a
 * bot without the Message Content intent read: a message that mentions the bot, or its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Array as EffectArray, Option, Schema } from 'effect';
import { FakeService } from '../fakes/fake-fetch.test';
import { BOT_PERMISSIONS, DISCORD_PERMISSION } from './permissions';

const documented = (file: string): { readonly path: string; readonly json: any; readonly status?: number; readonly headers?: Record<string, string> } =>
  JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'documented', file), 'utf8'));

export const BOT = documented('users-me.json').json as { id: string; username: string };
export const CHANNEL = documented('channel.json').json as { id: string; guild_id: string; name: string };
export const GUILD = CHANNEL.guild_id;
export const ALEX = { id: '100000000000000001', username: 'ozyman42', global_name: 'Alex' };
export const SAM = { id: '200000000000000002', username: 'sam', global_name: 'Sam' };
const NONE = Option.getOrNull(Option.none());
export const OTHER_BOT = { id: '400000000000000004', username: 'other-bot', global_name: NONE, bot: true };
/** The bot's own role in the server, beside @everyone's. */
export const BOT_ROLE = '500000000000000005';
const BOT_USER = { ...BOT, global_name: NONE, bot: true };

type WireNull = typeof NONE;

export interface FakeMessage {
  id: string;
  channel_id: string;
  timestamp?: string | WireNull;
  edited_timestamp?: string;
  attachments?: ReadonlyArray<{ readonly id: string; readonly filename: string; readonly description?: string; readonly size?: number }>;
  type: number;
  content: string;
  author: { id: string; username: string; global_name: string | WireNull; bot?: boolean };
  mentions: Array<{ id: string; username: string; global_name: string | WireNull; bot?: boolean }>;
  message_reference?: { message_id?: string; channel_id?: string };
  /** Which emoji the bot has on it. */
  bot_reactions: Set<string>;
  /** Who else reacted, by emoji. */
  reactions_by?: Map<string, Array<FakeMessage['author']>>;
}

export class FakeDiscord extends FakeService {
  readonly channels = new Map<string, { readonly channel: any; readonly messages: FakeMessage[] }>();
  /** Channels the bot is in but may not read. */
  readonly forbidden = new Set<string>();
  /** A 429 for the next this many requests, as Discord answers one. */
  limited = 0;
  /** What the bot's role allows in the server, as Discord's permission field. */
  permissions = String(BOT_PERMISSIONS);
  /** Whether the bot may read every message's words: the Message Content intent. */
  readsEveryMessage = false;
  /** Discord can return microseconds on archive and truncate the same instant to milliseconds on subsequent reads. */
  archiveTimes = { patch: '2026-12-15T10:00:03.000134+00:00', get: '2026-12-15T10:00:03.000000+00:00' };
  private next = 1582300000000000100n;

  constructor() {
    super('https://discord.com', async (request) => this.answer(request));
    this.tokens.clear();
    this.tokens.add('bot-token');
    this.channels.set(CHANNEL.id, { channel: CHANNEL, messages: [] });
  }

  /** The documented page of messages, in the channel as it was then: a join, someone's unread message, a comment and another bot's mention. */
  static documented(): FakeDiscord {
    const discord = new FakeDiscord();
    const page = documented('messages-after.json').json as Array<any>;
    Option.getOrThrow(Option.fromUndefinedOr(discord.channels.get(CHANNEL.id))).messages.push(...page.reverse().map((m) => ({ ...m, mentions: m.mentions, bot_reactions: new Set<string>() })));
    return discord;
  }

  /** Someone writes in a channel: a mention of the bot is `<@bot>`, of anyone else `<@id>`. Returns its id. */
  say(input: { readonly by?: FakeMessage['author']; readonly text: string; readonly replyTo?: string; readonly channel?: string; readonly ping?: boolean }): string {
    const channel = Option.getOrElse(Option.fromUndefinedOr(input.channel), () => CHANNEL.id);
    const messages = Option.getOrThrow(Option.fromUndefinedOr(this.channels.get(channel))).messages;
    const replied = Option.flatMap(Option.fromUndefinedOr(input.replyTo), (replyTo) => EffectArray.findFirst(messages, (m) => m.id === replyTo));
    const mentioned = [...input.text.matchAll(/<@!?(\d+)>/g)].flatMap((m) => Option.toArray(EffectArray.get(m, 1)));
    // A reply pings the author of what it replies to unless that is turned off.
    if (Option.isSome(replied) && input.ping !== false) mentioned.push(replied.value.author.id);
    const users = [BOT_USER, ALEX, SAM, OTHER_BOT].filter((u) => mentioned.includes(u.id));
    const id = String(this.next++);
    messages.push({
      id, channel_id: channel, type: Option.isNone(replied) ? 0 : 19, content: input.text,
      author: Option.getOrElse(Option.fromUndefinedOr(input.by), () => ALEX), mentions: users,
      timestamp: '2026-12-15T10:00:00.000000+00:00',
      ...Option.match(replied, { onNone: () => ({}), onSome: (msg) => ({ message_reference: { message_id: msg.id } }) }), bot_reactions: new Set(),
    });
    return id;
  }

  messageOption(id: string): Option.Option<FakeMessage> {
    for (const { messages } of this.channels.values()) {
      const found = EffectArray.findFirst(messages, (m) => m.id === id);
      if (Option.isSome(found)) return found;
    }
    return Option.none();
  }

  message(id: string) {
    return Option.getOrUndefined(this.messageOption(id));
  }

  /** Someone reacts to a message with an emoji. */
  react(input: { readonly message: string; readonly emoji: string; readonly by: FakeMessage['author'] }): void {
    const message = Option.getOrThrow(this.messageOption(input.message));
    const reactionsBy = Option.getOrElse(Option.fromUndefinedOr(message.reactions_by), () => new Map<string, Array<FakeMessage['author']>>());
    message.reactions_by = reactionsBy;
    reactionsBy.set(input.emoji, [...Option.getOrElse(Option.fromUndefinedOr(reactionsBy.get(input.emoji)), () => []), input.by]);
  }

  /** The messages in a channel or thread, oldest first. */
  messagesIn(channel: string): ReadonlyArray<FakeMessage> {
    return Option.match(Option.fromUndefinedOr(this.channels.get(channel)), { onNone: () => [], onSome: (entry) => entry.messages });
  }

  private allows(bit: bigint): boolean {
    return (BigInt(this.permissions) & bit) === bit;
  }

  /** The bot's messages, oldest first. */
  botMessages(): ReadonlyArray<FakeMessage> {
    return [...this.channels.values()].flatMap((c) => c.messages).filter((m) => m.author.id === BOT.id);
  }

  private async answer(request: Request): Promise<Response> {
    if (this.limited > 0) {
      this.limited -= 1;
      const limited = documented('rate-limited.json');
      return Response.json(limited.json, { status: 429, headers: { ...limited.headers, 'retry-after': '0.01' } });
    }
    const url = new URL(request.url);
    const p = url.pathname;
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    const notFound = json({ message: 'Unknown Channel', code: 10003 }, 404);
    const lastId = (messages: ReadonlyArray<FakeMessage>) => Option.getOrNull(Option.map(EffectArray.last(messages), (msg) => msg.id));
    if (request.method === 'GET' && p === '/api/v10/users/@me') return json(documented('users-me.json').json);
    if (request.method === 'GET' && p === '/api/v10/oauth2/applications/@me') return json({ ...documented('application-me.json').json, flags: this.readsEveryMessage ? 1 << 19 : 0 });
    const guildMatch = Option.fromNullOr(/^\/api\/v10\/guilds\/(\d+)\/(.+)$/.exec(p));
    if (Option.isSome(guildMatch) && request.method === 'GET') {
      const guildId = Option.getOrThrow(EffectArray.get(guildMatch.value, 1));
      const guildRest = Option.getOrThrow(EffectArray.get(guildMatch.value, 2));
      if (guildId !== GUILD) return json({ message: 'Unknown Guild', code: 10004 }, 404);
      if (guildRest === `members/${BOT.id}`) return json({ user: BOT_USER, nick: NONE, roles: [BOT_ROLE], joined_at: '2026-12-15T09:00:00.000000+00:00', deaf: false, mute: false, flags: 0 });
      if (guildRest === 'roles') return json([
        { id: GUILD, name: '@everyone', permissions: '0', position: 0, color: 0, hoist: false, managed: false, mentionable: false, flags: 0 },
        { id: BOT_ROLE, name: 'Jive', permissions: this.permissions, position: 1, color: 0, hoist: false, managed: true, mentionable: false, flags: 0 },
      ]);
      // Threads are ordered by id, newest first, as Discord gives them.
      if (guildRest === 'threads/active') return json({ threads: [...this.channels.values()]
        .filter(({ channel }) => channel.type === 11 && !Option.exists(Option.fromNullishOr(channel.thread_metadata), (meta) => Boolean(meta.archived)))
        .map(({ channel, messages }) => ({ ...channel, last_message_id: lastId(messages) })).reverse(), members: [] });
      return notFound;
    }
    const channelMatch = Option.fromNullOr(/^\/api\/v10\/channels\/(\d+)(.*)$/.exec(p));
    if (Option.isNone(channelMatch)) return notFound;
    const channelId = Option.getOrThrow(EffectArray.get(channelMatch.value, 1));
    const maybeFound = Option.fromUndefinedOr(this.channels.get(channelId));
    if (Option.isNone(maybeFound)) return notFound;
    const found = maybeFound.value;
    if (this.forbidden.has(channelId)) return json({ message: 'Missing Access', code: 50001 }, 403);
    const rest = Option.getOrThrow(EffectArray.get(channelMatch.value, 2));
    if (request.method === 'GET' && rest === '') return json(found.channel.type === 11
      ? { ...found.channel, last_message_id: lastId(found.messages) } : found.channel);
    if (request.method === 'DELETE' && rest === '') {
      if (found.channel.type === 11 && !this.allows(1n << 34n)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
      this.channels.delete(channelId);
      return json(found.channel);
    }
    if (request.method === 'PATCH' && rest === '') {
      if (found.channel.type !== 11 || found.channel.owner_id !== BOT.id || found.channel.thread_metadata.locked ||
          !this.allows(1n << 38n)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
      const edit = await request.json();
      const maybeRename = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.NonEmptyString }), { onExcessProperty: 'error' })(edit);
      if (Option.isSome(maybeRename) && !found.channel.thread_metadata.archived) {
        found.channel.name = maybeRename.value.name;
        return json(found.channel);
      }
      if (JSON.stringify(edit) !== '{"archived":true}') return json({ message: 'Unexpected edit' }, 400);
      found.channel.thread_metadata.archived = true;
      found.channel.thread_metadata.archive_timestamp = this.archiveTimes.get;
      return json({ ...found.channel, last_message_id: lastId(found.messages),
        thread_metadata: { ...found.channel.thread_metadata, archive_timestamp: this.archiveTimes.patch } });
    }
    if (request.method === 'GET' && rest === '/messages') {
      const limit = Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get('limit')), () => '50'));
      const after = Option.fromNullOr(url.searchParams.get('after'));
      const before = Option.fromNullOr(url.searchParams.get('before'));
      const sorted = found.messages;
      const page = Option.match(after, {
        onSome: (afterId) => sorted.filter((x) => BigInt(x.id) > BigInt(afterId)).slice(0, limit),
        onNone: () => Option.match(before, {
          onSome: (beforeId) => sorted.filter((x) => BigInt(x.id) < BigInt(beforeId)).slice(-limit),
          onNone: () => sorted.slice(-limit),
        }),
      });
      return json(page.reverse().map((x) => this.shape(x)));
    }
    const getMessageMatch = Option.fromNullOr(/^\/messages\/(\d+)$/.exec(rest));
    if (Option.isSome(getMessageMatch) && request.method === 'GET') {
      const messageId = Option.getOrThrow(EffectArray.get(getMessageMatch.value, 1));
      return Option.match(EffectArray.findFirst(found.messages, (x) => x.id === messageId), {
        onNone: () => json({ message: 'Unknown Message', code: 10008 }, 404),
        onSome: (message) => json(this.shape(message)),
      });
    }
    const createThreadMatch = Option.fromNullOr(/^\/messages\/(\d+)\/threads$/.exec(rest));
    if (Option.isSome(createThreadMatch) && request.method === 'POST') {
      if (!this.allows(1n << 35n)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
      const messageId = Option.getOrThrow(EffectArray.get(createThreadMatch.value, 1));
      const maybeMessage = EffectArray.findFirst(found.messages, (x) => x.id === messageId);
      if (Option.isNone(maybeMessage)) return json({ message: 'Unknown Message', code: 10008 }, 404);
      const message = maybeMessage.value;
      if (this.channels.has(message.id)) return json({ message: 'A thread has already been created for this message', code: 160004 }, 400);
      const body = await request.json() as { name: string; auto_archive_duration?: number };
      const thread = {
        id: message.id, type: 11, guild_id: GUILD, parent_id: channelId, owner_id: BOT.id, name: body.name, last_message_id: NONE, message_count: 0, member_count: 1,
        rate_limit_per_user: 0, flags: 0, thread_metadata: { archived: false, auto_archive_duration: Option.getOrElse(Option.fromUndefinedOr(body.auto_archive_duration), () => 1440), archive_timestamp: '2026-12-15T10:00:00.000000+00:00', locked: false },
      };
      this.channels.set(thread.id, { channel: thread, messages: [] });
      // Discord writes, in the bot's name, the thread's starter message, and its notice in the channel that the thread was started.
      Option.getOrThrow(Option.fromUndefinedOr(this.channels.get(thread.id))).messages.push({ id: String(this.next++), channel_id: thread.id, type: 21, content: '', author: BOT_USER, mentions: [], message_reference: { message_id: message.id, channel_id: channelId }, bot_reactions: new Set() });
      found.messages.push({ id: String(this.next++), channel_id: channelId, type: 18, content: body.name, author: BOT_USER, mentions: [], message_reference: { channel_id: thread.id }, bot_reactions: new Set() });
      return json(thread, 201);
    }
    if (Option.isSome(getMessageMatch) && request.method === 'DELETE') {
      const messageId = Option.getOrThrow(EffectArray.get(getMessageMatch.value, 1));
      const maybeAt = EffectArray.findFirstIndex(found.messages, (x) => x.id === messageId);
      if (Option.isNone(maybeAt)) return json({ message: 'Unknown Message', code: 10008 }, 404);
      const target = Option.getOrThrow(EffectArray.get(found.messages, maybeAt.value));
      if (target.author.id !== BOT.id && !this.allows(DISCORD_PERMISSION.MANAGE_MESSAGES)) {
        return json({ message: 'Missing Permissions', code: 50013 }, 403);
      }
      found.messages.splice(maybeAt.value, 1);
      return new Response(NONE, { status: 204 });
    }
    const reactionsMatch = Option.fromNullOr(/^\/messages\/(\d+)\/reactions\/([^/]+)$/.exec(rest));
    if (Option.isSome(reactionsMatch) && request.method === 'GET') {
      const messageId = Option.getOrThrow(EffectArray.get(reactionsMatch.value, 1));
      const maybeMessage = EffectArray.findFirst(found.messages, (x) => x.id === messageId);
      if (Option.isNone(maybeMessage)) return json({ message: 'Unknown Message', code: 10008 }, 404);
      const message = maybeMessage.value;
      const emoji = decodeURIComponent(Option.getOrThrow(EffectArray.get(reactionsMatch.value, 2)));
      const byEmoji = Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(message.reactions_by), (map) => Option.fromUndefinedOr(map.get(emoji))), () => []);
      const users = [...(message.bot_reactions.has(emoji) ? [BOT_USER] : []), ...byEmoji];
      const after = BigInt(Option.getOrElse(Option.fromNullOr(url.searchParams.get('after')), () => '0'));
      const limit = Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get('limit')), () => '25'));
      return json(users.filter((u) => BigInt(u.id) > after).sort((a, b) => Number(BigInt(a.id) - BigInt(b.id))).slice(0, limit));
    }
    if (request.method === 'POST' && rest === '/messages') {
      if (found.channel.type === 11 && !this.allows(1n << 38n)) return json({ message: 'Missing Permissions', code: 50013 }, 403);
      const isMultipart = Option.exists(Option.fromNullOr(request.headers.get('content-type')), (ct) => ct.startsWith('multipart/form-data'));
      const form: Option.Option<Awaited<ReturnType<Request['formData']>>> = isMultipart ? Option.some(await request.formData()) : Option.none();
      const body = (Option.isSome(form) ? JSON.parse(String(form.value.get('payload_json'))) : await request.json()) as {
        attachments?: Array<{ id: number; filename: string; description: string }>; content: string; message_reference?: { message_id: string; fail_if_not_exists?: boolean }; allowed_mentions?: unknown };
      if (body.content.length > 2000) return json({ message: 'Invalid Form Body', code: 50035 }, 400);
      const to = Option.map(Option.fromUndefinedOr(body.message_reference), (ref) => ref.message_id);
      if (Option.isSome(to) && !found.messages.some((x) => x.id === to.value)) return json({ message: 'Invalid Form Body', code: 50035, errors: { message_reference: 'Unknown message' } }, 400);
      const id = this.say({ by: BOT_USER, text: body.content, channel: channelId, ...Option.match(to, { onNone: () => ({}), onSome: (replyTo) => ({ replyTo }) }), ping: false });
      const created = Option.getOrThrow(this.messageOption(id));
      if (Option.isSome(form) && body.attachments) created.attachments = body.attachments.map(a => {
        const file = form.value.get('files[' + a.id + ']');
        if (!(file instanceof Blob) || !file.type.startsWith('image/')) throw new Error('missing uploaded image');
        return { id: String(a.id), filename: a.filename, description: a.description, size: file.size };
      });
      this.posted.push({ id, body });
      return json(this.shape(created));
    }
    const myReactionMatch = Option.fromNullOr(/^\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(rest));
    if (Option.isSome(myReactionMatch) && (request.method === 'PUT' || request.method === 'DELETE')) {
      const messageId = Option.getOrThrow(EffectArray.get(myReactionMatch.value, 1));
      const maybeMessage = EffectArray.findFirst(found.messages, (x) => x.id === messageId);
      if (Option.isNone(maybeMessage)) return json({ message: 'Unknown Message', code: 10008 }, 404);
      const emoji = decodeURIComponent(Option.getOrThrow(EffectArray.get(myReactionMatch.value, 2)));
      if (request.method === 'PUT') maybeMessage.value.bot_reactions.add(emoji); else maybeMessage.value.bot_reactions.delete(emoji);
      return new Response(NONE, { status: 204 });
    }
    return notFound;
  }

  /** What was posted, with the body it was posted with. */
  readonly posted: Array<{ readonly id: string; readonly body: unknown }> = [];

  /** A message as Discord gives it to this bot: without the Message Content intent, only what mentions it, or is its own, has words. */
  private shape(message: FakeMessage, depth = 0): unknown {
    const readable = this.readsEveryMessage || message.author.id === BOT.id || message.mentions.some((u) => u.id === BOT.id);
    const maybeRef = Option.fromUndefinedOr(message.message_reference);
    const repliedTo = Option.flatMap(maybeRef, (ref) => Option.fromUndefinedOr(ref.message_id));
    const referenced = Option.flatMap(repliedTo, (id) => this.messageOption(id));
    const maybeReactionsBy = Option.fromUndefinedOr(message.reactions_by);
    const emoji = new Set([...message.bot_reactions, ...Option.match(maybeReactionsBy, { onNone: () => [], onSome: (map) => [...map.keys()] })]);
    return {
      id: message.id, channel_id: message.channel_id, type: message.type, content: readable ? message.content : '', author: message.author,
      mentions: message.mentions, mention_roles: [], mention_everyone: false,
      attachments: Option.getOrElse(Option.fromUndefinedOr(message.attachments), () => []), embeds: [], pinned: false, tts: false,
      timestamp: message.timestamp, edited_timestamp: Option.getOrNull(Option.fromUndefinedOr(message.edited_timestamp)),
      flags: Option.exists(Option.fromUndefinedOr(this.channels.get(message.id)), (entry) => entry.channel.parent_id === message.channel_id) ? 1 << 5 : 0, components: [],
      ...(emoji.size === 0 ? {} : { reactions: [...emoji].map((name) => {
        const extra = Option.getOrElse(Option.flatMap(maybeReactionsBy, (map) => Option.map(Option.fromUndefinedOr(map.get(name)), (list) => list.length)), () => 0);
        const count = (message.bot_reactions.has(name) ? 1 : 0) + extra;
        return { count, me: message.bot_reactions.has(name), me_burst: false, emoji: { id: NONE, name }, burst_colors: [], count_details: { burst: 0, normal: count } };
      }) }),
      ...Option.match(maybeRef, {
        onNone: () => ({}),
        onSome: (ref) => ({ message_reference: {
          type: 0,
          ...Option.match(repliedTo, { onNone: () => ({}), onSome: (message_id) => ({ message_id }) }),
          channel_id: Option.getOrElse(Option.fromUndefinedOr(ref.channel_id), () => message.channel_id),
          guild_id: GUILD,
        } }),
      }),
      // Discord includes the message replied to one level deep.
      ...(Option.isNone(repliedTo) || depth > 0 ? {} : {
        referenced_message: Option.match(referenced, { onNone: () => NONE, onSome: (msg) => this.shape(msg, depth + 1) }),
      }),
    };
  }
}
