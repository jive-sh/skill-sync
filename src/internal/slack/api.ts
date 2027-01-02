/**
 * Slack Web API. The bot discovers channels and makes every write but one: chat.delete takes the token of whoever may delete the message,
 * the bot for its own and the user for anyone else's. The user's token also reads thread history.
 */
import { createHash } from 'node:crypto';
import { Array as EffectArray, Effect, Option, Predicate, Schema, pipe } from 'effect';
import type { HttpClient } from 'effect/http';
import { isSlackTokens, type SlackTokens } from '../wire';
import { positioned, type ImageProvider, type UploadedImage } from '../reply-images';
import { HttpApi, type Answer } from '../http-api';
import { Refused, ServiceUnavailable, SignInExpired, type SourceFailure } from '../service-failures';
import { INVALID_TOKENS, readSlackTokens } from './credentials';
import { commentBlock, commentText, richText } from './format';
import { ChannelId, type SlackApp } from './app';

const ORIGIN = 'https://slack.com';
const EMPTY_BLOCKS: ReadonlyArray<unknown> = [];
const EMPTY_QUERY: Record<string, string> = {};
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
const EMPTY_REACTIONS: typeof Reactions.Type = [];
const Block = Schema.Struct({ type: Schema.String, block_id: Schema.optionalKey(Schema.String), text: Schema.Struct({ type: Schema.String, text: Schema.String }) });
const ImageBlock = Schema.Struct({ type: Schema.Literal('image'), slack_file: Schema.Struct({ id: Schema.String }), alt_text: Schema.String });
const decodeImage = Schema.decodeUnknownOption(ImageBlock);
export const postedFiles = (message: Message) => {
  let after = 0;
  const files = [];
  for (const block of Option.getOrElse(Option.fromUndefinedOr(message.blocks), () => EMPTY_BLOCKS)) {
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

const safeLink = (href: string) =>
  Option.exists(
    Option.fromNullOr(URL.parse(href)),
    (url) => !url.username && !url.password && /^https:\/\/[^<>|\\\s]+$/.test(href),
  );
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
  Option.contains(Option.fromUndefinedOr(input.message.user), input.bot.id)
  || Option.contains(Option.fromUndefinedOr(input.message.bot_id), input.bot.botId);

export interface Location { readonly channel: string; readonly message: string }

/** What the user's token may delete: its own messages where it has the scope, and anyone's where its account runs the workspace. */
export interface DeletionRights {
  readonly account: { readonly id: string; readonly name: string };
  readonly hasScope: boolean;
  readonly isAdmin: boolean;
}
const refused = (reason: string, status: Option.Option<number> = Option.none()) =>
  new Refused({ service: 'Slack', reason, plain: reason, status });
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
    return refused(`Slack doesn't let this account delete the message (${code})`, Option.some(403));
  }
  if (method === 'files.info' && code === 'file_not_found') return refused('Slack has not confirmed the file.', Option.some(404));
  if (['missing_scope', 'not_allowed_token_type', 'no_permission', 'access_denied'].includes(code)) {
    return expired(`Slack denied ${method}. Check the ${method === 'conversations.replies' ? 'user token history scope and channel membership' : 'bot scopes and channel membership'}`);
  }
  if (method === 'users.info' && code === 'user_not_found') return refused('Slack cannot identify this account', Option.some(404));
  if (code === 'thread_not_found' || code === 'message_not_found') return refused('Slack no longer has this message', Option.some(404));
  if (code === 'channel_not_found' || code === 'not_in_channel') return refused(`Slack cannot read this channel with ${method}. Invite the bot and the user to the channel`, Option.some(403));
  if (['is_archived', 'restricted_action', 'msg_too_long', 'no_text', 'invalid_blocks', 'cannot_reply_to_message'].includes(code)) return refused(`Slack refused ${method} (${code})`);
  return unavailable(`Slack could not complete ${method}`);
};

