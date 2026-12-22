/**
 * Slack Web API. The bot discovers channels and makes every write but one: chat.delete takes the token of whoever may delete the message,
 * the bot for its own and the user for anyone else's. The user's token also reads thread history.
 */
import { createHash } from 'node:crypto';
import { Effect, Option, Schema, pipe } from 'effect';
import type { HttpClient } from 'effect/http';
import { isSlackTokens, type SlackTokens } from '../wire';
import { positioned, type ImageProvider, type UploadedImage } from '../reply-images';
import { HttpApi, type Answer } from '../http-api';
import { Refused, ServiceUnavailable, SignInExpired, type SourceFailure } from '../service-failures';
import { INVALID_TOKENS, readSlackTokens } from './credentials';
import { commentBlock, commentText, richText } from './format';
import { ChannelId, type SlackApp } from './app';

const ORIGIN = 'https://slack.com';
const Failure = Schema.Struct({ ok: Schema.Literal(false), error: Schema.String });
const Success = { ok: Schema.Literal(true) };
const Identity = Schema.Struct({
  ...Success, user_id: Schema.NonEmptyString, team_id: Schema.NonEmptyString, user: Schema.String, url: Schema.String,
  bot_id: Schema.optionalKey(Schema.NonEmptyString),
});
const Info = Schema.Struct({ ...Success, channel: Schema.Struct({
  id: ChannelId, name: Schema.String, is_member: Schema.Boolean, is_archived: Schema.Boolean,
  is_mpim: Schema.optionalKey(Schema.Boolean), is_im: Schema.optionalKey(Schema.Boolean),
}) });
export const Timestamp = Schema.String.check(Schema.isPattern(/^\d+\.\d+$/));
const Reactions = Schema.Array(Schema.Struct({ name: Schema.String, users: Schema.Array(Schema.String), count: Schema.optionalKey(Schema.Finite) }));
const Block = Schema.Struct({ type: Schema.String, block_id: Schema.optionalKey(Schema.String), text: Schema.Struct({ type: Schema.String, text: Schema.String }) });
const ImageBlock = Schema.Struct({ type: Schema.Literal('image'), slack_file: Schema.Struct({ id: Schema.String }), alt_text: Schema.String });
const decodeImage = Schema.decodeUnknownOption(ImageBlock);
export const postedFiles = (message: Message) => {
  let after = 0;
  const files = [];
  for (const block of message.blocks ?? []) {
    const image = decodeImage(block);
    if (Option.isSome(image)) files.push({ remote: image.value.slack_file.id, alt: image.value.alt_text, after });
    else {
      const section = Schema.decodeUnknownOption(Block)(block);
      if (Option.isSome(section)) after += section.value.text.text.split('\n').filter(Boolean).length;
    }
  }
  return files;
};
const Message = Schema.Struct({
  ts: Timestamp, thread_ts: Schema.optionalKey(Timestamp), latest_reply: Schema.optionalKey(Timestamp),
  reactions: Schema.optionalKey(Reactions),
  user: Schema.optionalKey(Schema.String), bot_id: Schema.optionalKey(Schema.String), app_id: Schema.optionalKey(Schema.String),
  subtype: Schema.optionalKey(Schema.String), text: Schema.optionalKey(Schema.String),
  blocks: Schema.optionalKey(Schema.Array(Schema.Unknown)), edited: Schema.optionalKey(Schema.Unknown),
});
export type Message = typeof Message.Type;
const Page = Schema.Struct({
  ...Success, messages: Schema.Array(Message), has_more: Schema.optionalKey(Schema.Boolean),
  response_metadata: Schema.optionalKey(Schema.Struct({ next_cursor: Schema.optionalKey(Schema.String) })),
});
const ReactionList = Schema.Struct({ ...Success, message: Schema.Struct({ reactions: Schema.optionalKey(Reactions) }) });
const User = Schema.Struct({ ...Success, user: Schema.Struct({ is_bot: Schema.Boolean, is_app_user: Schema.optionalKey(Schema.Boolean) }) });
const Role = Schema.Struct({ ...Success, user: Schema.Struct({ is_admin: Schema.optionalKey(Schema.Boolean), is_owner: Schema.optionalKey(Schema.Boolean) }) });
const Posted = Schema.Struct({ ...Success, channel: ChannelId, ts: Timestamp });
const RequestPosted = Schema.Struct({ ...Posted.fields, message: Schema.optionalKey(Message) });

