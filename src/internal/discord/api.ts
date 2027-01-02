/**
 * DISCORD AS THE MACHINE'S BOT SEES IT, over its REST API (v10): the channels it is in, their messages, and the replies and
 * reactions it makes. Every answer that is not one is mapped to why (`SourceFailure`); a limit reached is waited out
 * (`HttpApi`), as Discord asks of every caller.
 */
import { Array as EffectArray, Effect, Option, pipe, Schema, String as EffectString } from 'effect';
import type { HttpClient } from 'effect/http';
import type { UploadedImage } from '../reply-images';
import { keyOf } from '../key';
import { HttpApi } from '../http-api';
import { SignInExpired, type SourceFailure } from '../service-failures';
import { FileSignIn } from '../sign-in';
import { version } from '../../../package.json';

export const SERVICE = 'Discord';
const ORIGIN = 'https://discord.com';
const BASE = `${ORIGIN}/api/v10`;
const SUPPRESS_EMBEDS = 1 << 2;
/** The most messages one listing gives. */
export const PAGE = 100;

export const User = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  global_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  bot: Schema.optionalKey(Schema.Boolean),
});
export type User = typeof User.Type;

const MessageFields = {
  id: Schema.String,
  channel_id: Schema.String,
  timestamp: Schema.optionalKey(Schema.NullOr(Schema.String)),
  edited_timestamp: Schema.optionalKey(Schema.NullOr(Schema.String)),
  attachments: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, filename: Schema.String, description: Schema.optionalKey(Schema.NullOr(Schema.String)), size: Schema.optionalKey(Schema.Finite) }))),
  flags: Schema.optionalKey(Schema.Finite),
  author: User,
  /** Empty where the bot may not read it: one that neither mentions it nor is its own, without the Message Content intent. */
  content: Schema.String,
  /** 0 a message, 19 a reply; any other is a notice Discord writes (a join, a pin). */
  type: Schema.Finite,
  mentions: Schema.Array(User),
  /** What a reply replies to; on Discord's notice that a thread was started, `channel_id` is that thread. */
  message_reference: Schema.optionalKey(Schema.Struct({ message_id: Schema.optionalKey(Schema.String), channel_id: Schema.optionalKey(Schema.String) })),
  reactions: Schema.optionalKey(Schema.Array(Schema.Struct({ count: Schema.optionalKey(Schema.Finite), me: Schema.Boolean,
    count_details: Schema.optionalKey(Schema.Struct({ normal: Schema.Finite, burst: Schema.Finite })),
    emoji: Schema.Struct({ id: Schema.optionalKey(Schema.NullOr(Schema.String)), name: Schema.NullOr(Schema.String) }) }))),
};
/** A message as a listing gives it, with the one it replies to where Discord includes it. */
export const Message = Schema.Struct({ ...MessageFields, referenced_message: Schema.optionalKey(Schema.NullOr(Schema.Struct(MessageFields))) });
export type Message = typeof Message.Type;
export type BaseMessage = Omit<Message, 'referenced_message'>;

export const Channel = Schema.Struct({
  id: Schema.String,
  type: Schema.Finite,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  guild_id: Schema.optionalKey(Schema.String),
  /** A thread's: who started it, and the channel it is in. */
  owner_id: Schema.optionalKey(Schema.String),
  thread_metadata: Schema.optionalKey(Schema.Struct({
    archived: Schema.Boolean, locked: Schema.Boolean, archive_timestamp: Schema.String,
  })),
  parent_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  last_message_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  permission_overwrites: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.Finite, allow: Schema.String, deny: Schema.String }))),
});
export type Channel = typeof Channel.Type;

const Application = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** Its public flags: whether it may read every message's words is among them (`MESSAGE_CONTENT`). */
  flags: Schema.optionalKey(Schema.Finite),
});
/** The flags that let a bot read the words of messages that don't mention it: for 100 servers or more, and for fewer. */
export const MESSAGE_CONTENT = { everywhere: 1 << 18, limited: 1 << 19 } as const;

const Member = Schema.Struct({ roles: Schema.Array(Schema.String) });
const Role = Schema.Struct({ id: Schema.String, permissions: Schema.String });
const ActiveThreads = Schema.Struct({ threads: Schema.Array(Channel) });