const BlockIdentifier = Schema.Struct({ block_id: Schema.String });
export const firstBlockId = (message: Message) =>
  Option.fromUndefinedOr(message.blocks).pipe(
    Option.flatMap(EffectArray.head),
    Option.flatMap(Schema.decodeUnknownOption(BlockIdentifier)),
    Option.map((block) => block.block_id),
  );

/** Plain-text blocks preserve the original emoji and links for the shared plan and lost-response checks. */
export const postedText = (message: Message): string => {
  const rawBlocks = Option.getOrElse(Option.fromUndefinedOr(message.blocks), () => EMPTY_BLOCKS);
  if (rawBlocks.length === 1) {
    const words = Option.flatMap(EffectArray.head(rawBlocks), commentText);
    if (Option.isSome(words)) return words.value;
  }
  if (postedFiles(message).length) {
    const paragraphs: string[] = [];
    for (const raw of rawBlocks) {
      if (Option.isSome(decodeImage(raw))) continue;
      const block = Schema.decodeUnknownOption(Block)(raw);
      if (Option.isNone(block) || block.value.type !== 'section' || block.value.text.type !== 'plain_text') return '';
      paragraphs.push(block.value.text.text);
    }
    return paragraphs.join('\n');
  }
  const blocks = rawBlocks.map((block) => Schema.decodeUnknownOption(Block)(block));
  if (blocks.length > 0 && blocks.every((b) => Option.isSome(b) && b.value.type === 'section' && b.value.text.type === 'plain_text')) {
    return blocks.flatMap(Option.toArray).map((b) => b.text.text).join('');
  }
  return Option.getOrElse(Option.fromUndefinedOr(message.text), () => '')
    .replace(/^:robot(?:_face)?:/, '🤖').replace(/<((?:https?:\/\/)[^>|]+)>/g, '$1')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
};

const isRichTextBlock = (block: unknown) => Predicate.isObject(block) && block['type'] === 'rich_text';

/** What an agent in Slack wrote: its rich text where it has any, since the notification text may be collapsed into one line. */
export const answerText = (reply: Message, options: { readonly markdown?: boolean | undefined; readonly linksAsUrls?: boolean } = {}): string => {
  const markdown = Option.getOrElse(Option.fromUndefinedOr(options.markdown), () => false);
  const linksAsUrls = Option.getOrElse(Option.fromUndefinedOr(options.linksAsUrls), () => false);
  const blocks = Option.getOrElse(Option.fromUndefinedOr(reply.blocks), () => EMPTY_BLOCKS).filter(isRichTextBlock);
  if (blocks.length > 0) return blocks.map((block) => richText(block, { markdown, linksAsUrls })).join('\n');
  return linksAsUrls ? postedText(reply).replace(/<(https?:\/\/[^>|]+)\|[^>]*>/g, '$1') : postedText(reply);
};

/** Whether a bot wrote a message. A message can omit either ID, but every ID present must agree. Never trust an app's editable display name. */
export const authoredBy = (message: Message, bot: { readonly id: string; readonly botId?: string }): boolean => {
  const maybeUser = Option.fromUndefinedOr(message.user);
  const maybeBotId = Option.fromUndefinedOr(message.bot_id);
  const maybeExpectedBotId = Option.fromUndefinedOr(bot.botId).pipe(Option.filter((id) => id.length > 0));
  if (Option.isSome(maybeUser) && maybeUser.value !== bot.id) return false;
  if (Option.isSome(maybeBotId) && Option.isSome(maybeExpectedBotId) && maybeBotId.value !== maybeExpectedBotId.value) return false;
  return Option.contains(maybeUser, bot.id) || (Option.isSome(maybeExpectedBotId) && Option.contains(maybeBotId, maybeExpectedBotId.value));
};

interface PostKey { channel: string; root?: string; requestId: string }
const isRoot = (m: Message) => Option.match(Option.fromUndefinedOr(m.thread_ts), {
  onNone: () => true,
  onSome: (threadTs) => threadTs === m.ts,
});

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