const safeLink = (href: string) => {
  const url = URL.parse(href);
  return !!url && !url.username && !url.password && /^https:\/\/[^<>|\\\s]+$/.test(href);
};
// Accept only the rich text emitted by slackBrief. Native user and broadcast elements
// would bypass escaping of the fallback text.
const BriefSection = Schema.Struct({
  type: Schema.Literal('rich_text_section'),
  elements: Schema.NonEmptyArray(Schema.Union([
    Schema.Struct({ type: Schema.Literal('text'), text: Schema.String, style: Schema.optionalKey(Schema.Struct({
      bold: Schema.optionalKey(Schema.Boolean), code: Schema.optionalKey(Schema.Boolean),
    })) }),
    Schema.Struct({ type: Schema.Literal('link'), text: Schema.String, url: Schema.String.check(Schema.makeFilter(safeLink)) }),
  ])),
});
const decodeBrief = Schema.decodeUnknownOption(Schema.NonEmptyArray(Schema.Struct({
  type: Schema.Literal('rich_text'),
  elements: Schema.NonEmptyArray(Schema.Union([BriefSection, Schema.Struct({
    type: Schema.Literal('rich_text_list'), style: Schema.Literals(['bullet', 'ordered']),
    indent: Schema.Finite, elements: Schema.NonEmptyArray(BriefSection),
  })])),
})));

export interface Bot { readonly id: string; readonly botId: string; readonly team: string; readonly name: string; readonly origin: string }
/** Whether the bot posted a message. */
export const mine = (input: { message: Message; bot: Bot }) =>
  input.message.user === input.bot.id || input.message.bot_id === input.bot.botId;

export interface Location { readonly channel: string; readonly message: string }

/** What the user's token may delete: its own messages where it has the scope, and anyone's where its account runs the workspace. */
export interface DeletionRights {
  readonly account: { readonly id: string; readonly name: string };
  readonly hasScope: boolean;
  readonly isAdmin: boolean;
}
const refused = (reason: string, status: number | null = null) => new Refused({ service: 'Slack', reason, plain: reason, status });
const unavailable = (reason: string) => new ServiceUnavailable({ service: 'Slack', reason, plain: reason });
const expired = (reason: string) => new SignInExpired({ service: 'Slack', reason, plain: reason });