/** What `skill-sync watching` says of a bot token Discord refuses: where a new one is set. */
const refusedToken = (file: string) => `${SERVICE} refused the bot token in ${file}: set a new one on the skill-sync dashboard`;

export class DiscordApi {
  private readonly api: HttpApi;
  /** What a missing token is called, apart from one Discord refuses. */
  private readonly missing: string;

  constructor(private readonly input: { readonly client: HttpClient.HttpClient; readonly tokenFile: string }) {
    this.missing = `${SERVICE} has no bot token on this machine: set one on the skill-sync dashboard, or put it in ${input.tokenFile}`;
    const signIn = new FileSignIn({ service: SERVICE, file: input.tokenFile, missing: this.missing });
    // Discord asks every bot to say what it is in this form.
    this.api = new HttpApi({ service: SERVICE, origin: ORIGIN, scheme: 'Bot', headers: { 'user-agent': `DiscordBot (https://github.com/jive-sh/skill-sync, ${version})` }, client: input.client, signIn });
  }

  /** The bot's own account. */
  *me(): Effect.fn.Return<User, SourceFailure> {
    return yield* this.get('/users/@me', User);
  }

  /** The bot's application, whose id an invite link names. */
  *application(): Effect.fn.Return<typeof Application.Type, SourceFailure> {
    return yield* this.get('/oauth2/applications/@me', Application);
  }

  *channel(channel: string): Effect.fn.Return<Channel, SourceFailure> {
    return yield* this.get(`/channels/${channel}`, Channel);
  }

  /** Each new attempt must first compare the current title with the one delivered. */
  *renameThread(input: { thread: string; name: string }): Effect.fn.Return<Channel, SourceFailure> {
    const { body } = yield* this.mapped(this.api.send({
      method: 'PATCH', url: `${BASE}/channels/${input.thread}`, body: { name: input.name }, retry: false,
    }, Channel));
    return body;
  }

  /** Retry only after checking the thread again. A follow-up may arrive during a rate-limit wait. */
  *archive(thread: string): Effect.fn.Return<Channel, SourceFailure> {
    const { body } = yield* this.mapped(this.api.send({
      method: 'PATCH', url: `${BASE}/channels/${thread}`, body: { archived: true }, retry: false,
    }, Channel));
    return body;
  }

  /** Never replay DELETE inside the HTTP client. Each attempt needs a fresh settlement check. */
  *deleteThread(thread: string): Effect.fn.Return<void, SourceFailure> {
    yield* this.mapped(this.api.act({ method: 'DELETE', url: `${BASE}/channels/${thread}`, retry: false }));
  }

  /** A channel or thread; none where it is not there. A thread started from a message has that message's id. */
  *findChannel(channel: string): Effect.fn.Return<Option.Option<Channel>, SourceFailure> {
    return yield* this.found(`/channels/${channel}`, Channel);
  }

  /** One message; none where it is gone. */
  *message(input: { readonly channel: string; readonly message: string }): Effect.fn.Return<Option.Option<Message>, SourceFailure> {
    return yield* this.found(`/channels/${input.channel}/messages/${input.message}`, Message);
  }

  /** The `limit` messages before one, oldest first. */
  *messagesBefore(input: { readonly channel: string; readonly before: string; readonly limit: number }): Effect.fn.Return<ReadonlyArray<Message>, SourceFailure> {
    const page = yield* this.get(`/channels/${input.channel}/messages?before=${input.before}&limit=${Math.min(input.limit, PAGE)}`, Schema.Array(Message));
    return [...page].sort((a, b) => compareSnowflakes(a.id, b.id));
  }

  /** The bot's roles in a server, and what each of the server's roles allows: what it may do in a channel follows from them. */
  *rolesInServer(input: { readonly guild: string; readonly bot: string }): Effect.fn.Return<{ readonly member: ReadonlyArray<string>; readonly roles: ReadonlyArray<typeof Role.Type> }, SourceFailure> {
    const member = yield* this.get(`/guilds/${input.guild}/members/${input.bot}`, Member);
    return { member: member.roles, roles: yield* this.get(`/guilds/${input.guild}/roles`, Schema.Array(Role)) };
  }