interface SignedInSession {
  readonly bot: HttpApi;
  readonly user: HttpApi;
  readonly identity: Bot;
}

export class SlackApi {
  private readonly limited = new Map<string, number>();
  private readonly next = new Map<string, number>();
  private readonly people = new Map<string, boolean>();
  private signedIn: Option.Option<SignedInSession> = Option.none();

  constructor(private readonly input: { readonly client: HttpClient.HttpClient; readonly now?: () => number; readonly slack?: SlackApp | undefined } &
    ({ readonly tokenFile: string } | { readonly tokens: SlackTokens })) {}

  readonly now = () => Option.match(Option.fromUndefinedOr(this.input.now), {
    onNone: () => Date.now(),
    onSome: (clock) => clock(),
  });

  private *session(): Effect.fn.Return<SignedInSession, SourceFailure> {
    if (Option.isSome(this.signedIn)) return this.signedIn.value;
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
    const maybeBotId = Option.fromUndefinedOr(me.bot_id);
    const maybeReaderBotId = Option.fromUndefinedOr(reader.bot_id);
    const maybeUrl = Option.fromNullOr(URL.parse(me.url));
    if (
      Option.isNone(maybeBotId)
      || Option.isSome(maybeReaderBotId)
      || reader.user_id === me.user_id
      || reader.team_id !== me.team_id
      || Option.isNone(maybeUrl)
      || maybeUrl.value.protocol !== 'https:'
      || !maybeUrl.value.hostname.endsWith('.slack.com')
    ) {
      return yield* Effect.fail(expired('Slack needs a bot and a user in the same workspace'));
    }
    const botId = maybeBotId.value;
    const maybeExpected = Option.fromUndefinedOr(this.input.slack);
    if (Option.isSome(maybeExpected)) {
      const expected = maybeExpected.value;
      if (me.team_id !== expected.teamId || me.user_id !== expected.botUser) {
        return yield* Effect.fail(expired('The bot token does not match commentWatch.slack.teamId and botUser'));
      }
      // auth.test knows the bot, but only bots.info identifies the app. This uses the existing users:read scope.
      const { bot: found } = yield* this.request({
        api: bot, method: 'bots.info', query: { bot: botId },
        schema: Schema.Struct({ ...Success, bot: Schema.Struct({
          id: Schema.String, app_id: Schema.String, user_id: Schema.optionalKey(Schema.String),
        }) }),
      });
      const maybeFoundUserId = Option.fromUndefinedOr(found.user_id);
      if (found.id !== botId || found.app_id !== expected.appId || (Option.isSome(maybeFoundUserId) && maybeFoundUserId.value !== me.user_id)) {
        return yield* Effect.fail(expired('The bot token does not match the configured commentWatch.slack app'));
      }
    }
    const identity: Bot = { id: me.user_id, botId, team: me.team_id, name: me.user, origin: maybeUrl.value.origin };
    const session: SignedInSession = { bot, user, identity };
    this.signedIn = Option.some(session);
    return session;
  }

  *identity(): Effect.fn.Return<Bot, SourceFailure> {
    return (yield* this.session()).identity;
  }

  *channel(channel: string): Effect.fn.Return<string, SourceFailure> {
    const info = (yield* this.call({ method: 'conversations.info', query: { channel }, schema: Info })).channel;
    if (info.id !== channel || info.is_im || info.is_mpim || !info.is_member || info.is_archived) {
      return yield* Effect.fail(refused('Invite the Slack bot to an active public or private channel', Option.some(403)));
    }
    return '#' + info.name;
  }

  private *historyPage(input: { channel: string; latest?: string; cursor?: string }) {
    return yield* this.call({ method: 'conversations.history', query: { ...input, limit: '100' }, schema: Page });
  }

