/**
 * A FAKE DISCORD behind `fetch`, answering the requests the source makes in the shapes Discord's API reference gives
 * (`documented/`: shaped from the reference, not recorded, since no bot token was on the machine that wrote them). It keeps
 * what is written so a test can read it back, gives a listing newest first as Discord does, and lets only what Discord lets a
 * bot without the Message Content intent read: a message that mentions the bot, or its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FakeService } from '../../fakes/fake-fetch.test';

const documented = (file: string): { readonly path: string; readonly json: any; readonly status?: number; readonly headers?: Record<string, string> } =>
  JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'documented', file), 'utf8'));

export const BOT = documented('users-me.json').json as { id: string; username: string };
export const CHANNEL = documented('channel.json').json as { id: string; guild_id: string; name: string };
export const GUILD = CHANNEL.guild_id;
export const ALEX = { id: '100000000000000001', username: 'ozyman42', global_name: 'Alex' };
export const SAM = { id: '200000000000000002', username: 'sam', global_name: 'Sam' };
export const OTHER_BOT = { id: '400000000000000004', username: 'other-bot', global_name: null, bot: true };
const BOT_USER = { ...BOT, global_name: null, bot: true };

export interface FakeMessage {
  id: string;
  channel_id: string;
  type: number;
  content: string;
  author: { id: string; username: string; global_name: string | null; bot?: boolean };
  mentions: Array<{ id: string; username: string; global_name: string | null; bot?: boolean }>;
  message_reference?: { message_id: string };
  /** Which emoji the bot has on it. */
  bot_reactions: Set<string>;
}

export class FakeDiscord extends FakeService {
  readonly channels = new Map<string, { readonly channel: any; readonly messages: FakeMessage[] }>();
  /** Channels the bot is in but may not read. */
  readonly forbidden = new Set<string>();
  /** A 429 for the next this many requests, as Discord answers one. */
  limited = 0;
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
    discord.channels.get(CHANNEL.id)!.messages.push(...page.reverse().map((m) => ({ ...m, mentions: m.mentions, bot_reactions: new Set<string>() })));
    return discord;
  }

  /** Someone writes in a channel: a mention of the bot is `<@bot>`, of anyone else `<@id>`. Returns its id. */
  say(input: { readonly by?: FakeMessage['author']; readonly text: string; readonly replyTo?: string; readonly channel?: string; readonly ping?: boolean }): string {
    const channel = input.channel ?? CHANNEL.id;
    const messages = this.channels.get(channel)!.messages;
    const replied = input.replyTo === undefined ? undefined : messages.find((m) => m.id === input.replyTo);
    const mentioned = [...input.text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]!);
    // A reply pings the author of what it replies to unless that is turned off.
    if (replied !== undefined && input.ping !== false) mentioned.push(replied.author.id);
    const users = [BOT_USER, ALEX, SAM, OTHER_BOT].filter((u) => mentioned.includes(u.id));
    const id = String(this.next++);
    messages.push({
      id, channel_id: channel, type: replied === undefined ? 0 : 19, content: input.text, author: input.by ?? ALEX, mentions: users,
      ...(replied === undefined ? {} : { message_reference: { message_id: replied.id } }), bot_reactions: new Set(),
    });
    return id;
  }

  message(id: string): FakeMessage | undefined {
    for (const { messages } of this.channels.values()) for (const m of messages) if (m.id === id) return m;
    return undefined;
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
    let m: RegExpExecArray | null;
    if (request.method === 'GET' && p === '/api/v10/users/@me') return json(documented('users-me.json').json);
    if (request.method === 'GET' && p === '/api/v10/oauth2/applications/@me') return json(documented('application-me.json').json);
    if ((m = /^\/api\/v10\/channels\/(\d+)(.*)$/.exec(p)) === null) return notFound;
    const channelId = m[1]!;
    const found = this.channels.get(channelId);
    if (found === undefined) return notFound;
    if (this.forbidden.has(channelId)) return json({ message: 'Missing Access', code: 50001 }, 403);
    const rest = m[2]!;
    if (request.method === 'GET' && rest === '') return json(found.channel);
    if (request.method === 'GET' && rest === '/messages') {
      const limit = Number(url.searchParams.get('limit') ?? '50');
      const after = url.searchParams.get('after');
      const sorted = found.messages;
      const page = after === null ? sorted.slice(-limit) : sorted.filter((x) => BigInt(x.id) > BigInt(after)).slice(0, limit);
      return json(page.reverse().map((x) => this.shape(x)));
    }
    if ((m = /^\/messages\/(\d+)$/.exec(rest)) !== null && request.method === 'GET') {
      const message = found.messages.find((x) => x.id === m![1]);
      return message === undefined ? json({ message: 'Unknown Message', code: 10008 }, 404) : json(this.shape(message));
    }
    if (request.method === 'POST' && rest === '/messages') {
      const body = await request.json() as { content: string; message_reference?: { message_id: string; fail_if_not_exists?: boolean }; allowed_mentions?: unknown };
      if (body.content.length > 2000) return json({ message: 'Invalid Form Body', code: 50035 }, 400);
      const to = body.message_reference?.message_id;
      if (to !== undefined && !found.messages.some((x) => x.id === to)) return json({ message: 'Invalid Form Body', code: 50035, errors: { message_reference: 'Unknown message' } }, 400);
      const id = this.say({ by: BOT_USER, text: body.content, channel: channelId, ...(to === undefined ? {} : { replyTo: to }), ping: false });
      this.posted.push({ id, body });
      return json(this.shape(this.message(id)!));
    }
    if ((m = /^\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(rest)) !== null && (request.method === 'PUT' || request.method === 'DELETE')) {
      const message = found.messages.find((x) => x.id === m![1]);
      if (message === undefined) return json({ message: 'Unknown Message', code: 10008 }, 404);
      const emoji = decodeURIComponent(m[2]!);
      if (request.method === 'PUT') message.bot_reactions.add(emoji); else message.bot_reactions.delete(emoji);
      return new Response(null, { status: 204 });
    }
    return notFound;
  }

  /** What was posted, with the body it was posted with. */
  readonly posted: Array<{ readonly id: string; readonly body: unknown }> = [];

  /** A message as Discord gives it to this bot: without the Message Content intent, only what mentions it, or is its own, has words. */
  private shape(message: FakeMessage, depth = 0): unknown {
    const readable = message.author.id === BOT.id || message.mentions.some((u) => u.id === BOT.id);
    const referenced = message.message_reference === undefined ? undefined : this.message(message.message_reference.message_id);
    return {
      id: message.id, channel_id: message.channel_id, type: message.type, content: readable ? message.content : '', author: message.author,
      mentions: message.mentions, mention_roles: [], mention_everyone: false, attachments: [], embeds: [], pinned: false, tts: false,
      timestamp: '2026-12-15T10:00:00.000000+00:00', edited_timestamp: null, flags: 0, components: [],
      ...(message.bot_reactions.size === 0 ? {} : { reactions: [...message.bot_reactions].map((name) => ({ count: 1, me: true, me_burst: false, emoji: { id: null, name }, burst_colors: [], count_details: { burst: 0, normal: 1 } })) }),
      ...(message.message_reference === undefined ? {} : { message_reference: { type: 0, message_id: message.message_reference.message_id, channel_id: message.channel_id, guild_id: GUILD } }),
      // Discord includes the message replied to one level deep.
      ...(message.message_reference === undefined || depth > 0 ? {} : { referenced_message: referenced === undefined ? null : this.shape(referenced, depth + 1) }),
    };
  }
}
