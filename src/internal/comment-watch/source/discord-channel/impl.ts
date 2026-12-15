/**
 * THE WATCHED DISCORD CHANNELS AS ONE SOURCE OF COMMENTS, read and answered as this machine's bot (`api.ts`). Each read asks
 * each channel for the messages after the newest it read last; what was there when a channel was first watched is not new.
 * A comment is a message that mentions the bot (`messages.ts`), and its reply is a Discord reply to it. 👀 is the bot's
 * reaction, worked out from each comment as Discord gives it at the read, so nothing about it is kept but which comments to
 * look at again.
 */
import { Effect, Option, Result, Schema } from 'effect';
import { keyOf } from '../../key';
import { EYES, isPlan, isYes } from '../../protocol';
import type { NamedPlace } from '../../watching';
import { Refused, type ICommentSource, type Listed, type Listing, type Shown, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import { compareSnowflakes, PAGE, type BaseMessage, type Channel, type DiscordApi, type Message } from './api';
import { botReplies, isComment, nameOf, splitForDiscord, textOf } from './messages';
import { discordLink, type DiscordChannelSettings } from './settings';

/** How far up a chain of replies a comment's conversation is read. */
const CONVERSATION_DEPTH = 10;
/** Comments whose 👀 is looked at again: the newest this many. */
const LOOKED_AT_MAX = 100;
const NOT_THERE = "the channel is not there, or the bot isn't in it";
const NOT_ALLOWED = "the bot can't read this channel: it needs View Channel and Read Message History there";
const UNREADABLE = "(the bot can't read this message: it doesn't mention the bot)";

const Cursor = Schema.fromJsonString(Schema.Struct({
  /** The newest message read in each channel: what is after it is new. */
  after: Schema.Record(Schema.String, Schema.String),
  /** Comments found earlier whose 👀 may still have to change, until a read sees it right. */
  looking: Schema.Array(Schema.Struct({ channel: Schema.String, message: Schema.String })),
}));
type Cursor = (typeof Cursor)['Type'];
const Ref = Schema.fromJsonString(Schema.Struct({ channel: Schema.String, message: Schema.String }));

export class DiscordChannelSource implements ICommentSource {
  readonly id = 'discord';
  readonly settings: ReadonlyArray<NamedPlace>;
  /** Replies longer than one message are split (`splitForDiscord`). */
  readonly maxPostBytes = Option.none<number>();
  /** The bot's account id: who the comments mention, and whose posts are mine. */
  private maybeBot: string | null = null;
  /** The channels as the last read found them. */
  private readonly channels = new Map<string, Channel>();
  /** The comments the last listing looked at, with their reactions as it read them. */
  private last: ReadonlyArray<{ readonly key: string; readonly message: BaseMessage }> = [];
  /** Comments whose 👀 was right when last shown, so the next listing looks at them no more. */
  private readonly settled = new Set<string>();

  constructor(private readonly set: { readonly channels: ReadonlyArray<DiscordChannelSettings>; readonly tag: string }, private readonly api: DiscordApi) {
    this.settings = set.channels.map((c) => this.place({ channel: c.channel, found: null, missing: null }));
  }

  *newSince(cursor: Option.Option<string>): Effect.fn.Return<Listing, SourceFailure> {
    const was: Cursor = Option.isNone(cursor) ? { after: {}, looking: [] } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const bot = yield* this.bot();
    const after: Record<string, string> = {};
    const watched: NamedPlace[] = [];
    const events: Listed[] = [];
    const comments: Array<{ readonly key: string; readonly message: BaseMessage }> = [];
    let read = 0;

    for (const { channel, project } of this.set.channels) {
      const found = yield* this.channelOf(channel);
      if ('missing' in found) {
        if (was.after[channel] !== undefined) after[channel] = was.after[channel];
        watched.push(this.place({ channel, found: null, missing: found.missing }));
        continue;
      }
      watched.push(this.place({ channel, found: found.channel, missing: null }));
      const previous = was.after[channel];
      if (previous === undefined) {
        // Everything there now was there before the channel was first watched.
        const [newest] = yield* this.api.messages({ channel, after: Option.none() });
        after[channel] = newest?.id ?? '0';
        continue;
      }
      const messages = yield* this.everyAfter({ channel, after: previous });
      read += messages.length;
      after[channel] = messages.at(-1)?.id ?? previous;
      for (const message of messages.filter((m) => isComment({ message: m, bot }))) {
        const key = this.keyOf({ channel, message: message.id });
        comments.push({ key, message });
        events.push({ before: false, event: yield* this.eventOf({ message, channel: found.channel, project, key, bot }) });
      }
    }

    // Comments found earlier are read again for their 👀, until it was seen right; one gone from its channel is looked at no more.
    // One in a channel that could not be read now is kept for a read that can.
    const listed = new Set(comments.map((c) => c.message.id));
    const missing = watched.filter((p) => p.missing !== null).map((p) => p.id);
    const stillWatched = new Set(this.set.channels.map((c) => c.channel));
    const earlier: Array<{ readonly key: string; readonly message: BaseMessage }> = [];
    const unread: Cursor['looking'][number][] = [];
    for (const { channel, message } of was.looking) {
      if (listed.has(message) || this.settled.has(message) || !stillWatched.has(channel)) continue;
      if (missing.includes(channel)) { unread.push({ channel, message }); continue; }
      const again = yield* this.api.message({ channel, message });
      if (Option.isSome(again)) earlier.push({ key: this.keyOf({ channel, message }), message: again.value });
    }
    const looking = [...earlier, ...comments].slice(-LOOKED_AT_MAX);
    this.last = looking;
    this.settled.clear();
    return {
      events,
      cursor: JSON.stringify({ after, looking: [...unread, ...looking.map((c) => ({ channel: c.message.channel_id, message: c.message.id }))].slice(-LOOKED_AT_MAX) } satisfies Cursor),
      watched,
      notes: [
        `${this.set.channels.length - missing.length} channel${this.set.channels.length - missing.length === 1 ? '' : 's'} read, ${read} new message${read === 1 ? '' : 's'}, ${events.length} for the bot`,
        ...(missing.length === 0 ? [] : [`not read: channel ${missing.join(', ')}`]),
      ],
    };
  }

  /**
   * Shows 👀, the bot's reaction, on each queued comment until a reply to it is recorded, and takes it off once one is. One
   * never queued here is left alone: only the bot's own reaction is ever changed.
   */
  *showReceived({ isQueued, isAnswered }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown> {
    const failed: string[] = [];
    let changed = 0;
    for (const { key, message } of this.last) {
      const wanted = isQueued(key) && !isAnswered(key);
      const shown = (message.reactions ?? []).some((r) => r.me && r.emoji.name === EYES);
      if (wanted === shown || (!wanted && !isAnswered(key))) {
        if (!wanted) this.settled.add(message.id);
        continue;
      }
      const done = yield* Effect.result(Effect.gen(() => this.api.react({ channel: message.channel_id, message: message.id, emoji: EYES, reacted: wanted })));
      if (Result.isFailure(done)) {
        failed.push(`👀 could not be ${wanted ? 'added' : 'taken off'}: ${done.failure.reason}`);
        continue;
      }
      changed += 1;
      if (!wanted) this.settled.add(message.id);
    }
    return { changed, failed };
  }

  /** The comment, then each reply of the bot's to it, every part of one as one post. */
  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const ref = yield* this.refOf(event);
    const bot = yield* this.bot();
    const comment = yield* this.api.message(ref);
    if (Option.isNone(comment)) return yield* Effect.fail(new Refused({ service: 'Discord', reason: `message ${ref.message} is no longer in channel ${ref.channel}`, status: 404, plain: 'the message is no longer in the channel' }));
    const channel = yield* this.channelOrFail(ref.channel);
    const replies = botReplies({ messages: yield* this.everyAfter({ channel: ref.channel, after: ref.message }), to: ref.message, bot });
    return [
      { post: comment.value.id, author: nameOf(comment.value.author), text: textOf({ message: comment.value, bot, tag: this.set.tag }), url: this.link({ channel, message: comment.value.id }), mine: comment.value.author.id === bot },
      ...replies.map((r) => ({ post: r.first, author: 'the bot', text: r.text, url: this.link({ channel, message: r.first }), mine: true })),
    ];
  }

  /** Posts the words as a reply to the comment, in as many messages as Discord's length needs, each a reply to it. */
  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const ref = yield* this.refOf(event);
    const channel = yield* this.channelOrFail(ref.channel);
    const parts = splitForDiscord(text);
    let first: Message | null = null;
    for (const content of parts) {
      const made = yield* this.api.reply({ channel: ref.channel, to: ref.message, content });
      if (first === null) first = made;
    }
    if (first === null) return yield* Effect.fail(new Refused({ service: 'Discord', reason: 'the reply holds no words', status: null, plain: 'the reply holds no words' }));
    return { post: first.id, author: 'the bot', text, url: this.link({ channel, message: first.id }), mine: true };
  }

  /** What a comment is, with the chain of replies it ends, read up as far as `CONVERSATION_DEPTH`. */
  private *eventOf(input: { readonly message: Message; readonly channel: Channel; readonly project: string; readonly key: string; readonly bot: string }): Effect.fn.Return<SourceEvent, SourceFailure> {
    const { message, channel, project, key, bot } = input;
    const said = (m: BaseMessage) => ({ author: m.author.id === bot ? 'agent' : nameOf(m.author), text: m.content === '' ? UNREADABLE : textOf({ message: m, bot, tag: this.set.tag }) });
    const above: BaseMessage[] = [];
    for (let up: BaseMessage | null = message.referenced_message ?? null; up !== null && above.length < CONVERSATION_DEPTH;) {
      above.unshift(up);
      const next = up.message_reference?.message_id;
      up = next === undefined ? null : Option.getOrNull(yield* this.api.message({ channel: channel.id, message: next }));
    }
    const text = textOf({ message, bot, tag: this.set.tag });
    const repliedTo = message.referenced_message ?? null;
    // A "yes" in reply to the bot's plan approves that plan.
    const plan = repliedTo !== null && repliedTo.author.id === bot && isPlan(repliedTo.content) && isYes({ text, tag: this.set.tag }) ? repliedTo : null;
    return {
      key, post: message.id, kind: plan === null ? 'comment' : 'plan approved', title: this.titleOf(channel), where: null,
      text: plan === null ? text : plan.content, ref: JSON.stringify({ channel: channel.id, message: message.id } satisfies (typeof Ref)['Type']),
      url: this.link({ channel, message: message.id }), target: { kind: 'project', id: project }, opening: null, acknowledgementLine: null,
      conversation: [...above, message].map(said),
    };
  }

  /** Every message after one, oldest first, a page at a time. */
  private *everyAfter(input: { readonly channel: string; readonly after: string }): Effect.fn.Return<ReadonlyArray<Message>, SourceFailure> {
    const all: Message[] = [];
    for (let after = input.after; ;) {
      const page = yield* this.api.messages({ channel: input.channel, after: Option.some(after) });
      const newer = page.filter((m) => compareSnowflakes(m.id, after) > 0);
      all.push(...newer);
      if (page.length < PAGE || newer.length === 0) return all;
      after = newer.at(-1)!.id;
    }
  }

  /** A channel, or why it can't be read: it is not there, or the bot isn't allowed. Any other failure fails the read. */
  private *channelOf(channel: string): Effect.fn.Return<{ readonly channel: Channel } | { readonly missing: string }, SourceFailure> {
    const found = yield* Effect.result(Effect.gen(() => this.api.channel(channel)));
    if (Result.isSuccess(found)) {
      this.channels.set(channel, found.success);
      return { channel: found.success };
    }
    const failure = found.failure;
    if (failure._tag === 'Refused' && failure.status === 404) return { missing: NOT_THERE };
    if (failure._tag === 'Refused' && failure.status === 403) return { missing: NOT_ALLOWED };
    return yield* Effect.fail(failure);
  }

  private *channelOrFail(channel: string): Effect.fn.Return<Channel, SourceFailure> {
    const known = this.channels.get(channel);
    if (known !== undefined) return known;
    const found = yield* this.channelOf(channel);
    if ('missing' in found) return yield* Effect.fail(new Refused({ service: 'Discord', reason: `channel ${channel}: ${found.missing}`, status: null, plain: found.missing }));
    return found.channel;
  }

  /** The bot's account id, read once: a new token is a new bot only after a restart, which the dashboard's token change makes. */
  private *bot(): Effect.fn.Return<string, SourceFailure> {
    if (this.maybeBot !== null) return this.maybeBot;
    const me = yield* this.api.me();
    this.maybeBot = me.id;
    return me.id;
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<(typeof Ref)['Type']> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  private keyOf(input: { readonly channel: string; readonly message: string }): string {
    return keyOf({ of: this.id, id: `${input.channel}/${input.message}` });
  }

  private titleOf(channel: Channel): string {
    return channel.name === undefined || channel.name === null ? 'a Discord channel' : `#${channel.name}`;
  }

  private link(input: { readonly channel: Channel; readonly message?: string }): string {
    return discordLink({ guild: Option.fromNullishOr(input.channel.guild_id), channel: input.channel.id, ...(input.message === undefined ? {} : { message: input.message }) });
  }

  private place(input: { readonly channel: string; readonly found: Channel | null; readonly missing: string | null }): NamedPlace {
    const { channel, found, missing } = input;
    return {
      id: channel, kind: 'discord-channel', name: found === null ? null : this.titleOf(found), missing, entries: [],
      link: found === null ? discordLink({ guild: Option.none(), channel }) : this.link({ channel: found }),
    };
  }
}