  private nextCursor(page: typeof Page.Type): Option.Option<string> {
    return Option.fromUndefinedOr(page.response_metadata).pipe(
      Option.flatMap((meta) => Option.fromUndefinedOr(meta.next_cursor)),
      Option.filter((cursor) => cursor.length > 0),
    );
  }

  private findMatchTs(messages: ReadonlyArray<Message>, matches: (m: Message) => boolean): Option.Option<string> {
    for (const message of messages) {
      if (matches(message)) return Option.some(message.ts);
    }
    return Option.none();
  }

  /** Newest first. A time boundary across polls avoids persisting short-lived Slack pagination cursors. */
  *history(input: { channel: string; latest?: string }): Effect.fn.Return<typeof Page.Type, SourceFailure> {
    const page = yield* this.historyPage(input);
    if (!page.messages.length && (page.has_more === true || Option.isSome(this.nextCursor(page)))) {
      return yield* Effect.fail(unavailable('Slack returned an incomplete channel history'));
    }
    return page;
  }

  /** A thread oldest first, or only what was said in it after a time. */
  *thread(input: { channel: string; root: string; after?: string }): Effect.fn.Return<ReadonlyArray<Message>, SourceFailure> {
    const messages = new Map<string, Message>();
    const seen = new Set<string>();
    const maybeAfter = Option.fromUndefinedOr(input.after);
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const query: Record<string, string> = {
        channel: input.channel,
        ts: input.root,
        limit: '100',
        ...(Option.isSome(maybeAfter) ? { oldest: maybeAfter.value } : {}),
        ...(Option.isSome(maybeCursor) ? { cursor: maybeCursor.value } : {}),
      };
      const page = yield* this.call({ method: 'conversations.replies', userHistory: input.channel, schema: Page, as: 'user', query });
      for (const message of page.messages) messages.set(message.ts, message);
      maybeCursor = this.nextCursor(page);
      const cursorKey = Option.getOrElse(maybeCursor, () => '');
      if (seen.has(cursorKey) || (Option.isNone(maybeCursor) && page.has_more === true)) {
        return yield* Effect.fail(unavailable('Slack returned an incomplete thread'));
      }
      seen.add(cursorKey);
    } while (Option.isSome(maybeCursor));
    if (Option.isNone(maybeAfter) && !messages.has(input.root)) return yield* Effect.fail(unavailable('Slack did not return the parent message'));
    return [...messages.values()].sort((a, b) => a.ts.localeCompare(b.ts));
  }

  *message(at: Location) {
    const result = yield* this.call({ method: 'reactions.get', query: { channel: at.channel, timestamp: at.message, full: 'true' },
      schema: Schema.Struct({ ...Success, message: Message }) });
    return result.message;
  }

  *reactions(at: Location): Effect.fn.Return<typeof Reactions.Type, SourceFailure> {
    const result = yield* this.call({ method: 'reactions.get', query: { channel: at.channel, timestamp: at.message, full: 'true' }, schema: ReactionList });
    return Option.getOrElse(Option.fromUndefinedOr(result.message.reactions), () => EMPTY_REACTIONS);
  }

  *person(user: string): Effect.fn.Return<boolean | 'unknown', SourceFailure> {
    if (user === 'USLACKBOT') return false;
    if (!/^[UW][A-Z0-9]+$/.test(user)) return 'unknown';
    const known = Option.fromUndefinedOr(this.people.get(user));
    if (Option.isSome(known)) return known.value;
    const human = yield* pipe(
      Effect.gen(() => this.call({ method: 'users.info', query: { user }, schema: User })),
      Effect.map((found) => !found.user.is_bot && !found.user.is_app_user),
      Effect.catchTag('Refused', (e) => Option.contains(e.status, 404) ? Effect.succeed('unknown' as const) : Effect.fail(e)),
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
    const maybeBotId = Option.fromUndefinedOr(found.profile).pipe(
      Option.flatMap((profile) => Option.fromUndefinedOr(profile.bot_id)),
    );
    return Option.match(maybeBotId, {
      onNone: () => ({ id: user }),
      onSome: (botId) => ({ id: user, botId }),
    });
  }

  *eyes(input: Location & { show: boolean }): Effect.fn.Return<void, SourceFailure> {
    yield* this.call({ method: input.show ? 'reactions.add' : 'reactions.remove', writeTo: input.channel, schema: Schema.Struct(Success),
      body: { channel: input.channel, timestamp: input.message, name: 'eyes' } });
  }

  /** Where the app's scopes are set. */
  get scopesPage(): string {
    return Option.match(Option.fromUndefinedOr(this.input.slack), {
      onNone: () => 'https://api.slack.com/apps',
      onSome: (slack) => `https://api.slack.com/apps/${slack.appId}/oauth`,
    });
  }

  /** Slack names a token's scopes in the headers of every answer to it. Where it names none, the deletion itself says. */
  *deletionRights(): Effect.fn.Return<DeletionRights, SourceFailure> {
    const session = yield* this.session();
    const { data: me, headers } = yield* this.answered({ method: 'auth.test', body: {}, schema: Identity, api: session.user });
    const { user } = yield* this.call({ method: 'users.info', query: { user: me.user_id }, schema: Role });
    const maybeScopes = Option.map(
      Option.fromUndefinedOr(headers['x-oauth-scopes']),
      (header) => header.split(',').map((scope) => scope.trim()),
    );
    return {
      account: { id: me.user_id, name: me.user },
      hasScope: Option.match(maybeScopes, { onNone: () => true, onSome: (scopes) => scopes.includes('chat:write') }),
      isAdmin: user.is_admin === true || user.is_owner === true,
    };
  }

  /** Deletes a message for good; one already gone is no failure. The bot may delete only its own, and the user what it could in Slack. */
  *remove(input: Location & { readonly as: 'bot' | 'user' }): Effect.fn.Return<void, SourceFailure> {
    yield* pipe(
      Effect.gen(() => this.call({ method: 'chat.delete', writeTo: input.channel, as: input.as, schema: Schema.Struct(Success), body: { channel: input.channel, ts: input.message } })),
      Effect.catchTag('Refused', (e) => Option.contains(e.status, 404) ? Effect.void : Effect.fail(e)),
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
      if (!Option.contains(Option.map(EffectArray.head(result.files), (file) => file.id), id)) {
        return yield* Effect.fail(unavailable('Slack did not confirm the image'));
      }
      return id;
    };
    return {
      reference: Option.none(),
      *upload(image, receipt) {
        const maybePrevious = Option.filter(receipt.previous, (value) => value.length > 0);
        if (Option.isSome(maybePrevious)) {
          const previous = maybePrevious.value;
          if (!previous.startsWith('pending:')) return previous;
          const id = previous.slice('pending:'.length);
          const result = yield* Effect.result(Effect.gen(() => info(id)));
          if (result._tag === 'Success' && result.success.file.id === id) return id;
          if (result._tag === 'Failure' && !(result.failure._tag === 'Refused' && Option.contains(result.failure.status, 404))) return yield* Effect.fail(result.failure);
          return yield* complete(id, image.alt);
        }
        if (image.mime === 'image/webp') return yield* Effect.fail(refused('Slack image blocks require PNG or JPEG.'));
        const ticket = yield* api.call({ method: 'files.getUploadURLExternal', writeTo: channel,
          body: new URLSearchParams({ filename: image.name, length: String(image.bytes.length), alt_txt: image.alt }),
          schema: Schema.Struct({ ...Success, file_id: Schema.NonEmptyString, upload_url: Schema.String }) });
        const maybeUrl = Option.fromNullOr(URL.parse(ticket.upload_url));
        if (Option.isNone(maybeUrl) || maybeUrl.value.origin !== 'https://files.slack.com' || maybeUrl.value.username || maybeUrl.value.password) {
          return yield* Effect.fail(refused('Slack returned an unsafe file endpoint'));
        }
        const session = yield* api.session();
        yield* session.bot.sendFile({ method: 'POST', url: maybeUrl.value.href, bytes: image.bytes, mime: image.mime });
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
    const maybeImages = Option.fromUndefinedOr(input.images);
    const maybePlanId = Option.fromUndefinedOr(input.planId).pipe(Option.filter((id) => id.length > 0));
    const maybeRich = Option.isSome(maybeImages) ? Option.none() : commentBlock(input.text, input.planId);
    if (Option.isSome(maybeRich)) blocks.push(maybeRich.value);
    else if (Option.isSome(maybeImages)) {
      for (const part of positioned(input.text, maybeImages.value)) {
        if (typeof part === 'string') {
          if (Array.from(part).length > 3000) return yield* Effect.fail(refused('Slack image replies need text sections of at most 3,000 characters'));
          blocks.push({ type: 'section', ...(!blocks.length && Option.isSome(maybePlanId) ? { block_id: maybePlanId.value } : {}),
            text: { type: 'plain_text', emoji: false, text: part } });
        } else blocks.push({ type: 'image', slack_file: { id: part.remote }, alt_text: part.alt });
      }
    } else for (let i = 0; i < chars.length; i += 3000) {
      blocks.push({ type: 'section', ...(i === 0 && Option.isSome(maybePlanId) ? { block_id: maybePlanId.value } : {}),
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
    return Option.getOrUndefined((yield* this.lookupPost(input)).ts);
  }

  /** How the post of a request is known again: a stable first block ID, on a message of this bot. */
  private *postOf({ channel, root, requestId }: PostKey) {
    const me = yield* this.identity();
    const maybeRoot = Option.fromUndefinedOr(root).pipe(Option.filter((value) => value.length > 0));
    const maybeSlack = Option.fromUndefinedOr(this.input.slack);
    const marker = 'skill-sync-' + createHash('sha256').update(JSON.stringify([me.team, channel, Option.getOrNull(maybeRoot), requestId])).digest('hex');
    // A bot message can omit either ID, but every ID present must agree.
    const matches = (m: Message) => {
      const maybeUser = Option.fromUndefinedOr(m.user);
      const maybeBotId = Option.fromUndefinedOr(m.bot_id);
      const maybeAppId = Option.fromUndefinedOr(m.app_id);
      return (Option.isSome(maybeUser) || Option.isSome(maybeBotId))
        && Option.match(maybeUser, { onNone: () => true, onSome: (user) => user === me.id })
        && Option.match(maybeBotId, { onNone: () => true, onSome: (botId) => botId === me.botId })
        && Option.match(maybeSlack, {
          onNone: () => true,
          onSome: (slack) => Option.match(maybeAppId, { onNone: () => true, onSome: (appId) => appId === slack.appId }),
        })
        && Option.match(maybeRoot, {
          onNone: () => isRoot(m),
          onSome: (threadRoot) => Option.contains(Option.fromUndefinedOr(m.thread_ts), threadRoot) && m.ts !== threadRoot,
        })
        && Option.contains(firstBlockId(m), marker);
    };
    return { marker, matches };
  }

  /** Whether messages already read hold the post of a request. */
  *hasPost({ messages, ...key }: PostKey & { messages: ReadonlyArray<Message> }): Effect.fn.Return<boolean, SourceFailure> {
    const { matches } = yield* this.postOf(key);
    return messages.some(matches);
  }

  private *lookupPost({ channel, root, requestId }: PostKey) {
    const maybeRoot = Option.fromUndefinedOr(root);
    if (!Schema.is(ChannelId)(channel) || (Option.isSome(maybeRoot) && !Schema.is(Timestamp)(maybeRoot.value)) || !requestId.trim()) {
      return yield* Effect.fail(refused('Invalid Slack destination or request ID'));
    }
    const { marker, matches } = yield* this.postOf(Option.match(maybeRoot, {
      onNone: () => ({ channel, requestId }),
      onSome: (threadRoot) => ({ channel, root: threadRoot, requestId }),
    }));
    yield* this.channel(channel);
    const maybeNonEmptyRoot = Option.filter(maybeRoot, (value) => value.length > 0);
    if (Option.isSome(maybeNonEmptyRoot)) {
      const threadRoot = maybeNonEmptyRoot.value;
      const messages = yield* this.thread({ channel, root: threadRoot });
      if (!messages.some((m) => m.ts === threadRoot && isRoot(m))) return yield* Effect.fail(unavailable('Slack did not confirm the thread parent'));
      return { marker, matches, ts: this.findMatchTs(messages, matches) };
    }

    // Follow cursors within this scan, falling back to a time boundary for has_more alone.
    const seen = new Set<string>();
    let query: { channel: string; latest?: string; cursor?: string } = { channel };
    for (;;) {
      const page = yield* this.historyPage(query);
      const maybeQueryLatest = Option.fromUndefinedOr(query.latest).pipe(Option.filter((value) => value.length > 0));
      const maybeFirst = EffectArray.head(page.messages);
      if (Option.isSome(maybeQueryLatest) && Option.isSome(maybeFirst) && maybeFirst.value.ts >= maybeQueryLatest.value) {
        return yield* Effect.fail(unavailable('Slack history did not advance'));
      }
      const ts = this.findMatchTs(page.messages, matches);
      const maybeCursor = this.nextCursor(page);
      if (Option.isSome(ts) || (Option.isNone(maybeCursor) && page.has_more !== true)) return { marker, matches, ts };
      if (Option.isSome(maybeCursor)) {
        const cursor = maybeCursor.value;
        if (seen.has(cursor)) return yield* Effect.fail(unavailable('Slack history did not advance'));
        seen.add(cursor);
        query = { ...query, cursor };
      } else {
        const maybeLatest = Option.map(EffectArray.last(page.messages), (message) => message.ts);
        if (Option.isNone(maybeLatest)) return yield* Effect.fail(unavailable('Slack returned an incomplete channel history'));
        query = { channel, latest: maybeLatest.value };
      }
    }
  }

  /** A stable block ID survives a lost chat.postMessage response. Callers serialize sends for a given request. */
  *postOnce(input: PostKey & {
    text: string; mention?: string; link?: { url: string; label: string };
    blocks?: ReadonlyArray<{ type: 'rich_text'; elements: readonly unknown[] }>;
  }): Effect.fn.Return<string, SourceFailure> {
    const { channel, root, mention, link } = input;
    const maybeMention = Option.fromUndefinedOr(mention);
    if (!input.text.trim() || (Option.isSome(maybeMention) && !/^[UW][A-Z0-9]+$/.test(maybeMention.value))) {
      return yield* Effect.fail(refused('Invalid Slack message or mention'));
    }
    const { marker, matches, ts } = yield* this.lookupPost(input);
    if (Option.isSome(ts)) return ts.value;
    // Only the explicit mention and link can generate Slack markup, never PR text or model output.
    const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const maybePrefix = Option.filter(maybeMention, (value) => value.length > 0).pipe(Option.map((value) => '<@' + value + '>'));
    const blocks = [];
    let text = Option.match(maybePrefix, { onNone: () => '', onSome: (prefix) => prefix + ' ' }) + escape(input.text);
    const maybeInputBlocks = Option.fromUndefinedOr(input.blocks);
    const maybeLink = Option.fromUndefinedOr(link);
    if (Option.isSome(maybeInputBlocks)) {
      const brief = decodeBrief(maybeInputBlocks.value);
      if (Option.isSome(maybePrefix) || Option.isSome(maybeLink) || Option.isNone(brief)) return yield* Effect.fail(refused('Invalid Slack rich text request'));
      blocks.push({ ...brief.value[0], block_id: marker }, ...brief.value.slice(1));
    } else if (Option.isSome(maybeLink)) {
      if (!safeLink(maybeLink.value.url)) {
        return yield* Effect.fail(refused('Invalid Slack link'));
      }
      text += ' <' + escape(maybeLink.value.url) + '|' + escape(maybeLink.value.label.replaceAll('|', '–')) + '>';
      if (Array.from(text).length > 3000) return yield* Effect.fail(refused('Slack link is too long'));
      blocks.push({ type: 'section', block_id: marker, text: { type: 'mrkdwn', verbatim: true, text } });
    } else {
      if (Option.isSome(maybePrefix)) blocks.push({ type: 'section', block_id: marker, text: { type: 'mrkdwn', verbatim: true, text: maybePrefix.value } });
      const chars = Array.from(input.text);
      for (let i = 0; i < chars.length; i += 3000) {
        blocks.push({ type: 'section', ...(!blocks.length ? { block_id: marker } : {}),
          text: { type: 'plain_text', emoji: false, text: chars.slice(i, i + 3000).join('') } });
      }
    }
    if (Array.from(text).length > 40_000) return yield* Effect.fail(refused('Slack message is too long'));
    const maybeRoot = Option.fromUndefinedOr(root).pipe(Option.filter((value) => value.length > 0));
    const sent = yield* this.call({ method: 'chat.postMessage', writeTo: channel, schema: RequestPosted, body: {
      channel,
      ...(Option.isSome(maybeRoot) ? { thread_ts: maybeRoot.value, reply_broadcast: false } : {}),
      text, blocks, parse: 'none',
      ...(Option.isSome(maybeInputBlocks) ? { mrkdwn: false } : {}),
      unfurl_links: false, unfurl_media: false,
    } });
    if (sent.channel !== channel) return yield* Effect.fail(unavailable('Slack returned a different channel'));
    const maybeEcho = Option.fromUndefinedOr(sent.message);
    if (Option.contains(maybeRoot, sent.ts) || (Option.isSome(maybeEcho) && (maybeEcho.value.ts !== sent.ts || !matches(maybeEcho.value)))) {
      return yield* Effect.fail(unavailable('Slack did not confirm the requested message'));
    }
    return sent.ts;
  }

  private *call<A>(input: Call<A>): Effect.fn.Return<A, SourceFailure> {
    const session = yield* this.session();
    return yield* this.request({ ...input, api: input.as === 'user' ? session.user : session.bot });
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
    const slot = Math.max(Option.getOrElse(Option.fromUndefinedOr(this.next.get(path)), () => 0), now());
    this.next.set(path, slot + spacing);
    const delay = slot - now();
    if (delay > 0) yield* Effect.sleep(`${delay} millis`);
    if (Option.getOrElse(Option.fromUndefinedOr(this.limited.get(path)), () => 0) > Date.now()) {
      return yield* Effect.fail(unavailable(`Slack rate limited ${method}. Waiting for Retry-After`));
    }
    // The user's grant can outlive the bot's membership. Recheck after pacing, on every page and retry.
    // A transport retry would bypass that check. Let the workflow retry the operation instead.
    const maybeUserHistory = Option.fromUndefinedOr(userHistory);
    const maybeChannel = Option.isSome(maybeUserHistory) ? maybeUserHistory : Option.fromUndefinedOr(writeTo);
    if (Option.isSome(maybeChannel)) yield* this.channel(maybeChannel.value);
    const retry = Option.isNone(maybeChannel);
    const result = Schema.Union([Failure, schema]);
    const maybeBody = Option.fromUndefinedOr(body);
    const queryParams = new URLSearchParams(Option.getOrElse(Option.fromUndefinedOr(query), () => EMPTY_QUERY));
    const answer = yield* pipe(
      Effect.gen(() => Option.match(maybeBody, {
        onNone: () => api.get(url + '?' + queryParams, result, retry),
        onSome: (payload) => api.send({ method: 'POST', url, body: payload, retry }, result),
      })),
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