  /** Every thread in a server that is not archived: one gets a message, and is not archived again until it goes quiet. */
  *activeThreads(guild: string): Effect.fn.Return<ReadonlyArray<Channel>, SourceFailure> {
    return (yield* this.get(`/guilds/${guild}/threads/active`, ActiveThreads)).threads;
  }

  /** Starts a public thread on a message; the thread has the message's id. */
  *startThread(input: { readonly channel: string; readonly message: string; readonly name: string }): Effect.fn.Return<Channel, SourceFailure> {
    // Seven days, the longest: a thread stays listed under its channel for as long as a conversation in it may go on.
    const { body } = yield* this.mapped(this.api.send({ method: 'POST', url: `${BASE}/channels/${input.channel}/messages/${input.message}/threads`, body: { name: input.name, auto_archive_duration: 10080 } }, Channel));
    return body;
  }

  /** Ping only the explicitly requested user, never mentions in supplied text. */
  *post(input: { readonly channel: string; readonly content: string; readonly nonce?: string; readonly mention?: string }): Effect.fn.Return<Message, SourceFailure> {
    const maybeMention = Option.filter(Option.fromUndefinedOr(input.mention), (mention) => !EffectString.isEmpty(mention));
    const maybeNonce = Option.fromUndefinedOr(input.nonce);
    const { body } = yield* this.mapped(this.api.send({
      method: 'POST', url: `${BASE}/channels/${input.channel}/messages`,
      body: {
        content: input.content,
        flags: SUPPRESS_EMBEDS,
        allowed_mentions: {
          parse: [],
          ...Option.match(maybeMention, { onNone: () => ({}), onSome: (mention) => ({ users: [mention] }) }),
        },
        ...Option.match(maybeNonce, { onNone: () => ({}), onSome: (nonce) => ({ nonce, enforce_nonce: true }) }),
      },
      // Who gives a nonce tries again itself, after checking what landed.
      retry: Option.isNone(maybeNonce),
    }, Message));
    return body;
  }

  /** Deletes a message; one already gone is no failure. */
  *remove(input: { readonly channel: string; readonly message: string; readonly retry?: boolean }): Effect.fn.Return<void, SourceFailure> {
    const retry = Option.getOrElse(Option.fromUndefinedOr(input.retry), () => true);
    yield* pipe(
      Effect.gen(() => this.mapped(this.api.act({ method: 'DELETE', url: `${BASE}/channels/${input.channel}/messages/${input.message}`, retry }))),
      Effect.catchTag('Refused', (e) => (Option.contains(e.status, 404) ? Effect.void : Effect.fail(e))),
    );
  }

  /** Discord lists normal and super reactions separately, a page of account IDs at a time. */
  *reactors(input: { readonly channel: string; readonly message: string; readonly emoji: string; readonly burst: boolean }): Effect.fn.Return<ReadonlyArray<User>, SourceFailure> {
    const path = `/channels/${input.channel}/messages/${input.message}/reactions/${encodeURIComponent(input.emoji)}?limit=${PAGE}&type=${input.burst ? 1 : 0}`;
    const users: User[] = [];
    for (;;) {
      const nextPath = Option.match(EffectArray.last(users), {
        onNone: () => path,
        onSome: (last) => `${path}&after=${last.id}`,
      });
      const page = yield* this.found(nextPath, Schema.Array(User));
      // The target or emoji disappeared between reading the message and asking who reacted.
      if (Option.isNone(page)) return [];
      users.push(...page.value);
      if (page.value.length < PAGE) return users;
    }
  }

  private *found<A>(path: string, schema: Schema.Codec<A, unknown>): Effect.fn.Return<Option.Option<A>, SourceFailure> {
    return yield* pipe(
      Effect.map(Effect.gen(() => this.get(path, schema)), Option.some),
      Effect.catchTag('Refused', (e) => (Option.contains(e.status, 404) ? Effect.succeed(Option.none<A>()) : Effect.fail(e))),
    );
  }