/** Only recognized Slack error codes can reach the queue, logs or dashboard. Never retain an HTTP body. */
const failure = (method: string, code: string): SourceFailure => {
  if (['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'token_not_enabled', 'org_login_required'].includes(code)) {
    return expired('Slack refused a token. Set both tokens again on the skill-sync dashboard');
  }
  if (method.startsWith('files.') && ['missing_scope', 'no_permission', 'access_denied'].includes(code)) {
    return refused('Slack image replies need files:write and files:read on the bot.');
  }
  if (method === 'chat.delete' && ['missing_scope', 'not_allowed_token_type', 'no_permission', 'access_denied', 'cant_delete_message'].includes(code)) {
    return refused(`Slack doesn't let this account delete the message (${code})`, 403);
  }
  if (method === 'files.info' && code === 'file_not_found') return refused('Slack has not confirmed the file.', 404);
  if (['missing_scope', 'not_allowed_token_type', 'no_permission', 'access_denied'].includes(code)) {
    return expired(`Slack denied ${method}. Check the ${method === 'conversations.replies' ? 'user token history scope and channel membership' : 'bot scopes and channel membership'}`);
  }
  if (method === 'users.info' && code === 'user_not_found') return refused('Slack cannot identify this account', 404);
  if (code === 'thread_not_found' || code === 'message_not_found') return refused('Slack no longer has this message', 404);
  if (code === 'channel_not_found' || code === 'not_in_channel') return refused(`Slack cannot read this channel with ${method}. Invite the bot and the user to the channel`, 403);
  if (['is_archived', 'restricted_action', 'msg_too_long', 'no_text', 'invalid_blocks', 'cannot_reply_to_message'].includes(code)) return refused(`Slack refused ${method} (${code})`);
  return unavailable(`Slack could not complete ${method}`);
};

const BlockIdentifier = Schema.Struct({ block_id: Schema.String });
export const firstBlockId = (message: Message) =>
  Option.map(Schema.decodeUnknownOption(BlockIdentifier)(message.blocks?.[0]), (block) => block.block_id);

/** Plain-text blocks preserve the original emoji and links for the shared plan and lost-response checks. */
export const postedText = (message: Message): string => {
  if (message.blocks?.length === 1) {
    const words = commentText(message.blocks[0]);
    if (words !== undefined) return words;
  }
  if (postedFiles(message).length) {
    const paragraphs: string[] = [];
    for (const raw of message.blocks ?? []) {
      if (Option.isSome(decodeImage(raw))) continue;
      const block = Schema.decodeUnknownOption(Block)(raw);
      if (Option.isNone(block) || block.value.type !== 'section' || block.value.text.type !== 'plain_text') return '';
      paragraphs.push(block.value.text.text);
    }
    return paragraphs.join('\n');
  }
  const blocks = message.blocks?.map((block) => Schema.decodeUnknownOption(Block)(block)) ?? [];
  if (blocks.length > 0 && blocks.every((b) => Option.isSome(b) && b.value.type === 'section' && b.value.text.type === 'plain_text')) {
    return blocks.flatMap(Option.toArray).map((b) => b.text.text).join('');
  }
  return (message.text ?? '').replace(/^:robot(?:_face)?:/, '🤖').replace(/<((?:https?:\/\/)[^>|]+)>/g, '$1')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
};

/** What an agent in Slack wrote: its rich text where it has any, since the notification text may be collapsed into one line. */
export const answerText = (reply: Message, options: { readonly markdown?: boolean | undefined; readonly linksAsUrls?: boolean } = {}): string => {
  const { markdown = false, linksAsUrls = false } = options;
  const blocks = reply.blocks?.filter((b) => b && typeof b === 'object' && 'type' in b && b.type === 'rich_text');
  if (blocks?.length) return blocks.map((block) => richText(block, { markdown, linksAsUrls })).join('\n');
  return linksAsUrls ? postedText(reply).replace(/<(https?:\/\/[^>|]+)\|[^>]*>/g, '$1') : postedText(reply);
};

/** Whether a bot wrote a message. A message can omit either ID, but every ID present must agree. Never trust an app's editable display name. */
export const authoredBy = (message: Message, bot: { readonly id: string; readonly botId?: string }): boolean => {
  if (message.user !== undefined && message.user !== bot.id) return false;
  if (message.bot_id !== undefined && bot.botId && message.bot_id !== bot.botId) return false;
  return message.user === bot.id || (!!bot.botId && message.bot_id === bot.botId);
};

interface PostKey { channel: string; root?: string; requestId: string }
const isRoot = (m: Message) => !m.thread_ts || m.thread_ts === m.ts;

interface Call<A> {
  readonly method: string;
  readonly schema: Schema.Codec<A, unknown>;
  readonly query?: Record<string, string>;
  readonly body?: object;
  readonly userHistory?: string;
  readonly writeTo?: string;
  /** Whose token the call is made with; the bot's unless it says so. */
  readonly as?: 'bot' | 'user';
}

export class SlackApi {
  private readonly limited = new Map<string, number>();
  private readonly next = new Map<string, number>();
  private readonly people = new Map<string, boolean>();
  private signedIn: { bot: HttpApi; user: HttpApi; identity: Bot } | undefined;

  constructor(private readonly input: { readonly client: HttpClient.HttpClient; readonly now?: () => number; readonly slack?: SlackApp | undefined } &
    ({ readonly tokenFile: string } | { readonly tokens: SlackTokens })) {}

  readonly now = () => this.input.now ? this.input.now() : Date.now();

  *identity(): Effect.fn.Return<Bot, SourceFailure> {
    if (this.signedIn) return this.signedIn.identity;
    const tokens = 'tokens' in this.input ? this.input.tokens : yield* readSlackTokens(this.input.tokenFile);
    if (!isSlackTokens(tokens)) return yield* Effect.fail(expired(INVALID_TOKENS));
    const http = (token: string) => new HttpApi({
      service: 'Slack', origin: ORIGIN, scheme: 'Bearer', headers: {}, client: this.input.client,
      signIn: { *token() { return token; } },
      limitedUntil: ({ url, until }) => this.limited.set(new URL(url).pathname, until),
    });
    const bot = http(tokens.botToken);
    const user = http(tokens.userToken);
    const auth = { method: 'auth.test', body: {}, schema: Identity };
    const me = yield* this.request({ ...auth, api: bot });
    const reader = yield* this.request({ ...auth, api: user });
    const url = URL.parse(me.url);
    if (!me.bot_id || reader.bot_id || reader.user_id === me.user_id || reader.team_id !== me.team_id || !url || url.protocol !== 'https:' || !url.hostname.endsWith('.slack.com')) {
      return yield* Effect.fail(expired('Slack needs a bot and a user in the same workspace'));
    }
    const expected = this.input.slack;
    if (expected) {
      if (me.team_id !== expected.teamId || me.user_id !== expected.botUser) {
        return yield* Effect.fail(expired('The bot token does not match commentWatch.slack.teamId and botUser'));
      }
      // auth.test knows the bot, but only bots.info identifies the app. This uses the existing users:read scope.
      const { bot: found } = yield* this.request({
        api: bot, method: 'bots.info', query: { bot: me.bot_id },
        schema: Schema.Struct({ ...Success, bot: Schema.Struct({
          id: Schema.String, app_id: Schema.String, user_id: Schema.optionalKey(Schema.String),
        }) }),
      });
      if (found.id !== me.bot_id || found.app_id !== expected.appId || (found.user_id !== undefined && found.user_id !== me.user_id)) {
        return yield* Effect.fail(expired('The bot token does not match the configured commentWatch.slack app'));
      }
    }
    const identity = { id: me.user_id, botId: me.bot_id, team: me.team_id, name: me.user, origin: url.origin };
    this.signedIn = { bot, user, identity };
    return identity;
  }

  *channel(channel: string): Effect.fn.Return<string, SourceFailure> {
    const info = (yield* this.call({ method: 'conversations.info', query: { channel }, schema: Info })).channel;
    if (info.id !== channel || info.is_im || info.is_mpim || !info.is_member || info.is_archived) {
      return yield* Effect.fail(refused('Invite the Slack bot to an active public or private channel', 403));
    }
    return '#' + info.name;
  }

  private *historyPage(input: { channel: string; latest?: string; cursor?: string }) {
    return yield* this.call({ method: 'conversations.history', query: { ...input, limit: '100' }, schema: Page });
  }

  /** Newest first. A time boundary across polls avoids persisting short-lived Slack pagination cursors. */
  *history(input: { channel: string; latest?: string }): Effect.fn.Return<typeof Page.Type, SourceFailure> {
    const page = yield* this.historyPage(input);
    if (!page.messages.length && (page.has_more || page.response_metadata?.next_cursor)) {
      return yield* Effect.fail(unavailable('Slack returned an incomplete channel history'));
    }
    return page;
  }

  /** A thread oldest first, or only what was said in it after a time. */
  *thread(input: { channel: string; root: string; after?: string }): Effect.fn.Return<ReadonlyArray<Message>, SourceFailure> {
    const messages = new Map<string, Message>();
    const seen = new Set<string>();
    let cursor = '';
    do {
      const page = yield* this.call({ method: 'conversations.replies', userHistory: input.channel, schema: Page,
        as: 'user', query: { channel: input.channel, ts: input.root, limit: '100', ...(input.after === undefined ? {} : { oldest: input.after }), ...(cursor ? { cursor } : {}) } });
      for (const message of page.messages) messages.set(message.ts, message);
      cursor = page.response_metadata?.next_cursor ?? '';
      if (seen.has(cursor) || (!cursor && page.has_more)) return yield* Effect.fail(unavailable('Slack returned an incomplete thread'));
      seen.add(cursor);
    } while (cursor);
    if (input.after === undefined && !messages.has(input.root)) return yield* Effect.fail(unavailable('Slack did not return the parent message'));
    return [...messages.values()].sort((a, b) => a.ts.localeCompare(b.ts));
  }

  *message(at: Location) {
    const result = yield* this.call({ method: 'reactions.get', query: { channel: at.channel, timestamp: at.message, full: 'true' },
      schema: Schema.Struct({ ...Success, message: Message }) });
    return result.message;
  }

  *reactions(at: Location): Effect.fn.Return<typeof Reactions.Type, SourceFailure> {
    const result = yield* this.call({ method: 'reactions.get', query: { channel: at.channel, timestamp: at.message, full: 'true' }, schema: ReactionList });
    return result.message.reactions ?? [];
  }

  *person(user: string): Effect.fn.Return<boolean | 'unknown', SourceFailure> {
    if (user === 'USLACKBOT') return false;
    if (!/^[UW][A-Z0-9]+$/.test(user)) return 'unknown';
    const known = this.people.get(user);
    if (known !== undefined) return known;
    const human = yield* pipe(
      Effect.gen(() => this.call({ method: 'users.info', query: { user }, schema: User })),
      Effect.map((found) => !found.user.is_bot && !found.user.is_app_user),
      Effect.catchTag('Refused', (e) => e.status === 404 ? Effect.succeed('unknown' as const) : Effect.fail(e)),
    );
    if (human !== 'unknown') this.people.set(user, human);
    return human;
  }

  /** Slack's bot_message subtype sometimes omits user. Bind the configured app user to its bot ID. */
  *botUser(user: string): Effect.fn.Return<{ id: string; botId?: string }, SourceFailure> {
    const identity = yield* this.identity();
    const found = (yield* this.call({ method: 'users.info', query: { user }, schema: Schema.Struct({
      ...Success, user: Schema.Struct({
        id: Schema.String, team_id: Schema.String, is_bot: Schema.Boolean,
        profile: Schema.optionalKey(Schema.Struct({ bot_id: Schema.optionalKey(Schema.NonEmptyString) })),
      }),
    }) })).user;
    if (!found.is_bot || found.team_id !== identity.team || found.id !== user || found.id === identity.id) {
      return yield* Effect.fail(refused('The Slack harness needs another bot user in this workspace'));
    }
    return { id: user, ...(found.profile?.bot_id ? { botId: found.profile.bot_id } : {}) };
  }

  *eyes(input: Location & { show: boolean }): Effect.fn.Return<void, SourceFailure> {
    yield* this.call({ method: input.show ? 'reactions.add' : 'reactions.remove', writeTo: input.channel, schema: Schema.Struct(Success),
      body: { channel: input.channel, timestamp: input.message, name: 'eyes' } });
  }

  /** Where the app's scopes are set. */
  get scopesPage(): string {
    return this.input.slack ? `https://api.slack.com/apps/${this.input.slack.appId}/oauth` : 'https://api.slack.com/apps';
  }

  /** Slack names a token's scopes in the headers of every answer to it. Where it names none, the deletion itself says. */
  *deletionRights(): Effect.fn.Return<DeletionRights, SourceFailure> {
    yield* this.identity();
    const { data: me, headers } = yield* this.answered({ method: 'auth.test', body: {}, schema: Identity, api: this.signedIn!.user });
    const { user } = yield* this.call({ method: 'users.info', query: { user: me.user_id }, schema: Role });
    const scopes = headers['x-oauth-scopes']?.split(',').map((scope) => scope.trim());
    return {
      account: { id: me.user_id, name: me.user },
      hasScope: scopes === undefined || scopes.includes('chat:write'),
      isAdmin: user.is_admin === true || user.is_owner === true,
    };
  }

  /** Deletes a message for good; one already gone is no failure. The bot may delete only its own, and the user what it could in Slack. */
  *remove(input: Location & { readonly as: 'bot' | 'user' }): Effect.fn.Return<void, SourceFailure> {
    yield* pipe(
      Effect.gen(() => this.call({ method: 'chat.delete', writeTo: input.channel, as: input.as, schema: Schema.Struct(Success), body: { channel: input.channel, ts: input.message } })),
      Effect.catchTag('Refused', (e) => e.status === 404 ? Effect.void : Effect.fail(e)),
    );
  }

  images(channel: string): ImageProvider {
    const api = this;
    const info = (file: string) => api.call({ method: 'files.info', query: { file },
      schema: Schema.Struct({ ...Success, file: Schema.Struct({ id: Schema.String, size: Schema.Finite, mimetype: Schema.String, public_url_shared: Schema.Boolean }) }) });
    const complete = function* (id: string, title: string) {
      const result = yield* api.call({ method: 'files.completeUploadExternal', writeTo: channel,
        body: { files: [{ id, title }] },
        schema: Schema.Struct({ ...Success, files: Schema.Array(Schema.Struct({ id: Schema.String })) }) });
      if (result.files[0]?.id !== id) return yield* Effect.fail(unavailable('Slack did not confirm the image'));
      return id;
    };
    return {
      *upload(image, receipt) {
        if (receipt.previous) {
          if (!receipt.previous.startsWith('pending:')) return receipt.previous;
          const id = receipt.previous.slice('pending:'.length);
          const result = yield* Effect.result(Effect.gen(() => info(id)));
          if (result._tag === 'Success' && result.success.file.id === id) return id;
          if (result._tag === 'Failure' && !(result.failure._tag === 'Refused' && result.failure.status === 404)) return yield* Effect.fail(result.failure);
          return yield* complete(id, image.alt);
        }
        if (image.mime === 'image/webp') return yield* Effect.fail(refused('Slack image blocks require PNG or JPEG.'));
        const ticket = yield* api.call({ method: 'files.getUploadURLExternal', writeTo: channel,
          body: new URLSearchParams({ filename: image.name, length: String(image.bytes.length), alt_txt: image.alt }),
          schema: Schema.Struct({ ...Success, file_id: Schema.NonEmptyString, upload_url: Schema.String }) });
        const url = URL.parse(ticket.upload_url);
        if (url?.origin !== 'https://files.slack.com' || url.username || url.password) return yield* Effect.fail(refused('Slack returned an unsafe file endpoint'));
        yield* api.signedIn!.bot.sendFile({ method: 'POST', url: url.href, bytes: image.bytes, mime: image.mime });
        yield* receipt.save('pending:' + ticket.file_id);
        return yield* complete(ticket.file_id, image.alt);
      },
      *verify(image) {
        const { file } = yield* info(image.remote);
        if (file.id !== image.remote || file.size !== image.bytes.length || file.mimetype !== image.mime || file.public_url_shared) {
          return yield* Effect.fail(unavailable('Slack did not confirm the private file'));
        }
      },
    };
  }

  *post(input: { channel: string; root: string; text: string; planId?: string; images?: ReadonlyArray<UploadedImage> }): Effect.fn.Return<string, SourceFailure> {
    const chars = Array.from(input.text);
    if (chars.length > 40_000) return yield* Effect.fail(refused('Slack truncates replies over 40,000 characters'));
    const blocks = [];
    const rich = input.images ? undefined : commentBlock(input.text, input.planId);
    if (rich) blocks.push(rich);
    else if (input.images) {
      for (const part of positioned(input.text, input.images)) {
        if (typeof part === 'string') {
          if (Array.from(part).length > 3000) return yield* Effect.fail(refused('Slack image replies need text sections of at most 3,000 characters'));
          blocks.push({ type: 'section', ...(!blocks.length && input.planId ? { block_id: input.planId } : {}),
            text: { type: 'plain_text', emoji: false, text: part } });
        } else blocks.push({ type: 'image', slack_file: { id: part.remote }, alt_text: part.alt });
      }
    } else for (let i = 0; i < chars.length; i += 3000) {
      blocks.push({ type: 'section', ...(i === 0 && input.planId ? { block_id: input.planId } : {}),
        text: { type: 'plain_text', emoji: false, text: chars.slice(i, i + 3000).join('') } });
    }
    const sent = yield* this.call({ method: 'chat.postMessage', writeTo: input.channel, schema: Posted, body: {
      channel: input.channel, thread_ts: input.root, text: input.text, blocks, mrkdwn: false, parse: 'none',
      reply_broadcast: false, unfurl_links: false, unfurl_media: false,
    } });
    if (sent.channel !== input.channel) return yield* Effect.fail(unavailable('Slack returned a different channel for the reply'));
    return sent.ts;
  }

  /** Recover a prior attempt without authorizing another write if history is still stale. */
  *findPost(input: PostKey): Effect.fn.Return<string | undefined, SourceFailure> {
    return (yield* this.lookupPost(input)).ts;
  }

  /** How the post of a request is known again: a stable first block ID, on a message of this bot. */
  private *postOf({ channel, root, requestId }: PostKey) {
    const me = yield* this.identity();
    const marker = 'skill-sync-' + createHash('sha256').update(JSON.stringify([me.team, channel, root, requestId])).digest('hex');
    // A bot message can omit either ID, but every ID present must agree.
    const matches = (m: Message) => (m.user !== undefined || m.bot_id !== undefined)
      && (m.user === undefined || m.user === me.id) && (m.bot_id === undefined || m.bot_id === me.botId)
      && (!this.input.slack || m.app_id === undefined || m.app_id === this.input.slack.appId)
      && (root ? m.thread_ts === root && m.ts !== root : isRoot(m))
      && Option.contains(firstBlockId(m), marker);
    return { marker, matches };
  }

  /** Whether messages already read hold the post of a request. */
  *hasPost({ messages, ...key }: PostKey & { messages: ReadonlyArray<Message> }): Effect.fn.Return<boolean, SourceFailure> {
    const { matches } = yield* this.postOf(key);
    return messages.some(matches);
  }

  private *lookupPost({ channel, root, requestId }: PostKey) {
    if (!Schema.is(ChannelId)(channel) || (root !== undefined && !Schema.is(Timestamp)(root)) || !requestId.trim()) {
      return yield* Effect.fail(refused('Invalid Slack destination or request ID'));
    }
    const { marker, matches } = yield* this.postOf({ channel, ...(root === undefined ? {} : { root }), requestId });
    yield* this.channel(channel);
    if (root) {
      const messages = yield* this.thread({ channel, root });
      if (!messages.some(m => m.ts === root && isRoot(m))) return yield* Effect.fail(unavailable('Slack did not confirm the thread parent'));
      return { marker, matches, ts: messages.find(matches)?.ts };
    }

    // Follow cursors within this scan, falling back to a time boundary for has_more alone.
    const seen = new Set<string>();
    let query: { channel: string; latest?: string; cursor?: string } = { channel };
    for (;;) {
      const page = yield* this.historyPage(query);
      if (query.latest && page.messages.length && page.messages[0]!.ts >= query.latest) {
        return yield* Effect.fail(unavailable('Slack history did not advance'));
      }
      const ts = page.messages.find(matches)?.ts;
      const cursor = page.response_metadata?.next_cursor;
      if (ts || (!cursor && !page.has_more)) return { marker, matches, ts };
      if (cursor) {
        if (seen.has(cursor)) return yield* Effect.fail(unavailable('Slack history did not advance'));
        seen.add(cursor);
        query = { ...query, cursor };
      } else {
        const latest = page.messages.at(-1)?.ts;
        if (!latest) return yield* Effect.fail(unavailable('Slack returned an incomplete channel history'));
        query = { channel, latest };
      }
    }
  }

  /** A stable block ID survives a lost chat.postMessage response. Callers serialize sends for a given request. */
  *postOnce(input: PostKey & {
    text: string; mention?: string; link?: { url: string; label: string };
    blocks?: ReadonlyArray<{ type: 'rich_text'; elements: readonly unknown[] }>;
  }): Effect.fn.Return<string, SourceFailure> {
    const { channel, root, mention, link } = input;
    if (!input.text.trim() || (mention !== undefined && !/^[UW][A-Z0-9]+$/.test(mention))) {
      return yield* Effect.fail(refused('Invalid Slack message or mention'));
    }
    const { marker, matches, ts } = yield* this.lookupPost(input);
    if (ts) return ts;
    // Only the explicit mention and link can generate Slack markup, never PR text or model output.
    const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const prefix = mention ? '<@' + mention + '>' : '';
    const blocks = [];
    let text = (prefix ? prefix + ' ' : '') + escape(input.text);
    if (input.blocks) {
      const brief = decodeBrief(input.blocks);
      if (prefix || link || Option.isNone(brief)) return yield* Effect.fail(refused('Invalid Slack rich text request'));
      blocks.push({ ...brief.value[0], block_id: marker }, ...brief.value.slice(1));
    } else if (link) {
      if (!safeLink(link.url)) {
        return yield* Effect.fail(refused('Invalid Slack link'));
      }
      text += ' <' + escape(link.url) + '|' + escape(link.label.replaceAll('|', '–')) + '>';
      if (Array.from(text).length > 3000) return yield* Effect.fail(refused('Slack link is too long'));
      blocks.push({ type: 'section', block_id: marker, text: { type: 'mrkdwn', verbatim: true, text } });
    } else {
      if (prefix) blocks.push({ type: 'section', block_id: marker, text: { type: 'mrkdwn', verbatim: true, text: prefix } });
      const chars = Array.from(input.text);
      for (let i = 0; i < chars.length; i += 3000) {
        blocks.push({ type: 'section', ...(!blocks.length ? { block_id: marker } : {}),
          text: { type: 'plain_text', emoji: false, text: chars.slice(i, i + 3000).join('') } });
      }
    }
    if (Array.from(text).length > 40_000) return yield* Effect.fail(refused('Slack message is too long'));
    const sent = yield* this.call({ method: 'chat.postMessage', writeTo: channel, schema: RequestPosted, body: {
      channel, ...(root ? { thread_ts: root, reply_broadcast: false } : {}), text, blocks, parse: 'none', ...(input.blocks ? { mrkdwn: false } : {}),
      unfurl_links: false, unfurl_media: false,
    } });
    if (sent.channel !== channel) return yield* Effect.fail(unavailable('Slack returned a different channel'));
    const echo = sent.message;
    if (sent.ts === root || (echo && (echo.ts !== sent.ts || !matches(echo)))) {
      return yield* Effect.fail(unavailable('Slack did not confirm the requested message'));
    }
    return sent.ts;
  }

  private *call<A>(input: Call<A>): Effect.fn.Return<A, SourceFailure> {
    yield* this.identity();
    return yield* this.request({ ...input, api: input.as === 'user' ? this.signedIn!.user : this.signedIn!.bot });
  }

  private *request<A>(input: Call<A> & { api: HttpApi }): Effect.fn.Return<A, SourceFailure> {
    return (yield* this.answered(input)).data;
  }

  private *answered<A>({ api, method, body, query, schema, userHistory, writeTo }: Call<A> & { api: HttpApi }): Effect.fn.Return<{ readonly data: A; readonly headers: Answer<A>['headers'] }, SourceFailure> {
    const path = '/api/' + method;
    const url = ORIGIN + path;
    // One installation per daemon. Pace Tier 3 reads and channel posts, even when Find and Post overlap.
    const now = this.now;
    const spacing = method === 'auth.test' ? 0 : method === 'reactions.remove' ? 3000 : 1200;
    const slot = Math.max(this.next.get(path) ?? 0, now());
    this.next.set(path, slot + spacing);
    const delay = slot - now();
    if (delay > 0) yield* Effect.sleep(`${delay} millis`);
    if ((this.limited.get(path) ?? 0) > Date.now()) return yield* Effect.fail(unavailable(`Slack rate limited ${method}. Waiting for Retry-After`));
    // The user's grant can outlive the bot's membership. Recheck after pacing, on every page and retry.
    // A transport retry would bypass that check. Let the workflow retry the operation instead.
    const channel = userHistory ?? writeTo;
    if (channel !== undefined) yield* this.channel(channel);
    const retry = channel === undefined;
    const result = Schema.Union([Failure, schema]);
    const answer = yield* pipe(
      Effect.gen(() => body === undefined ? api.get(url + '?' + new URLSearchParams(query), result, retry) : api.send({ method: 'POST', url, body, retry }, result)),
      Effect.mapError((e) => e._tag === 'SignInExpired' ? expired('Slack refused a token. Check both tokens on the dashboard')
        : e._tag === 'Refused' ? refused(`Slack refused ${method}`, e.status) : unavailable(`Slack could not complete ${method}`)),
    );
    const data = answer.body;
    if (Schema.is(Failure)(data)) {
      if ((method === 'reactions.add' && data.error === 'already_reacted') || (method === 'reactions.remove' && data.error === 'no_reaction')) {
        return { data: yield* Effect.orDie(Schema.decodeUnknownEffect(schema)({ ok: true })), headers: answer.headers };
      }
      return yield* Effect.fail(failure(method, data.error));
    }
    return { data, headers: answer.headers };
  }
}
