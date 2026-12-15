/**
 * DISCORD AS THE MACHINE'S BOT SEES IT, over its REST API (v10): the channels it is in, their messages, and the replies and
 * reactions it makes. Every answer that is not one is mapped to why (`SourceFailure`); a limit reached is waited out
 * (`HttpApi`), as Discord asks of every caller.
 */
import { Effect, Option, pipe, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { HttpApi } from '../http-api';
import { SignInExpired, type SourceFailure } from '../interface';
import { FileSignIn } from '../sign-in';
import { version } from '../../../../../package.json';

export const SERVICE = 'Discord';
const ORIGIN = 'https://discord.com';
const BASE = `${ORIGIN}/api/v10`;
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
  author: User,
  /** Empty where the bot may not read it: one that neither mentions it nor is its own, without the Message Content intent. */
  content: Schema.String,
  /** 0 a message, 19 a reply; any other is a notice Discord writes (a join, a pin). */
  type: Schema.Finite,
  mentions: Schema.Array(User),
  message_reference: Schema.optionalKey(Schema.Struct({ message_id: Schema.optionalKey(Schema.String) })),
  reactions: Schema.optionalKey(Schema.Array(Schema.Struct({ me: Schema.Boolean, emoji: Schema.Struct({ name: Schema.NullOr(Schema.String) }) }))),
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
});
export type Channel = typeof Channel.Type;

const Application = Schema.Struct({ id: Schema.String, name: Schema.String });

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

  /** One message; none where it is gone. */
  *message(input: { readonly channel: string; readonly message: string }): Effect.fn.Return<Option.Option<Message>, SourceFailure> {
    return yield* pipe(
      Effect.map(Effect.gen(() => this.get(`/channels/${input.channel}/messages/${input.message}`, Message)), Option.some),
      Effect.catchTag('Refused', (e) => (e.status === 404 ? Effect.succeed(Option.none<Message>()) : Effect.fail(e))),
    );
  }

  /** The newest message, or the next `PAGE` after one, oldest first whatever order Discord gives them in. */
  *messages(input: { readonly channel: string; readonly after: Option.Option<string> }): Effect.fn.Return<ReadonlyArray<Message>, SourceFailure> {
    const query = Option.match(input.after, { onNone: () => 'limit=1', onSome: (after) => `after=${after}&limit=${PAGE}` });
    const page = yield* this.get(`/channels/${input.channel}/messages?${query}`, Schema.Array(Message));
    return [...page].sort((a, b) => compareSnowflakes(a.id, b.id));
  }

  /** Posts a message as a reply to another, pinging only the one it replies to. */
  *reply(input: { readonly channel: string; readonly to: string; readonly content: string }): Effect.fn.Return<Message, SourceFailure> {
    const { body } = yield* this.mapped(this.api.send({
      method: 'POST', url: `${BASE}/channels/${input.channel}/messages`,
      body: { content: input.content, message_reference: { message_id: input.to, fail_if_not_exists: true }, allowed_mentions: { parse: [], replied_user: true } },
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

/** Snowflakes in the order they were made. Pure. */
export const compareSnowflakes = (a: string, b: string): number => {
  const difference = BigInt(a) - BigInt(b);
  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
};