  /** The newest message, or the next `PAGE` after one, oldest first whatever order Discord gives them in. */
  *messages(input: { readonly channel: string; readonly after: Option.Option<string> }): Effect.fn.Return<ReadonlyArray<Message>, SourceFailure> {
    const query = Option.match(input.after, { onNone: () => 'limit=1', onSome: (after) => `after=${after}&limit=${PAGE}` });
    const page = yield* this.get(`/channels/${input.channel}/messages?${query}`, Schema.Array(Message));
    return [...page].sort((a, b) => compareSnowflakes(a.id, b.id));
  }

  /** Post text and its images together, with one nonce for a lost response. */
  *attach(input: { channel: string; to?: string; content: string; files: ReadonlyArray<UploadedImage> }): Effect.fn.Return<Message, SourceFailure> {
    const form = new FormData();
    const attachments = input.files.map((file, id) => {
      form.append('files[' + id + ']', new Blob([Uint8Array.from(file.bytes)], { type: file.mime }), file.name);
      return { id, filename: file.name, description: file.alt };
    });
    const maybeTo = Option.filter(Option.fromUndefinedOr(input.to), (to) => !EffectString.isEmpty(to));
    form.append('payload_json', JSON.stringify({
      content: input.content,
      attachments,
      flags: SUPPRESS_EMBEDS,
      allowed_mentions: { parse: [], replied_user: Option.isSome(maybeTo) },
      ...Option.match(maybeTo, {
        onNone: () => ({}),
        onSome: (to) => ({ message_reference: { message_id: to, fail_if_not_exists: true } }),
      }),
      nonce: keyOf({ of: input.channel, id: input.files.map(file => file.name).join('/') }),
      enforce_nonce: true,
    }));
    return yield* this.mapped(this.api.upload(BASE + '/channels/' + input.channel + '/messages', form, Message));
  }

  /** Discord deduplicates a nonce for a few minutes. */
  *reply(input: { readonly channel: string; readonly to: string; readonly content: string; readonly nonce?: string }): Effect.fn.Return<Message, SourceFailure> {
    const nonce = Option.match(Option.fromUndefinedOr(input.nonce), {
      onNone: () => ({}),
      onSome: (value) => ({ nonce: value, enforce_nonce: true }),
    });
    const { body } = yield* this.mapped(this.api.send({
      method: 'POST', url: `${BASE}/channels/${input.channel}/messages`,
      body: { ...nonce, content: input.content, flags: SUPPRESS_EMBEDS, message_reference: { message_id: input.to, fail_if_not_exists: true }, allowed_mentions: { parse: [], replied_user: true } },
    }, Message));
    return body;
  }

  /** Adds the bot's reaction to a message, or takes it off; adding one already there changes nothing. */
  *react(input: { readonly channel: string; readonly message: string; readonly emoji: string; readonly reacted: boolean }): Effect.fn.Return<void, SourceFailure> {
    yield* this.mapped(this.api.act({ method: input.reacted ? 'PUT' : 'DELETE', url: `${BASE}/channels/${input.channel}/messages/${input.message}/reactions/${encodeURIComponent(input.emoji)}/@me` }));
  }

  private *get<A>(path: string, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SourceFailure> {
    return (yield* this.mapped(this.api.get(`${BASE}${path}`, schema))).body;
  }

  /** A token Discord refuses is the bot's, which a person sets again on the dashboard. */
  private *mapped<A>(call: Effect.fn.Return<A, SourceFailure>): Effect.fn.Return<A, SourceFailure> {
    return yield* Effect.mapError(Effect.gen(() => call), (e) => (e._tag === 'SignInExpired' && e.plain !== this.missing
      ? new SignInExpired({ service: SERVICE, reason: e.reason, plain: refusedToken(this.input.tokenFile) })
      : e));
  }
}

/** Discord stores milliseconds since 2015 above the low 22 bits. An exclusive read after this ID includes the cutoff. */
export const snowflakeBefore = (unixSeconds: number): string => {
  const ms = BigInt(Math.floor(unixSeconds * 1000)) - 1_420_070_400_000n;
  return ms <= 0n ? '0' : String((ms << 22n) - 1n);
};

/** Snowflakes in the order they were made. Pure. */
export const compareSnowflakes = (a: string, b: string): number => {
  const difference = BigInt(a) - BigInt(b);
  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
};
