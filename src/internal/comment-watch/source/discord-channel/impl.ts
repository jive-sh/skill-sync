/**
 * THE WATCHED DISCORD CHANNELS AS ONE SOURCE OF COMMENTS, read and answered as this machine's bot (`api.ts`). Each read asks
 * each channel, and each thread the bot started in it, for the messages after the newest it read last; what was there when a
 * channel was first watched is not new.
 *
 * A message in a channel that is for the agent starts a conversation: the bot answers it in a public thread it starts on that
 * message. In that thread, as in the channel, a message is the next comment of the conversation only where it mentions the bot
 * or tags the agent (`messages.ts`); any other message there is people talking to each other. For a comment saved without a
 * thread, the bot uses its own existing thread on that message or answers with a Discord reply to the message. Which posts
 * are verdicts on a plan is decided by `verdicts.ts`, the same for every place. An update linked to an open plan belongs to
 * the same decision.
 *
 * Discord's current reactions determine whether 👀 needs to change. Its timing is only for the reply.
 */
import { Effect, Option, Result, Schema } from 'effect';
import { unavailableImages, type ImageProvider, type UploadedImage } from '../../images';
import { keyOf } from '../../key';
import { afterOpening, commandOf, EYES, isAcknowledgement, isDone, isPlan, isReceipt } from '../../protocol';
import { readSettlement } from '../../settlement';
import type { WatchStoreError } from '../../store/interface';
import { created, type Pickup } from '../../notice';
import type { HistoryWindow } from '../interface';
import { VERDICT_KIND, verdictOfEmoji, verdictOfText, type Said, type Verdict } from '../../verdicts';
import type { NamedPlace } from '../../watching';
import { feedbackFields, Refused, ServiceUnavailable, type ICommentSource, type Listed, type Listing, type PreparedReply, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type SuggestedTitle, type ThreadPost, type TitleApplied, type TitleContext } from '../interface';
import { titleKey, titleSuggestion, titleWords } from '../../title';
import { compareSnowflakes, MESSAGE_CONTENT, PAGE, snowflakeBefore, type BaseMessage, type Channel, type DiscordApi, type Message } from './api';
import { botPosts, botReplies, isComment, isPersons, isReadable, isSettlementNotice, isWritten, missingPermissionNotice, nameOf, postsOf, RESOLVING, splitForDiscord, textOf, THREAD_CREATED, threadNameOf, wordsOf, type ConversationPost } from './messages';
import { DiscordReactions, ReactionCursor, type HumanReaction } from './reactions';
import { proposalBody, updatesPlan } from './approval';
import { replyParts } from './reply-parts';
import { channelPermissions, DISCORD_PERMISSION, holds } from './permissions';
import { discordLink, Snowflake, type DiscordChannelSettings } from './settings';

/** How far back a comment's conversation is read for the agent. */
const CONVERSATION_DEPTH = 10;
const NOT_THERE = "the channel is not there, or the bot isn't in it";
const NOT_ALLOWED = "the bot can't read this channel: it needs View Channel and Read Message History there";
const UNREADABLE = "(the bot can't read this message: it doesn't mention the bot)";
/** The entry `skill-sync watching` shows under each channel for how the bot answers there. */
const THREADS_ENTRY = 'threads';
const REMOVED = 'archived and deleted the thread and its original channel message';
const HAS_THREAD = 1 << 5;

/** Discord returns microseconds on archive but persists milliseconds. Never round into the next millisecond. */
const discordMillis = (timestamp: string): number => {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(timestamp);
  if (!match) return Number.NaN;
  const [, clock, fraction = '', zone] = match;
  // Date.parse normalizes some impossible dates. Verify the calendar and time before applying the offset.
  const local = new Date(`${clock}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== clock) return Number.NaN;
  return Date.parse(`${clock}.${fraction.padEnd(3, '0').slice(0, 3)}${zone}`);
};

/** Keep the author's identity and edits, never the message text or a temporary attachment URL. */
const revision = (message: BaseMessage) => keyOf({ of: message.channel_id, id: JSON.stringify({
  id: message.id, author: message.author.id, type: message.type, content: message.content,
  edited: message.edited_timestamp ?? null, attachments: message.attachments ?? [],
}) });

const Waiting = Schema.Struct({
  channel: Schema.String,
  message: Schema.String,
  /** The watched channel a thread is in; absent for a message in the watched channel itself, as before 0.27.0. */
  parent: Schema.optionalKey(Schema.String),
});
/** The newest plan of a conversation, whose 👍 and 👎 are read until one decides it. */
const OpenPlan = Schema.Struct({ channel: Schema.String, message: Schema.String, parent: Schema.String, conversation: Schema.String,
  /** Keep no message text. Re-read the proposal at approval and refuse changed terms. */
  digest: Schema.optionalKey(Schema.String),
  updates: Schema.optionalKey(Schema.Array(Schema.String)),
});
type OpenPlan = typeof OpenPlan.Type;
/** A thread of the bot's with the agent's Done in it: the latest Done, and who had put ✅ on the message the thread was started on when the watch first saw that Done. */
const Settling = Schema.Struct({
  parent: Schema.String, done: Schema.String, checkedBefore: Schema.Array(Schema.String),
  /** Recovery identifies the Done, never a historical instruction to delete anything. */
  recovered: Schema.optionalKey(Schema.Struct({ through: Snowflake, checks: Schema.Array(Snowflake) })),
});
type Settling = typeof Settling.Type;
const Cursor = Schema.fromJsonString(Schema.Struct({
  /** The newest message read in each watched channel: what is after it is new. */
  after: Schema.Record(Schema.String, Schema.String),
  /** Exclusive first-watch boundaries, independent for each channel and thread. Older cursors start at their last read. */
  first: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** A thread archived on the first read has no position of its own when it becomes active. */
  started: Schema.optionalKey(Schema.Record(Schema.String, Snowflake)),
  watchIds: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  sweptAt: Schema.optionalKey(Schema.Finite),
  retryHistory: Schema.optionalKey(Schema.Array(Snowflake)),
  /** The newest message read in each thread the bot started, with the channel it is in. */
  threads: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ parent: Schema.String, after: Schema.String }))),
  /** Comments found earlier whose 👀 may still have to change, until a read sees it right. */
  looking: Schema.Array(Waiting),
  plans: Schema.optionalKey(Schema.Array(OpenPlan)),
  reactions: Schema.optionalKey(ReactionCursor),
  /** Each thread of the bot's whose discussion a person can now settle, by its id. */
  settling: Schema.optionalKey(Schema.Record(Schema.String, Settling)),
}));
type Cursor = (typeof Cursor)['Type'];
const Ref = Schema.fromJsonString(Schema.Struct({
  /** Where the comment, or the plan, is. */
  channel: Schema.String,
  message: Schema.String,
  watchId: Schema.optionalKey(Schema.String),
  /** The watched channel for a new conversation first seen in a child thread. */
  parent: Schema.optionalKey(Schema.String),
  /** Absent on older comments and where the bot could not start threads. */
  thread: Schema.optionalKey(Schema.String),
  reactor: Schema.optionalKey(Schema.String),
  root: Schema.optionalKey(Schema.String),
  /** Only new settlement signals carry this snapshot. Only a confirmed archive advances it to archived. */
  settlement: Schema.optionalKey(Schema.Struct({
    parent: Snowflake, last: Snowflake, archiveTimestamp: Schema.String, archived: Schema.Boolean,
    /** Only a new human signal can bind the starter to the bot and server that read it. */
    cleanup: Schema.optionalKey(Schema.Struct({
      bot: Snowflake, guild: Snowflake, starter: Schema.String, discussion: Schema.String,
      stage: Schema.Literals(['new', 'notifying', 'announced', 'archived', 'deleting', 'deleted']),
      notice: Schema.optionalKey(Snowflake),
      checks: Schema.optionalKey(Schema.Number),
    })),
  })),
}));
type Ref = (typeof Ref)['Type'];

/** A comment the listing looked at, for its 👀. */
interface Looked { readonly key: string; readonly message: BaseMessage; readonly parent: string }
/** What a server tells of the bot: its roles, every role's permissions, and the threads not archived. */
interface Server { readonly member: ReadonlyArray<string>; readonly roles: ReadonlyArray<{ readonly id: string; readonly permissions: string }>; readonly threads: ReadonlyArray<Channel> }
/** What the bot may do in a channel, and what `skill-sync watching` says of what it may not. */
interface Abilities { readonly startsThreads: boolean; readonly missing: string | null }

export class DiscordChannelSource implements ICommentSource {
  readonly id = 'discord';
  readonly settlesWholeConversation = true;
  readonly settings: ReadonlyArray<NamedPlace>;
  /** Replies longer than one message are split (`splitForDiscord`). */
  readonly maxPostBytes = Option.none<number>();
  /** The bot's account id: who the comments mention, and whose posts are mine. */
  private maybeBot: string | null = null;
  /** The channels and threads as the last read found them. */
  private readonly channels = new Map<string, Channel>();
  /** The watched project of each readable channel and active bot-owned thread in the last successful listing. */
  private reminderProjects: ReadonlyMap<string, DiscordChannelSettings> = new Map();
  /** The comments the last listing looked at, with their reactions as it read them. */
  private last: ReadonlyArray<Looked> = [];
  /** Comments whose 👀 was right when last shown, so the next listing looks at them no more. */
  private readonly settled = new Set<string>();
  private restored = false;
  private fullListing = false;
  /** The likes the last listing had seen: one not among them is feedback no event holds yet. None before the first listing. */
  private maybeSeenLikes: Option.Option<typeof ReactionCursor.Type> = Option.none();

  constructor(private readonly set: { readonly channels: ReadonlyArray<DiscordChannelSettings>; readonly tag: string }, private readonly api: DiscordApi) {
    this.settings = set.channels.map((c) => this.place({ channel: c.channel, found: null, missing: null, threads: null }));
  }

  /** The original delivery already established that the message was for this bot. Do not reinterpret older tags. */
  acceptsReminder(event: Pick<SourceEvent, 'ref' | 'target' | 'key' | 'post' | 'kind'>): boolean {
    const ref = Schema.decodeUnknownOption(Ref)(event.ref);
    if (Option.isNone(ref) || event.target.kind !== 'project') return false;
    const { channel, message, thread } = ref.value;
    const settings = this.reminderProjects.get(channel);
    if (settings?.project !== event.target.id || settings.watchId !== ref.value.watchId) return false;
    // A channel comment may name the thread it will start. A reply in a thread names that thread as its channel.
    return thread === undefined || thread === channel || thread === message;
  }

  *newSince(cursor: Option.Option<string>, unanswered: () => ReadonlyArray<Pick<SourceEvent, 'ref'>> = () => [], history?: HistoryWindow, pickup?: Pickup): Effect.fn.Return<Listing, SourceFailure> {
    const was: Cursor = Option.isNone(cursor) ? { after: {}, looking: [] } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const bot = yield* this.bot();
    const focus = pickup?.notice;
    const continuing = new Set(this.set.channels.filter((c) => c.watchId === was.watchIds?.[c.channel] && was.after[c.channel] !== undefined).map((c) => c.channel));
    // Both paths must use the same first-read boundary, even for a newly discovered thread that
    // is older than the parent channel's current cursor.
    const threadWindow = (channel: string, thread: string, previous: string) => {
      const baseline = compareSnowflakes(thread, previous) < 0 ? previous : thread;
      const kept = was.threads?.[thread];
      const first = was.first?.[channel] ?? previous;
      const boundary = kept?.parent === channel ? was.first?.[thread] ?? kept.after :
        compareSnowflakes(thread, first) > 0 ? thread : was.started?.[channel] ?? baseline;
      const from = kept?.parent === channel ? kept.after : compareSnowflakes(boundary, baseline) > 0 ? boundary : baseline;
      return { boundary, from };
    };
    this.fullListing = !focus;
    let direct: Message | undefined;
    let late: Message | undefined;
    let marked: string | undefined;
    const unavailable = () => new ServiceUnavailable({
      service: 'Discord', reason: 'the notified message or its active thread is not visible yet', plain: 'waiting for Discord to show the notified message',
    });
    if (pickup && focus) {
      this.last = [];
      const skip = { events: [], settles: [], notes: [], watched: [], cursor: Option.getOrThrow(cursor) };
      const previous = was.after[focus.resource];
      if (focus.bot !== bot || !Schema.is(Snowflake)(focus.conversation) || !Schema.is(Snowflake)(focus.post) ||
          !this.set.channels.some(c => c.channel === focus.resource)) return skip;
      if (previous === undefined || !continuing.has(focus.resource)) return yield* Effect.fail(unavailable());
      const location = yield* this.channelOf(focus.conversation);
      if ('missing' in location) return yield* Effect.fail(unavailable());
      if (location.channel.guild_id !== focus.tenant || location.channel.id !== focus.conversation) return skip;
      const thread = focus.resource !== focus.conversation;
      if (thread && (location.channel.owner_id !== bot || location.channel.parent_id !== focus.resource || location.channel.thread_metadata?.archived !== false)) return skip;
      const { from, boundary } = thread ? threadWindow(focus.resource, focus.conversation, previous) :
        { from: previous, boundary: was.first?.[focus.resource] ?? previous };
      if (focus.kind === 'comment' && compareSnowflakes(focus.post, boundary) > 0) {
        const at = { channel: focus.conversation, message: focus.post };
        const found = yield* this.api.message(at);
        if (Option.isNone(found) || found.value.id !== focus.post || found.value.channel_id !== focus.conversation) {
          return yield* Effect.fail(unavailable());
        }
        const message = found.value;
        const input = { message, bot, tag: this.set.tag };
        const key = this.keyOf(at);
        if (compareSnowflakes(focus.post, from) <= 0) {
          // Replay older posts only through the missed-reply checks, including answers and plan age.
          if (!history) return yield* Effect.fail(unavailable());
          late = message;
        } else {
          direct = message;
          if (isReadable(input) && isComment(input) && !this.completes(input) &&
              verdictOfText({ text: textOf(input), tag: this.set.tag }) === null && pickup.eligible(key, message.id) &&
              !message.reactions?.some(r => r.me && r.emoji.name === EYES)) {
            const confirmed = pickup.requested(key, created(message.timestamp));
            const done = yield* Effect.result(Effect.gen(() => this.api.react({ ...at, emoji: EYES, reacted: true })));
            if (Result.isSuccess(done)) { confirmed(); marked = key; }
          }
        }
      }
    }
    // Discord's single-message endpoint can see a post before the channel page includes it. Supply
    // that same verified message to the ordinary plan, verdict and settlement logic exactly once.
    const includeDirect = (messages: ReadonlyArray<Message>, channel: string) =>
      !direct || direct.channel_id !== channel || messages.some(m => m.id === direct?.id) ? messages
        : [...messages, direct].sort((a, b) => compareSnowflakes(a.id, b.id));
    const application = yield* this.api.application();
    const after: Record<string, string> = {};
    const first: Record<string, string> = {};
    const started: Record<string, string> = {};
    const watchIds: Record<string, string> = {};
    const sweep = !focus && history && (was.sweptAt === undefined || was.sweptAt <= history.dueBefore) ? history : undefined;
    const sweptAt = sweep?.now ?? was.sweptAt;
    const historyNotes: string[] = [];
    const unreadThreads = new Set<string>();
    const retryHistory = new Set((was.retryHistory ?? []).filter((id) => continuing.has(was.threads?.[id]?.parent ?? id)));
    let revisited = 0;
    const threads: Record<string, { readonly parent: string; readonly after: string }> = {};
    const plans = new Map((was.plans ?? []).filter((p) => continuing.has(p.parent)).map((p) => [p.conversation, p]));
    const reactions = new DiscordReactions(this.api, bot, was.reactions && {
      ...was.reactions, history: Object.fromEntries(Object.entries(was.reactions.history).filter(([, page]) => continuing.has(page.parent))),
    });
    const replies = new Map<string, Taken[]>();
    const decided = new Map<string, SourceEvent | null>();
    const servers = new Map<string, Server>();
    const reminderProjects = new Map<string, DiscordChannelSettings>();
    const watched: NamedPlace[] = [];
    const events: Array<Omit<Listed, 'conversation'>> = [];
    const settles: SettleSignal[] = [];
    const settling: Record<string, Settling> = focus ? { ...was.settling } : {};
    if (focus) delete settling[focus.conversation];
    const comments: Looked[] = [];
    let read = 0;
    let unreadable = 0;
    const take = (reading: Taken, channel: Channel, recovered = false) => {
      const plan = [...plans.values()].find((p) => p.channel === reading.looked.message.channel_id &&
        (p.channel === p.parent ? reading.ancestors.includes(p.message) : p.conversation === p.channel) &&
        compareSnowflakes(p.message, reading.event.post) < 0);
      // A historical verdict is never an ordinary order. Only the existing decision path can emit it.
      if (recovered && reading.verdict !== null) {
        if (plan?.digest === undefined || plan.updates?.some((id) => compareSnowflakes(id, reading.event.post) >= 0)) return;
        if (reading.to !== plan.message && !plan.updates?.includes(reading.to)) return;
        if (['approved', 'rejected'].some((verdict) => history?.known(this.keyOf({ channel: plan.channel, message: `${plan.message}/${verdict}` })))) return;
        // Suppress an invalid or losing signal. A verified decision replaces this entry below.
        decided.set(reading.event.key, null);
      }
      const planWords = plan === undefined ? undefined : reading.botWords.get(plan.message);
      const event = plan === undefined ? reading.event : {
        ...reading.event, discordPlan: this.link({ channel, at: plan.channel, message: plan.message }),
        ...(planWords === undefined ? {} : { pendingPlan: planWords }),
      };
      events.push({ before: false, event });
      if (plan && reading.verdict !== null && (reading.to === plan.message || plan.updates?.includes(reading.to))) {
        replies.set(plan.message, [...replies.get(plan.message) ?? [], reading]);
      }
      comments.push(reading.looked);
    };

    // Keep successes even if Discord won't return context for another message in this window.
    const revisit = (place: HistoryPlace) => Effect.gen({ self: this }, function* () {
      const id = place.thread?.id ?? place.channel.id;
      const discovered = place.thread !== undefined && was.threads?.[id] === undefined;
      if (!history || (focus ? late?.channel_id !== id : !sweep && !retryHistory.has(id) && !discovered)) return;
      retryHistory.delete(id);
      const cutoff = snowflakeBefore(history.since);
      const after = compareSnowflakes(first[id]!, cutoff) > 0 ? first[id]! : cutoff;
      if (compareSnowflakes(after, place.through) >= 0 || (late && compareSnowflakes(late.id, after) <= 0)) return;
      const result = yield* Effect.result(Effect.gen(() => this.everyAfter({ channel: id, after: late?.id ?? after })));
      if (Result.isFailure(result)) {
        if (focus) return yield* Effect.fail(result.failure);
        retryHistory.add(id);
        historyNotes.push(`history for ${id} could not be read: ${result.failure.reason}`);
        return;
      }
      const answered = new Set(result.success.filter((m) => m.author.id === bot && isWritten(m) && !isReceipt(m.content) && !isSettlementNotice(m.content))
        .map((m) => m.message_reference?.message_id));
      for (const message of late ? [late] : result.success) {
        if (compareSnowflakes(message.id, place.through) > 0 || answered.has(message.id) ||
            !isComment({ message, bot, tag: this.set.tag }) || this.completes({ message, bot }) ||
            history.known(this.keyOf({ channel: id, message: message.id }))) continue;
        const checked = yield* Effect.result(Effect.gen(() => this.missed({ place, message, bot })));
        if (Result.isFailure(checked)) {
          if (focus) return yield* Effect.fail(checked.failure);
          retryHistory.add(id);
          historyNotes.push(`history for ${id}/${message.id} could not be read: ${checked.failure.reason}`);
        } else if (Option.isSome(checked.success)) {
          if (late && checked.success.value.verdict === null) pickup?.eligible(checked.success.value.event.key, message.id);
          take(checked.success.value, place.channel, true);
          revisited++;
        }
      }
    });

    for (const settings of this.set.channels) {
      const { channel, project, watchId } = settings;
      if (focus && channel !== focus.resource) continue;
      if (watchId) watchIds[channel] = watchId;
      const previous = continuing.has(channel) ? was.after[channel] : undefined;
      if (previous !== undefined) {
        first[channel] = was.first?.[channel] ?? previous;
        if (was.started?.[channel] !== undefined) started[channel] = was.started[channel];
        for (const [id, kept] of Object.entries(was.threads ?? {})) {
          if (kept.parent !== channel) continue;
          first[id] = was.first?.[id] ?? kept.after;
          threads[id] = kept;
        }
      }
      const found = yield* this.channelOf(channel);
      if ('missing' in found) {
        if (focus) return yield* Effect.fail(unavailable());
        if (previous !== undefined) {
          after[channel] = previous;
          for (const [thread, kept] of Object.entries(was.settling ?? {})) if (kept.parent === channel) settling[thread] = kept;
        }
        watched.push(this.place({ channel, found: null, missing: found.missing, threads: null }));
        continue;
      }
      const guild = found.channel.guild_id;
      let server: Server | null = guild === undefined ? null : servers.get(guild) ?? null;
      if (guild !== undefined && server === null) {
        server = { ...(yield* this.api.rolesInServer({ guild, bot })), threads: yield* this.api.activeThreads(guild) };
        servers.set(guild, server);
      }
      const can = this.abilities({ channel: found.channel, server, bot, application });
      watched.push(this.place({ channel, found: found.channel, missing: null, threads: can.missing }));
      // Threads the bot started on messages in this channel: the conversations it answers there.
      const own = (server?.threads ?? []).filter((t) => t.parent_id === channel && t.owner_id === bot);
      if (focus && focus.conversation !== channel && !own.some(t => t.id === focus.conversation)) return yield* Effect.fail(unavailable());
      reminderProjects.set(channel, settings);
      for (const thread of own) reminderProjects.set(thread.id, settings);
      if (previous === undefined) {
        // Everything there now was there before the channel was first watched.
        const [newest] = yield* this.api.messages({ channel, after: Option.none() });
        after[channel] = newest?.id ?? '0';
        first[channel] = after[channel];
        if (history) started[channel] = snowflakeBefore(history.now);
        yield* reactions.read({ channel, parent: channel, through: after[channel], newer: [] });
        for (const t of own) {
          const through = t.last_message_id ?? (yield* this.api.messages({ channel: t.id, after: Option.none() }))[0]?.id ?? t.id;
          threads[t.id] = { parent: channel, after: through };
          first[t.id] = through;
          yield* reactions.read({ channel: t.id, parent: channel, through, newer: [] });
        }
        continue;
      }
      const readParent = !focus || focus.conversation === channel;
      const messages = readParent ? includeDirect(yield* this.everyAfter({ channel, after: previous }), channel) : [];
      if (readParent) yield* reactions.read({ channel, parent: channel, through: previous, newer: messages });
      read += messages.length;
      after[channel] = messages.at(-1)?.id ?? previous;
      // A reply among the same messages can decide a plan before reactions are considered.
      this.notePlans({ channel: found.channel, plans, messages, bot, parent: channel, conversationOf: (m) => m.message_reference?.message_id ?? null });
      for (const message of messages.filter((m) => isComment({ message: m, bot, tag: this.set.tag }) && !this.completes({ message: m, bot }))) {
        const taken = yield* this.channelComment({ message, channel: found.channel, project, bot, startsThreads: can.startsThreads });
        take(taken, found.channel);
      }

      yield* revisit({ channel: found.channel, project, through: previous, startsThreads: can.startsThreads, own });

      for (const thread of own) {
        if (focus && thread.id !== focus.conversation) continue;
        this.channels.set(thread.id, thread);
        // The old cursor omitted archived threads. On rediscovery, don't turn historical likes into new approvals.
        const { boundary, from } = threadWindow(channel, thread.id, previous);
        first[thread.id] = boundary;
        // A thread can disappear after Discord lists it. Finish its reads before changing its cursor or deciding a plan.
        const kept = was.settling?.[thread.id];
        const batch = yield* Effect.result(Effect.gen({ self: this }, function* () {
          const inThread = includeDirect(yield* this.everyAfter({ channel: thread.id, after: from }), thread.id);
          const readings: Taken[] = [];
          for (const message of inThread.filter(isPersons)) {
            if (!isReadable({ message, bot })) {
              unreadable += 1;
              continue;
            }
            if (this.completes({ message, bot }) || !isComment({ message, bot, tag: this.set.tag })) continue;
            readings.push(yield* this.threadComment({ message, thread, channel: found.channel, project, bot }));
          }
          const checked = yield* this.settleSignals({ thread, channel: found.channel, project, bot, newer: inThread, kept,
            through: from, verifiedDone: history?.verifiedDone });
          yield* reactions.read({ channel: thread.id, parent: channel, through: from, newer: inThread });
          return { inThread, readings, checked };
        }));
        if (Result.isFailure(batch)) {
          if (focus) return yield* Effect.fail(batch.failure);
          unreadThreads.add(thread.id);
          if (kept) settling[thread.id] = kept;
          if (sweep) retryHistory.add(thread.id);
          historyNotes.push(`thread ${thread.id} could not be read: ${batch.failure.reason}`);
          continue;
        }
        const { inThread, readings, checked } = batch.success;
        read += inThread.length;
        threads[thread.id] = { parent: channel, after: inThread.at(-1)?.id ?? from };
        this.notePlans({ channel: found.channel, plans, messages: inThread, bot, parent: channel, conversationOf: () => thread.id });
        yield* revisit({ channel: found.channel, project, through: from, thread });
        for (const reading of readings) take(reading, found.channel);
        settles.push(...checked.signals);
        if (Option.isSome(checked.maybeKept)) settling[thread.id] = checked.maybeKept.value;
      }
    }

    const missing = watched.filter((p) => p.missing !== null).map((p) => p.id);
    const stillWatched = new Set(this.set.channels.map((c) => c.channel));
    if (focus?.kind === 'reaction' && !missing.includes(focus.resource) && reminderProjects.has(focus.conversation)) {
      yield* reactions.changed({ channel: focus.conversation, parent: focus.resource, message: focus.post });
    }
    const likes: HumanReaction[] = [];
    // Read the explicit plan even when it is off the rotating history page. Resolve all its signals together.
    const open = new Map<OpenPlan, Message>();
    for (const [conversation, plan] of plans) {
      if (!stillWatched.has(plan.parent)) { plans.delete(conversation); continue; }
      if (missing.includes(plan.parent) || unreadThreads.has(plan.channel) || (focus && plan.channel !== focus.conversation)) continue;
      const message = yield* this.api.message(plan);
      if (Option.isNone(message) || message.value.author.id !== bot || !isWritten(message.value) || !isPlan(message.value.content)) {
        plans.delete(conversation);
        continue;
      }
      open.set(plan, message.value);
      likes.push(...(yield* reactions.onPlan({ message: message.value, parent: plan.parent })));
    }
    const linked = new Set([...open.keys()].flatMap((plan) => plan.updates ?? []));
    likes.push(...(yield* reactions.remaining(linked)));
    const consumed = new Set<HumanReaction>();
    for (const [plan, message] of open) {
      const ids = [plan.message, ...plan.updates ?? []];
      const signals = likes.filter((like) => like.message.channel_id === plan.channel && ids.includes(like.message.id));
      const answers = replies.get(plan.message) ?? [];
      if (signals.length === 0 && answers.length === 0) continue;
      const rejection = answers.find((r) => r.verdict === 'rejected') ?? signals.find((r) => verdictOfEmoji(r.emoji) === 'rejected');
      const signal = rejection ?? answers[0] ?? signals[0];
      if (signal === undefined) continue;
      const channel = yield* this.channelOrFail(plan.parent);
      const project = this.set.channels.find((c) => c.channel === plan.parent)!.project;
      const thread = servers.get(channel.guild_id ?? '')?.threads.find((t) => t.id === plan.channel && t.owner_id === bot && t.parent_id === plan.parent);
      if (plan.channel !== plan.parent && thread === undefined) continue;
      const event = yield* this.decision({ plan, message, bot, project, channel, rejected: rejection !== undefined, signal, thread });
      plans.delete(plan.conversation);
      if (Option.isNone(event)) continue;
      // Keep a reply verdict at its original position. Other signals on this plan make no additional item.
      for (const answer of answers) decided.set(answer.event.key, answer === signal ? event.value : null);
      if (!('event' in signal)) events.push({ before: false, event: event.value });
      reactions.decided({ messages: ids, people: new Set([...answers.map((a) => a.author), ...signals.map((s) => s.user.id)]) });
      for (const like of signals) consumed.add(like);
    }
    for (const like of likes) {
      if (consumed.has(like) || verdictOfEmoji(like.emoji) !== 'approved') continue;
      const project = this.set.channels.find((c) => c.channel === like.parent)!.project;
      events.push({ before: false, event: yield* this.feedback({ like, bot, project, plans }) });
    }

    // 0.27.0 dropped unanswered comments after a style refusal. Restore their references without replaying deliveries.
    const pending = new Map(was.looking.filter((w) => continuing.has(w.parent ?? w.channel)).map((w) => [w.message, w]));
    if (!focus && !this.restored) for (const event of unanswered()) {
      const ref = yield* this.refOf(event);
      if (ref.watchId !== reminderProjects.get(ref.channel)?.watchId) continue;
      if (pending.has(ref.message)) continue;
      if (ref.thread !== ref.channel) pending.set(ref.message, { channel: ref.channel, message: ref.message });
      else {
        // An archived thread may no longer be in the cursor or the active threads.
        const thread = yield* this.channelOf(ref.channel);
        if ('channel' in thread && thread.channel.owner_id === bot && thread.channel.parent_id) {
          pending.set(ref.message, { channel: ref.channel, message: ref.message, parent: thread.channel.parent_id });
        }
      }
    }
    // Keep checking each comment until its reply is posted and 👀 is gone.
    // One in a channel that could not be read now is kept for a read that can.
    const listed = new Set(comments.map((c) => c.message.id));
    const earlier: Looked[] = [];
    const unread: Array<typeof Waiting.Type> = [];
    for (const waiting of pending.values()) {
      if (focus && waiting.channel !== focus.conversation) { unread.push(waiting); continue; }
      const parent = waiting.parent ?? waiting.channel;
      if (listed.has(waiting.message) || this.settled.has(waiting.message) || !stillWatched.has(parent)) continue;
      if (missing.includes(parent) || unreadThreads.has(waiting.channel)) { unread.push(waiting); continue; }
      const again = yield* this.api.message(waiting);
      if (Option.isSome(again)) earlier.push({ key: this.keyOf(waiting), message: again.value, parent });
    }
    const looking = [...earlier, ...comments.filter((c) => !decided.has(c.key))];
    this.last = marked ? looking.filter(row => row.key !== marked) : looking;
    if (!focus) this.reminderProjects = reminderProjects;
    else {
      const kept = [...this.reminderProjects].filter(([id]) => id !== focus.resource && was.threads?.[id]?.parent !== focus.resource);
      this.reminderProjects = new Map([...kept, ...reminderProjects]);
    }
    this.settled.clear();
    this.maybeSeenLikes = Option.some(reactions.cursor(stillWatched));
    const readChannels = this.set.channels.length - missing.length;
    return {
      events: events.flatMap((listed) => {
        const verdict = decided.get(listed.event.key);
        return verdict === undefined ? [listed] : verdict === null ? [] : [{ before: false, event: verdict }];
      }).map((listed) => {
        const ref = Schema.decodeUnknownSync(Ref)(listed.event.ref);
        const settings = reminderProjects.get(ref.channel);
        const parent = settings?.harness && settings.channel !== ref.channel ? settings.channel : undefined;
        const watchId = settings?.watchId;
        const event = watchId || parent ? { ...listed.event, ref: JSON.stringify({ ...ref, watchId, parent }) } : listed.event;
        return { ...listed, event, conversation: conversationOf(ref) };
      }),
      settles,
      cursor: JSON.stringify({
        after, first, started, watchIds, retryHistory: [...retryHistory], ...(sweptAt === undefined ? {} : { sweptAt }),
        threads, reactions: reactions.cursor(stillWatched),
        looking: [...unread, ...looking.map((c) => ({ channel: c.message.channel_id, message: c.message.id, ...(c.parent === c.message.channel_id ? {} : { parent: c.parent }) }))],
        plans: [...plans.values()],
        settling,
      } satisfies Cursor),
      watched,
      notes: [
        `${readChannels} channel${readChannels === 1 ? '' : 's'} and ${Object.keys(threads).length} thread${Object.keys(threads).length === 1 ? '' : 's'} read, ${read} new message${read === 1 ? '' : 's'}, ${events.length} for the bot`,
        ...(sweep || revisited > 0 ? [`re-read recent history, ${revisited} possible misses`] : []), ...historyNotes,
        ...(unreadable === 0 ? [] : [`${unreadable} message${unreadable === 1 ? '' : 's'} in the bot's threads it can't read without the Message Content intent`]),
        ...(missing.length === 0 ? [] : [`not read: channel ${missing.join(', ')}`]),
      ],
    };
  }

  /**
   * Shows 👀, the bot's reaction, on each queued comment until a reply to it is recorded, and takes it off once one is. One
   * never queued here is left alone: only the bot's own reaction is ever changed.
   */
  *showReceived({ isQueued, isAnswered, timing }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, WatchStoreError> {
    // Find has now committed the restored cursor.
    if (this.fullListing) this.restored = true;
    const failed: string[] = [];
    let changed = 0;
    for (const { key, message } of this.last) {
      const wanted = isQueued(key) && !isAnswered(key);
      const shown = (message.reactions ?? []).some((r) => r.me && r.emoji.name === EYES);
      if (wanted === shown || (!wanted && !isAnswered(key))) {
        if (!wanted) this.settled.add(message.id);
        continue;
      }
      const eyesAt = wanted ? timing?.now() : undefined;
      const done = yield* Effect.result(Effect.gen(() => this.api.react({ channel: message.channel_id, message: message.id, emoji: EYES, reacted: wanted })));
      if (Result.isFailure(done)) {
        failed.push(`👀 could not be ${wanted ? 'added' : 'taken off'}: ${done.failure.reason}`);
        continue;
      }
      changed += 1;
      if (timing !== undefined && eyesAt !== undefined && typeof message.timestamp === 'string' &&
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(message.timestamp)) {
        const messageAt = Date.parse(message.timestamp) / 1000;
        if (Number.isFinite(messageAt) && messageAt <= eyesAt) yield* timing.record({ key, messageAt, eyesAt });
      }
      if (!wanted) this.settled.add(message.id);
    }
    return { changed, failed };
  }

  /** The comment, then each reply of the bot's after it in its conversation, every part of one as one post. */
  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const { ref, started } = yield* this.conversation(event);
    const bot = yield* this.bot();
    const comment = yield* this.api.message(ref);
    if (Option.isNone(comment)) return yield* Effect.fail(this.gone(ref));
    const channel = yield* this.channelOrFail(ref.channel);
    const where = ref.thread ?? ref.channel;
    // A thread not started yet holds no reply.
    const after = started ? yield* this.everyAfter({ channel: where, after: ref.message }) : [];
    // A retry of a reaction reply must match the target, even when another reply in this thread has identical words.
    const replies = ref.thread === undefined || ref.reactor !== undefined || comment.value.author.id === bot
      ? botReplies({ messages: after, to: ref.message, bot }) : botPosts({ messages: after, bot });
    const link = (message: string) => this.link({ channel, at: where, message });
    return [
      { post: comment.value.id, author: nameOf(comment.value.author), text: textOf({ message: comment.value, bot, tag: this.set.tag }), url: this.link({ channel, at: ref.channel, message: comment.value.id }), mine: comment.value.author.id === bot },
      ...replies.map((r) => ({
        post: r.first, author: 'the bot', text: r.text, url: link(r.first), mine: true,
        parts: r.parts.map((m) => ({ post: m.id, text: m.content, url: link(m.id), ...(m.attachments?.length ? { files: m.attachments.map(file => ({ remote: file.filename + '/' + file.size, alt: file.description ?? '' })) } : {}) })),
      })),
    ];
  }

  /**
   * Posts the words in the comment's conversation, in as many messages as Discord's length needs: in its thread, started on
   * the comment first where it is in the channel, or as Discord replies to it where its conversation has no thread.
   */
  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const prepared = yield* this.prepareTimedReply(event);
    let first: ThreadPost | null = null;
    for (const content of splitForDiscord(text)) {
      const made = yield* prepared.send(content);
      if (first === null) first = made;
    }
    if (first === null) return yield* Effect.fail(new Refused({ service: 'Discord', reason: 'the reply holds no words', status: null, plain: 'the reply holds no words' }));
    return { ...first, text };
  }

  *images(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const ref = yield* this.refOf(event);
    const channel = yield* this.api.channel(ref.channel);
    const parent = channel.thread_metadata && channel.parent_id ? yield* this.api.channel(channel.parent_id) : channel;
    const guild = parent.guild_id;
    if (!guild) return yield* Effect.fail(unavailableImages('Discord could not confirm this server’s attachment permissions.'));
    const bot = yield* this.bot();
    const { member, roles } = yield* this.api.rolesInServer({ guild, bot });
    const permissions = channelPermissions({ guild, member: { id: bot, roles: member }, roles, overwrites: parent.permission_overwrites ?? [] });
    if (!holds({ permissions, needed: DISCORD_PERMISSION.ATTACH_FILES })) {
      return yield* Effect.fail(unavailableImages('The Discord bot needs Attach Files in the destination channel.'));
    }
    // Discord accepts files atomically with the message. Its read-back is the attachment receipt.
    return { *upload(image) { return image.name + '/' + image.bytes.length; }, *verify() {} };
  }

  *prepareTimedReply(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<PreparedReply, SourceFailure> {
    const { ref, started } = yield* this.conversation(event);
    const channel = yield* this.channelOrFail(ref.channel);
    const thread = ref.thread;
    const startsIt = thread !== undefined && thread !== ref.channel;
    if (startsIt && !started) yield* this.threadOn({ ...ref, thread });
    const post = (content: string, files?: ReadonlyArray<UploadedImage>) => files?.length
      ? this.api.attach({ channel: thread ?? ref.channel, ...(startsIt ? {} : { to: ref.message }), content, files })
      : startsIt ? this.api.post({ channel: thread, content }) : this.api.reply({ channel: thread ?? ref.channel, to: ref.message, content });
    const link = (message: string) => this.link({ channel, at: thread ?? ref.channel, message });
    return {
      parts: replyParts,
      *send(content, files) {
        const made = yield* post(content, files);
        return { post: made.id, author: 'the bot', text: content, url: link(made.id), mine: true };
      },
    };
  }

  /** Deletes Discord's notice in the channel that the bot started the comment's thread, where there is one. */
  *removeNotices(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<Removed, SourceFailure> {
    const { ref } = yield* this.conversation(event);
    if (ref.thread === undefined || ref.thread === ref.channel) return { removed: 0, failed: [] };
    const bot = yield* this.bot();
    // The notice comes right after the message the thread is started on, whose id the thread has.
    const after = yield* this.api.messages({ channel: ref.channel, after: Option.some(ref.thread) });
    const failed: string[] = [];
    let removed = 0;
    for (const notice of after.filter((m) => m.type === THREAD_CREATED && m.author.id === bot && m.message_reference?.channel_id === ref.thread)) {
      const done = yield* Effect.result(Effect.gen(() => this.api.remove({ channel: ref.channel, message: notice.id })));
      if (Result.isSuccess(done)) removed += 1;
      else failed.push(done.failure.reason);
    }
    return { removed, failed };
  }

  private *ancestors(message: Message): Effect.fn.Return<ReadonlyArray<BaseMessage>, SourceFailure> {
    const above: BaseMessage[] = [];
    const reference = message.message_reference?.message_id;
    let up: BaseMessage | null = message.referenced_message ?? null;
    if (message.referenced_message === undefined && reference !== undefined && (message.message_reference?.channel_id ?? message.channel_id) === message.channel_id) {
      up = Option.getOrNull(yield* this.api.message({ channel: message.channel_id, message: reference }));
    }
    while (up !== null && above.length < CONVERSATION_DEPTH) {
      above.unshift(up);
      const next = up.message_reference?.message_id;
      up = next === undefined ? null : Option.getOrNull(yield* this.api.message({ channel: message.channel_id, message: next }));
    }
    return above;
  }

  /** What a message in the channel that mentions the bot asks, with the chain of replies it ends, read up as far as `CONVERSATION_DEPTH`. */
  private *channelComment(input: { readonly message: Message; readonly channel: Channel; readonly project: string; readonly bot: string; readonly startsThreads: boolean }): Effect.fn.Return<Taken, SourceFailure> {
    const { message, channel, bot } = input;
    const above = yield* this.ancestors(message);
    // A chain of Discord replies is read as it is, one message a post.
    const posts = [...above, message].map((m): ConversationPost => ({ first: m, parts: [m], byBot: m.author.id === bot }));
    // A reply to the bot goes on a conversation it answered with Discord replies, before 0.27.0: it goes on there.
    const inReplies = message.referenced_message?.author.id === bot || !input.startsThreads;
    const ref: Ref = inReplies ? { channel: channel.id, message: message.id, ...(above[0] ? { root: above[0].id } : {}) } : { channel: channel.id, message: message.id, thread: message.id };
    const name = threadNameOf({ text: textOf({ message, bot, tag: this.set.tag }), tag: this.set.tag });
    return this.taken({ posts, message, bot, ref, channel, at: channel.id, project: input.project, name });
  }

  /** What a person's message in a thread the bot started asks, with the message the thread is on and the thread before it. */
  private *threadComment(input: { readonly message: Message; readonly thread: Channel; readonly channel: Channel; readonly project: string; readonly bot: string }): Effect.fn.Return<Taken, SourceFailure> {
    const { message, thread, channel, bot } = input;
    const starter = yield* this.api.message({ channel: channel.id, message: thread.id });
    const before = yield* this.api.messagesBefore({ channel: thread.id, before: message.id, limit: PAGE });
    const posts = postsOf({ messages: [...Option.toArray(starter), ...before, message], bot });
    return this.taken({
      posts, message, bot, ref: { channel: thread.id, message: message.id, thread: thread.id }, channel, at: thread.id, project: input.project,
      title: `${this.titleOf(channel)} › ${thread.name ?? 'a thread'}`,
      name: thread.name,
    });
  }

  /** An explicit Discord reply addresses its target, even when a different plan is closer. */
  private taken(input: {
    readonly posts: ReadonlyArray<ConversationPost>; readonly message: BaseMessage; readonly bot: string; readonly ref: Ref; readonly channel: Channel;
    readonly at: string; readonly project: string; readonly title?: string; readonly name: Channel['name'];
  }): Taken {
    const { posts, message, bot } = input;
    const words = (p: ConversationPost) => (p.byBot ? wordsOf(p) : p.first.content === '' ? UNREADABLE : textOf({ message: p.first, bot, tag: this.set.tag }));
    const key = this.keyOf({ channel: message.channel_id, message: message.id });
    const text = textOf({ message, bot, tag: this.set.tag });
    const above = posts.findLast((p) => p.byBot && !isReceipt(wordsOf(p)));
    return {
      author: message.author.id, ancestors: posts.map((p) => p.first.id),
      botWords: new Map(posts.filter((p) => p.byBot).map((p) => [p.first.id, wordsOf(p)])),
      to: message.message_reference?.message_id ?? above?.first.id ?? '',
      verdict: verdictOfText({ text, tag: this.set.tag }),
      event: {
        key, post: message.id, kind: 'comment', title: input.title ?? this.titleOf(input.channel), where: null,
        // The bot names the thread it starts on a channel comment.
        ...conversationTitleOf({ ref: input.ref, name: input.name, givenByWatch: input.ref.thread === message.id }),
        text, ref: JSON.stringify(input.ref satisfies Ref),
        url: this.link({ channel: input.channel, at: input.at, message: message.id }), target: { kind: 'project', id: input.project }, opening: null, acknowledgementLine: null,
        conversation: posts.slice(-CONVERSATION_DEPTH).map((p) => ({ author: p.byBot ? 'agent' : nameOf(p.first.author), text: words(p) })),
        // The pending plan is the open one `newSince` finds for the conversation; `text` shows the bot's mention as the tag.
        ...feedbackFields({ words: text, tag: this.set.tag, pendingPlan: Option.none() }),
      },
      looked: { key, message, parent: input.channel.id },
    };
  }

  /** Notes the newest plan of each conversation the bot posted one in, among new messages. */
  private notePlans(input: { readonly channel: Channel; readonly plans: Map<string, OpenPlan>; readonly messages: ReadonlyArray<BaseMessage>; readonly bot: string; readonly parent: string; readonly conversationOf: (first: BaseMessage) => string | null }): void {
    for (const post of postsOf({ messages: input.messages, bot: input.bot })) {
      if (!post.byBot) continue;
      const conversation = input.conversationOf(post.first);
      const words = wordsOf(post);
      // The author names the exact proposal. Proximity, a shared display name or the word “example” is insufficient.
      const root = [...input.plans.values()].find((p) => p.channel === post.first.channel_id &&
        updatesPlan({ words, plan: this.link({ channel: input.channel, at: p.channel, message: p.message }) }));
      if (root !== undefined) {
        // Cursors from before the upgrade have no digest for the original plan.
        const digest = root.digest === undefined ? {} : { digest: post.parts.reduce((of, m) => keyOf({ of, id: m.content }), root.digest) };
        input.plans.set(root.conversation, { ...root, ...digest, updates: [...root.updates ?? [], ...post.parts.map((m) => m.id)] });
      } else if (conversation !== null && isPlan(words) && !proposalBody(words).startsWith('- For [this plan](')) {
        input.plans.set(conversation, {
          channel: post.first.channel_id, message: post.first.id, parent: input.parent, conversation,
          digest: keyOf({ of: post.first.id, id: words }),
        });
      }
    }
  }

  /** Keep the exact target even if the conversation has moved on. Only its own thread or reply chain supplies context. */
  private *feedback(input: {
    readonly like: HumanReaction; readonly bot: string; readonly project: string; readonly plans: ReadonlyMap<string, OpenPlan>;
  }): Effect.fn.Return<SourceEvent, SourceFailure> {
    const { like: { message, parent, user, emoji }, bot, project, plans } = input;
    const channel = yield* this.channelOrFail(parent);
    const at = message.channel_id;
    const inThread = parent !== at;
    const ref: Ref = { channel: at, message: message.id, reactor: user.id, ...(inThread ? { thread: at } : {}) };
    const post = `${message.id}/like/${user.id}`;
    const context = new Map<string, BaseMessage>();
    let title = this.titleOf(channel);
    const thread = inThread ? (yield* this.channelOrFail(at)) : undefined;
    if (thread !== undefined) {
      title += ` › ${thread.name ?? 'a thread'}`;
      const starter = yield* this.api.message({ channel: parent, message: at });
      if (Option.isSome(starter)) context.set(at, starter.value);
      const before = yield* this.api.messagesBefore({ channel: at, before: message.id, limit: PAGE });
      const after = yield* this.api.messages({ channel: at, after: Option.some(message.id) });
      const posts = postsOf({ messages: [...before, message, ...after], bot });
      const index = posts.findIndex((p) => p.parts.some((part) => part.id === message.id));
      for (const p of posts.slice(Math.max(0, index - CONVERSATION_DEPTH), index + CONVERSATION_DEPTH + 1)) {
        for (const part of p.parts) context.set(part.id, part);
      }
    } else {
      for (const m of yield* this.ancestors(message)) context.set(m.id, m);
      context.set(message.id, message);
    }
    // An older plan can be outside the context window. Never pair a like with a newer plan or one in another conversation.
    const plan = inThread ? plans.get(at) : [...plans.values()].find((p) => p.channel === at && (context.has(p.message) || p.conversation === message.message_reference?.message_id));
    const pending = plan !== undefined && plan.channel === at && compareSnowflakes(plan.message, message.id) < 0 ? plan.message : undefined;
    if (pending !== undefined && !context.has(pending)) {
      const earlier = yield* this.api.message({ channel: at, message: pending });
      if (Option.isSome(earlier) && earlier.value.author.id === bot) context.set(pending, earlier.value);
    }
    const conversation = [...context.values()].sort((a, b) => compareSnowflakes(a.id, b.id)).map((m) => ({
      author: m.author.id !== bot ? nameOf(m.author)
        : m.id === pending ? 'agent (pending plan)' : m.id === message.id ? 'agent (liked message)' : 'agent',
      text: m.content === '' ? UNREADABLE : textOf({ message: m, bot, tag: this.set.tag }),
    }));
    const text = `${nameOf(user)} reacted ${emoji} to this exact message of yours:\n${message.content}`;
    return {
      key: this.keyOf({ channel: at, message: post }), post, kind: 'reaction', title, where: null, text,
      ...(thread === undefined ? {} : conversationTitleOf({ ref, name: thread.name, givenByWatch: false })),
      ref: JSON.stringify(inThread ? ref : { ...ref, root: context.keys().next().value ?? message.id }), url: this.link({ channel, at, message: message.id }), target: { kind: 'project', id: project },
      ...(pending === undefined ? {} : { discordPlan: this.link({ channel, at, message: pending }) }),
      opening: null, acknowledgementLine: null, conversation: [...conversation, { author: nameOf(user), text: emoji }],
    };
  }

  /** Every decision on a proposal has the original plan's identity, including a typed approval or a like on an update. */
  private *decision(input: {
    readonly plan: OpenPlan; readonly message: Message; readonly bot: string; readonly project: string;
    readonly channel: Channel; readonly rejected: boolean; readonly signal: HumanReaction | Taken;
    readonly thread: Channel | undefined;
  }): Effect.fn.Return<Option.Option<SourceEvent>, SourceFailure> {
    const { plan, message, bot, channel, signal, rejected } = input;
    const following = yield* this.api.messages({ channel: plan.channel, after: Option.some(plan.message) });
    const original = wordsOf(postsOf({ messages: [message, ...following], bot })[0]!);
    const url = this.link({ channel, at: plan.channel, message: plan.message });
    if (!rejected && !/^\*\*Plan\*\*\s*\n- \S/m.test(afterOpening(original))) return Option.none();
    const text = [original];
    if (!rejected) for (const id of plan.updates ?? []) {
      const part = yield* this.api.message({ channel: plan.channel, message: id });
      if (Option.isNone(part) || part.value.author.id !== bot || !isWritten(part.value)) return Option.none();
      text.push(part.value.content);
    }
    if (!rejected && plan.digest !== undefined && text.reduce((of, id) => keyOf({ of, id }), plan.message) !== plan.digest) return Option.none();
    const verdict = rejected ? 'rejected' : 'approved';
    const id = `${plan.message}/${verdict}`;
    const ref: Ref = { channel: plan.channel, message: plan.message, ...(plan.channel === plan.parent ? {} : { thread: plan.channel }) };
    return Option.some({
      key: this.keyOf({ channel: plan.channel, message: id }), post: 'event' in signal ? signal.event.post : id,
      kind: VERDICT_KIND[verdict], title: this.titleOf(channel), where: null, text: text.join('\n\n'),
      ...(rejected ? {} : conversationTitleOf({ ref, name: input.thread?.name, givenByWatch: false })),
      ref: JSON.stringify(ref), url, discordPlan: url, target: { kind: 'project', id: input.project }, opening: null, acknowledgementLine: null,
      conversation: 'event' in signal ? signal.event.conversation : [
        { author: nameOf(signal.user), text: `${signal.emoji} on ${this.link({ channel, at: plan.channel, message: signal.message.id })}` },
        { author: 'agent', text: original },
      ],
    });
  }

  /**
   * The thread a suggestion would rename, read again now: still this bot's own, active and unlocked, under a channel this
   * watch keeps for the item's project and in that channel's server, and still titled as it was when the item was found.
   */
  private *titleTarget(suggested: SuggestedTitle): Effect.fn.Return<Option.Option<{ ref: Ref; thread: string; parent: string; bot: string; name: string }>, SourceFailure> {
    const { target, suggestion, maybeFound } = suggested;
    if (Option.isNone(maybeFound)) return Option.none();
    const { conversation: thread, titleKey: found } = maybeFound.value;
    const id = Schema.is(Snowflake);
    const maybeRef = Schema.decodeUnknownOption(Ref)(suggested.ref);
    if (Option.isNone(maybeRef)) return Option.none();
    const ref = maybeRef.value;
    // The channel comment the bot started the thread on, or a message in the thread itself.
    const starter = ref.channel !== thread;
    if (ref.thread !== thread || (suggested.claim && (starter || ref.reactor !== undefined)) || (starter && ref.message !== thread) ||
        ![thread, ref.message, suggested.post].every((value) => id(value)) || !Option.contains(titleSuggestion(suggestion), suggestion) ||
        target.kind !== 'project') return Option.none();
    const bot = (yield* this.api.me()).id;
    const latest = yield* this.api.channel(thread);
    const parent = latest.parent_id;
    if (latest.id !== thread || latest.type !== 11 || latest.owner_id !== bot || !parent || parent === thread || (starter && ref.channel !== parent) ||
        !this.set.channels.some((c) => c.channel === parent && c.project === target.id) ||
        !latest.thread_metadata || latest.thread_metadata.archived || latest.thread_metadata.locked || !latest.name ||
        titleKey({ conversation: thread, title: latest.name }) !== found || titleWords(latest.name) === titleWords(suggestion)) return Option.none();
    const watched = yield* this.api.channel(parent);
    if (watched.guild_id === undefined || latest.guild_id !== watched.guild_id) return Option.none();
    return Option.some({ ref, thread, parent, bot, name: latest.name });
  }

  *titleContext(suggested: SuggestedTitle): Effect.fn.Return<Option.Option<TitleContext>, SourceFailure> {
    const maybeTarget = yield* this.titleTarget(suggested);
    if (Option.isNone(maybeTarget)) return Option.none();
    const { ref, thread, parent, bot, name } = maybeTarget.value;
    const starter = ref.channel === parent;
    const original = yield* this.api.message(ref);
    const receipt = yield* this.api.message({ channel: thread, message: suggested.post });
    if (Option.isNone(original) || original.value.id !== ref.message || original.value.channel_id !== ref.channel ||
        Option.isNone(receipt) || receipt.value.id !== suggested.post || receipt.value.channel_id !== thread ||
        receipt.value.author.id !== bot || !isWritten(receipt.value) ||
        (!starter && receipt.value.message_reference?.message_id !== ref.message)) return Option.none();
    // A claim starts the approved plan. A reply answers a person's message, or a like on one of the bot's own.
    const answer = suggested.claim ? original.value : receipt.value;
    if (answer.author.id !== bot || !isWritten(answer) ||
        (suggested.claim ? !isPlan(answer.content) || !isAcknowledgement(receipt.value.content)
          : ref.reactor === undefined ? !isPersons(original.value) : original.value.author.id !== bot || !isWritten(original.value))) return Option.none();
    const root = starter ? original : yield* this.api.message({ channel: parent, message: thread });
    if (Option.isNone(root) || root.value.id !== thread || root.value.channel_id !== parent || !isPersons(root.value)) return Option.none();
    const before = yield* this.api.messagesBefore({ channel: thread, before: suggested.post, limit: CONVERSATION_DEPTH });
    const discussion = [root.value, ...before.filter((m) => m.channel_id === thread && isWritten(m))].map((m) => m.content).filter(Boolean);
    return Option.some({ current: Option.some(name), answer: answer.content, discussion });
  }

  *applyTitle(suggested: SuggestedTitle): Effect.fn.Return<TitleApplied, SourceFailure> {
    // Never use a channel cached by Find or a name observed before classification to authorize this PATCH.
    const maybeTarget = yield* this.titleTarget(suggested);
    if (Option.isNone(maybeTarget)) return { declined: 'already applied, changed or no longer eligible' };
    const { thread } = maybeTarget.value;
    const changed = yield* this.api.renameThread({ thread, name: suggested.suggestion });
    return changed.id === thread && changed.name === suggested.suggestion ? { applied: true } : { declined: 'rename not confirmed' };
  }

  /** Whether a person's message is a COMPLETE: a command for the watch, which no agent is asked to answer. */
  private completes(input: { readonly message: BaseMessage; readonly bot: string }): boolean {
    return commandOf({ text: textOf({ message: input.message, bot: input.bot, tag: this.set.tag }), tag: this.set.tag }) === 'COMPLETE';
  }

  /**
   * Messages as the shared rules read them: the bot's replies are the agent's, a person's message that mentions the bot or tags
   * the agent is for it, and anyone else's, another bot's included, is no one's.
   */
  private said(input: { readonly messages: ReadonlyArray<BaseMessage>; readonly bot: string }): ReadonlyArray<Said<ConversationPost>> {
    return postsOf(input).map((post) => ({
      post, reactions: [],
      text: post.byBot ? wordsOf(post) : textOf({ message: post.first, bot: input.bot, tag: this.set.tag }),
      role: post.byBot ? 'agent' : isComment({ message: post.first, bot: input.bot, tag: this.set.tag }) ? 'order' : 'other',
    }));
  }

  /** Who put ✅ on a message, the bot apart; Discord is asked only where the message shows someone's. */
  private *checkedBy(input: { readonly message: BaseMessage; readonly bot: string }): Effect.fn.Return<ReadonlyArray<string>, SourceFailure> {
    const { message, bot } = input;
    const shown = (message.reactions ?? []).find((r) => r.emoji.id == null && r.emoji.name === CHECK);
    if (shown === undefined || (shown.count ?? 0) <= (shown.me ? 1 : 0)) return [];
    const users = new Set<string>();
    for (const burst of (shown.count_details?.burst ?? 0) > 0 ? [false, true] : [false]) {
      for (const user of yield* this.api.reactors({ channel: message.channel_id, message: message.id, emoji: CHECK, burst })) {
        if (user.id !== bot && user.bot !== true) users.add(user.id);
      }
    }
    return [...users];
  }

  /**
   * What settles a thread of the bot's after the agent's latest Done, whoever gives it: a `clanker COMPLETE` after it, or a
   * fresh ✅ on the Done or on the message the thread was started on. Discord dates no reaction, so a ✅ on that message
   * counts only if it was not there when the watch first saw the Done.
   */
  private *settleSignals(input: {
    readonly thread: Channel; readonly channel: Channel; readonly project: string; readonly bot: string;
    readonly newer: ReadonlyArray<Message>; readonly kept: Settling | undefined;
    readonly through: string; readonly verifiedDone: HistoryWindow['verifiedDone'];
  }): Effect.fn.Return<{ readonly signals: ReadonlyArray<SettleSignal>; readonly maybeKept: Option.Option<Settling> }, SourceFailure> {
    const { thread, channel, project, bot, newer, kept, through } = input;
    const watchId = this.set.channels.find((c) => c.channel === channel.id)?.watchId;
    const tracked = newer.findLast((m) => m.author.id === bot && isDone(m.content))?.id ?? kept?.done;
    // The cursor can outlive its settlement entry after an archive or an upgrade. Recover only a posted receipt
    // already behind that cursor. A new Done still goes through normal intake, including its first reactions.
    const from = tracked ?? Option.getOrUndefined(input.verifiedDone?.({ thread: thread.id, project, watchId }) ?? Option.none());
    if (from === undefined || !Schema.is(Snowflake)(from) || (tracked === undefined && compareSnowflakes(from, through) > 0)) {
      return { signals: [], maybeKept: Option.none() };
    }
    const first = yield* this.api.message({ channel: thread.id, message: from });
    if (Option.isNone(first) || first.value.id !== from || first.value.channel_id !== thread.id || first.value.author.id !== bot ||
        !isWritten(first.value) || !isDone(first.value.content) || ((tracked === undefined || kept?.recovered) && first.value.edited_timestamp)) {
      return { signals: [], maybeKept: Option.none() };
    }
    const messages = [first.value, ...yield* this.everyAfter({ channel: thread.id, after: from })];
    const settlement = readSettlement({ posts: this.said({ messages, bot }), tag: this.set.tag });
    if (settlement === null) return { signals: [], maybeKept: Option.none() };
    const done = settlement.done.first;
    if (done.id !== from) return { signals: [], maybeKept: Option.none() };
    const starter = yield* this.api.message({ channel: channel.id, message: thread.id });
    const onDone = yield* this.checkedBy({ message: done, bot });
    const onStarter = Option.isSome(starter) ? yield* this.checkedBy({ message: starter.value, bot }) : [];
    const checkedBefore = kept?.done === done.id ? kept.checkedBefore : onStarter;
    const recovered = tracked === undefined ? { through, checks: onDone } : kept?.done === done.id ? kept.recovered : undefined;
    const commands = recovered === undefined ? settlement.commands : settlement.commands.filter(({ first: command }) =>
      compareSnowflakes(command.id, recovered.through) > 0 && command.timestamp &&
      discordMillis(command.timestamp) >= discordMillis(thread.thread_metadata?.archive_timestamp ?? ''));
    const cleanup = Option.isSome(starter) && channel.guild_id !== undefined && thread.guild_id === channel.guild_id
      ? { cleanup: { bot, guild: channel.guild_id, starter: revision(starter.value), stage: 'new' as const,
        discussion: keyOf({ of: thread.id, id: messages.filter((m) => compareSnowflakes(m.id, done.id) >= 0).map(revision).join('/') }) } }
      : {};
    const ref = JSON.stringify({
      channel: thread.id, message: done.id, thread: thread.id,
      ...(watchId === undefined ? {} : { watchId }),
      settlement: { parent: channel.id, last: messages.at(-1)!.id, archiveTimestamp: thread.thread_metadata?.archive_timestamp ?? '', archived: false, ...cleanup },
    } satisfies Ref);
    const url = this.link({ channel, at: thread.id, message: done.id });
    const signal = (given: { readonly id: string; readonly said: string }): SettleSignal => ({
      key: this.settleKey({ thread: thread.id, id: given.id }), discussion: `${thread.id}/${done.id}`, conversation: thread.id,
      ref, target: { kind: 'project', id: project }, url, said: given.said, open: settlement.open,
    });
    return {
      signals: [
        ...onDone.filter((user) => !recovered?.checks.includes(user)).map((user) => signal({ id: `${done.id}/${user}`, said: '✅ on the Done' })),
        ...onStarter.filter((user) => !checkedBefore.includes(user)).map((user) => signal({ id: `${thread.id}/${user}`, said: '✅ on the first post' })),
        ...commands.map((post) => signal({ id: post.first.id, said: `${this.set.tag} COMPLETE after the Done` })),
      ],
      maybeKept: Option.some({ parent: channel.id, done: done.id, checkedBefore, ...(recovered && { recovered }) }),
    };
  }

  private settleKey(input: { thread: string; id: string }): string {
    return this.keyOf({ channel: input.thread, message: `settle/${input.id}` });
  }

  /** Run the same checks before each write. An archive found without our confirmation never authorizes deletion. */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const ref = yield* this.refOf(signal);
    const thread = ref.thread;
    const outside = new Refused({ service: 'Discord', reason: 'the discussion is in no thread of the bot\'s under a watched channel', status: null, plain: 'the discussion is in no thread of the bot\'s' });
    if (thread === undefined || thread !== ref.channel || !Schema.is(Snowflake)(thread)) return yield* Effect.fail(outside);
    const snapshot = ref.settlement;
    const found = yield* this.api.findChannel(thread);
    const bot = (yield* this.api.me()).id;
    const parent = Option.isSome(found) ? found.value.parent_id : snapshot?.parent;
    const owned = (candidate: Channel) => candidate.id === thread && candidate.type === 11 && candidate.owner_id === bot &&
      candidate.parent_id === parent && candidate.guild_id === snapshot?.cleanup?.guild;
    if (!parent || parent === thread || !this.set.channels.some((c) => c.channel === parent && c.watchId === ref.watchId &&
        signal.target.kind === 'project' && c.project === signal.target.id)) return yield* Effect.fail(outside);
    if (Option.isSome(found)) {
      const channel = found.value;
      if (channel.id !== thread || channel.type !== 11 || channel.owner_id !== bot || !channel.thread_metadata) return yield* Effect.fail(outside);
      if (channel.thread_metadata.archived && !snapshot?.archived) return { settled: 'the thread was closed already' };
    }
    const cleanup = snapshot?.cleanup;
    if (!snapshot || !cleanup || cleanup.bot !== bot || snapshot.parent !== parent ||
        signal.conversation !== thread || signal.discussion !== `${thread}/${ref.message}`) {
      return { open: 'the thread changed or the signal predates archive confirmation' };
    }
    const archiveTime = discordMillis(snapshot.archiveTimestamp);
    if (!Number.isFinite(archiveTime)) return { open: 'the thread archive time could not be confirmed' };
    const checkpoint = (next: NonNullable<typeof cleanup>, archivedAt?: string) => JSON.stringify({ ...ref, settlement: {
      ...snapshot, cleanup: next, ...(archivedAt === undefined ? {} : { archived: true, archiveTimestamp: archivedAt }),
    } } satisfies Ref);
    const watched = yield* this.api.channel(parent);
    if (watched.id !== parent || watched.guild_id !== cleanup.guild || watched.thread_metadata) return yield* Effect.fail(outside);
    const { member, roles } = yield* this.api.rolesInServer({ guild: cleanup.guild, bot });
    const permissions = channelPermissions({ guild: cleanup.guild, member: { id: bot, roles: member }, roles, overwrites: watched.permission_overwrites ?? [] });
    const can = (needed: bigint) => holds({ permissions, needed });
    if (!can(DISCORD_PERMISSION.VIEW_CHANNEL | DISCORD_PERMISSION.READ_MESSAGE_HISTORY)) return yield* Effect.fail(outside);
    const missing = [
      ...(!can(DISCORD_PERMISSION.MANAGE_THREADS) ? ['Manage Threads'] : []),
      ...(!can(DISCORD_PERMISSION.MANAGE_MESSAGES) ? ['Manage Messages'] : []),
    ];
    const starter = yield* this.api.message({ channel: parent, message: thread });
    const removingStarter = snapshot.archived && cleanup.notice !== undefined && (cleanup.stage === 'deleting' || cleanup.stage === 'deleted') && Option.isNone(found);
    if (removingStarter && Option.isNone(starter)) return { settled: REMOVED };
    if (Option.isNone(starter) || starter.value.channel_id !== parent || starter.value.id !== thread || !isPersons(starter.value) ||
        revision(starter.value) !== cleanup.starter) {
      if (removingStarter) return { settled: 'the thread is gone but its original channel message changed and was left in place' };
      return { open: 'the original channel message could not be confirmed' };
    }
    // Discord may still show the deleted thread briefly. Never issue another thread DELETE on this path.
    if ((removingStarter && ((starter.value.flags ?? 0) & HAS_THREAD) !== 0) || (cleanup.stage === 'deleted' && Option.isSome(found))) {
      if (Option.isSome(found) && (!owned(found.value) || found.value.thread_metadata?.archived !== true ||
          found.value.thread_metadata.locked || discordMillis(found.value.thread_metadata.archive_timestamp) !== archiveTime ||
          found.value.last_message_id !== cleanup.notice)) return { open: 'the thread changed after deletion was attempted' };
      const checks = cleanup.checks ?? 0;
      if (checks >= 3) return { settled: 'the thread still appears attached, so the original channel message was left in place' };
      return { settled: 'waiting for Discord to confirm thread removal', resumeAfterSeconds: 5,
        resumeWith: checkpoint({ ...cleanup, stage: 'deleted', checks: checks + 1 }) };
    }
    if (removingStarter) {
      // A lost DELETE can look like lost visibility. A second, independent read must show no thread on this exact starter.
      const flags = starter.value.flags;
      if (flags === undefined || !can(DISCORD_PERMISSION.MANAGE_MESSAGES)) {
        return { settled: 'the thread is no longer visible but removal of the original channel message could not be authorized' };
      }
      const removed = yield* Effect.result(Effect.gen(() => this.api.remove({ channel: parent, message: thread, retry: false })));
      if (Result.isSuccess(removed)) return { settled: REMOVED };
      if (removed.failure._tag === 'Refused') return { settled: `deleted the thread but Discord refused to delete the original channel message: ${removed.failure.reason}` };
      return yield* Effect.fail(removed.failure);
    }
    if (Option.isNone(found)) return { open: 'the thread disappeared before a confirmed deletion attempt' };
    const metadata = found.value.thread_metadata;
    if (!owned(found.value) || metadata === undefined || snapshot.archived !== metadata.archived ||
        discordMillis(metadata.archive_timestamp) !== archiveTime || cleanup.stage === 'deleted') return { open: 'the thread changed while it was checked' };
    if (metadata.locked) return { open: 'the thread is locked, and is left as it is' };
    const messages = yield* this.everyAfter({ channel: thread, after: thread });
    const settlement = readSettlement({ posts: this.said({ messages: [starter.value, ...messages], bot }), tag: this.set.tag });
    if (settlement === null || settlement.done.first.id !== ref.message || settlement.done.first.channel_id !== thread) {
      return { open: 'the latest Done changed' };
    }
    if (settlement.open !== null) return { open: settlement.open };
    const matches = (id: string) => this.settleKey({ thread, id }) === signal.key;
    const present = settlement.commands.some((post) => matches(post.first.id)) ||
      (yield* this.checkedBy({ message: settlement.done.first, bot })).some((user) => matches(`${ref.message}/${user}`)) ||
      (yield* this.checkedBy({ message: starter.value, bot })).some((user) => matches(`${thread}/${user}`));
    if (!present) return { open: 'the human settlement signal is no longer present' };
    // A like doesn't change the thread's last message. One the last listing had not seen is feedback no event holds yet.
    if (Option.isNone(this.maybeSeenLikes)) return yield* Effect.fail(new ServiceUnavailable({ service: 'Discord', reason: 'no listing since the daemon started', plain: 'the watch has not read Discord since it started' }));
    const likes = new DiscordReactions(this.api, bot, this.maybeSeenLikes.value);
    yield* likes.read({ channel: thread, parent, through: '0', newer: messages });
    if ((yield* likes.remaining(new Set())).length > 0) return { open: 'a like after the Done waits for an answer' };
    const latest = yield* this.api.channel(thread);
    const current = latest.thread_metadata;
    const last = messages.at(-1);
    const noticeText = missing.length ? missingPermissionNotice(missing.join(' and ')) : RESOLVING;
    const following = messages.filter((m) => compareSnowflakes(m.id, snapshot.last) > 0);
    const notice = following.length === 1 && last?.author.id === bot && last.channel_id === thread && last.type === 0 &&
      !last.edited_timestamp && isSettlementNotice(last.content) ? last : undefined;
    const discussion = messages.filter((m) => compareSnowflakes(m.id, ref.message) >= 0 && compareSnowflakes(m.id, snapshot.last) <= 0);
    const originalLast = discussion.at(-1);
    if (!owned(latest) || last === undefined || current === undefined || current.locked || current.archived !== snapshot.archived ||
        discordMillis(current.archive_timestamp) !== archiveTime || latest.last_message_id !== last.id ||
        originalLast?.id !== snapshot.last || (!snapshot.archived && (!originalLast.timestamp ||
          !(archiveTime <= discordMillis(originalLast.timestamp)))) ||
        keyOf({ of: thread, id: discussion.map(revision).join('/') }) !== cleanup.discussion ||
        (cleanup.notice === undefined ? last.id !== snapshot.last && !(cleanup.stage === 'notifying' && notice !== undefined)
          : notice?.id !== cleanup.notice || notice?.content !== RESOLVING)) {
      return { open: 'the thread changed while it was checked' };
    }
    if (cleanup.stage === 'new' || cleanup.stage === 'notifying') {
      if (snapshot.archived || !can(DISCORD_PERMISSION.SEND_MESSAGES_IN_THREADS)) return { open: 'the bot cannot post a notice in this thread' };
      if (cleanup.stage === 'new') {
        return { settled: 'reserved the settlement notice', resumeWith: checkpoint({ ...cleanup, stage: 'notifying' }) };
      }
      // Reconcile a lost POST by its position and author, even when Discord's nonce has expired.
      const posted = notice ?? (yield* this.api.post({ channel: thread, content: noticeText, nonce: keyOf({ of: thread, id: signal.key }) }));
      if (posted.author.id !== bot || posted.channel_id !== thread || posted.type !== 0 || !isSettlementNotice(posted.content) ||
          compareSnowflakes(posted.id, snapshot.last) <= 0) return { open: 'the settlement notice could not be confirmed' };
      if (posted.content !== RESOLVING) return { open: posted.content };
      return { settled: 'posted the settlement notice', resumeAfterSeconds: 5, resumeWith: checkpoint({ ...cleanup, stage: 'announced', notice: posted.id }) };
    }
    if (missing.length > 0 || !cleanup.notice) return { open: missing.length ? noticeText : 'the settlement notice could not be confirmed' };
    if (snapshot.archived) {
      if (cleanup.stage === 'archived') return { settled: 'deletion pending', resumeWith: checkpoint({ ...cleanup, stage: 'deleting' }) };
      if (cleanup.stage !== 'deleting') return { open: 'the archive was not confirmed' };
      const deleted = yield* Effect.result(Effect.gen(() => this.api.deleteThread(thread)));
      if (Result.isSuccess(deleted) || (deleted.failure._tag === 'Refused' && deleted.failure.status === 404)) {
        return { settled: 'thread deletion attempted, original channel message pending', resumeWith: checkpoint({ ...cleanup, stage: 'deleted' }) };
      }
      if (deleted.failure._tag === 'Refused') return { settled: `archived the thread but Discord refused deletion: ${deleted.failure.reason}` };
      return yield* Effect.fail(deleted.failure);
    }
    if (cleanup.stage !== 'announced') {
      return { open: 'the thread changed while it was checked' };
    }
    const closed = yield* this.api.archive(thread);
    if (!owned(closed) || closed.thread_metadata?.archived !== true || closed.thread_metadata.locked ||
        closed.last_message_id !== last.id || !Number.isFinite(discordMillis(closed.thread_metadata.archive_timestamp))) return yield* Effect.fail(new Refused({
      service: 'Discord', reason: 'archive was not confirmed', plain: 'the thread may still be open', status: null,
    }));
    return { settled: 'archived the thread, deletion pending', resumeWith: checkpoint({ ...cleanup, stage: 'archived' }, closed.thread_metadata.archive_timestamp) };
  }

  /** A legacy reference can predate a thread the bot started on that message. Never start one for such a reference. */
  private *conversation(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<{ readonly ref: Ref; readonly started: boolean }, SourceFailure> {
    const ref = yield* this.refOf(event);
    if (ref.thread === ref.channel) return { ref, started: true };
    if (ref.thread !== undefined) return { ref, started: Option.isSome(yield* this.api.findChannel(ref.thread)) };
    const found = yield* this.channelOf(ref.message);
    if ('channel' in found && found.channel.parent_id === ref.channel && found.channel.owner_id === (yield* this.bot())) {
      return { ref: { ...ref, thread: ref.message }, started: true };
    }
    return { ref, started: true };
  }

  /** The comment's thread, started on it where there is none yet. */
  private *threadOn(ref: Ref & { readonly thread: string }): Effect.fn.Return<void, SourceFailure> {
    const comment = yield* this.api.message(ref);
    if (Option.isNone(comment)) return yield* Effect.fail(this.gone(ref));
    const bot = yield* this.bot();
    const started = yield* Effect.result(Effect.gen(() => this.api.startThread({ channel: ref.channel, message: ref.message, name: threadNameOf({ text: textOf({ message: comment.value, bot, tag: this.set.tag }), tag: this.set.tag }) })));
    // Started by an earlier try whose answer was lost, it is there.
    if (Result.isFailure(started) && Option.isNone(yield* this.api.findChannel(ref.thread))) return yield* Effect.fail(started.failure);
  }

  /** What the bot may do in a channel: start threads and answer in them, read every message there. */
  private abilities(input: { readonly channel: Channel; readonly server: Server | null; readonly bot: string; readonly application: { readonly id: string; readonly flags?: number } }): Abilities {
    const { channel, server, bot, application } = input;
    const permissions = server === null || channel.guild_id === undefined ? 0n
      : channelPermissions({ guild: channel.guild_id, member: { id: bot, roles: server.member }, roles: server.roles, overwrites: channel.permission_overwrites ?? [] });
    const startsThreads = holds({ permissions, needed: DISCORD_PERMISSION.CREATE_PUBLIC_THREADS | DISCORD_PERMISSION.SEND_MESSAGES_IN_THREADS });
    const readsAll = ((application.flags ?? 0) & (MESSAGE_CONTENT.everywhere | MESSAGE_CONTENT.limited)) !== 0;
    const missing = !startsThreads ? "the bot can't start threads here: it needs Create Public Threads and Send Messages in Threads, so it answers each message with a Discord reply to it"
      : readsAll ? null : `a message in the bot's threads is read only where it mentions the bot: turn on Message Content Intent at https://discord.com/developers/applications/${application.id}/bot`;
    return { startsThreads, missing };
  }

  /** A channel answer can be a standalone post in the thread on the question. Never reopen an archive. */
  private *missed({ place, message, bot }: { place: HistoryPlace; message: Message; bot: string }): Effect.fn.Return<Option.Option<Taken>, SourceFailure> {
    const { channel, project } = place;
    if (place.thread !== undefined) {
      return Option.some(yield* this.threadComment({ message, thread: place.thread, channel, project, bot }));
    }
    const existing = yield* this.api.findChannel(message.id);
    if (Option.isSome(existing)) {
      const thread = existing.value;
      if (thread.owner_id !== bot || thread.parent_id !== channel.id || thread.thread_metadata?.archived ||
          !place.own.some((t) => t.id === thread.id)) return Option.none();
      const replies = yield* this.everyAfter({ channel: thread.id, after: message.id });
      if (replies.some((m) => m.author.id === bot && isWritten(m) && !m.message_reference?.message_id && !isReceipt(m.content) && !isSettlementNotice(m.content))) return Option.none();
    }
    return Option.some(yield* this.channelComment({ message, channel, project, bot, startsThreads: place.startsThreads }));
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

  private gone(ref: Ref): Refused {
    return new Refused({ service: 'Discord', reason: `message ${ref.message} is no longer in channel ${ref.channel}`, status: 404, plain: 'the message is no longer in the channel' });
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<Ref> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  private keyOf(input: { readonly channel: string; readonly message: string }): string {
    return keyOf({ of: this.id, id: `${input.channel}/${input.message}` });
  }

  private titleOf(channel: Channel): string {
    return channel.name === undefined || channel.name === null ? 'a Discord channel' : `#${channel.name}`;
  }

  /** The link to a channel, or a message in it or in one of its threads (`at`); a thread is in its channel's server. */
  private link(input: { readonly channel: Channel; readonly at?: string; readonly message?: string }): string {
    return discordLink({ guild: Option.fromNullishOr(input.channel.guild_id), channel: input.at ?? input.channel.id, ...(input.message === undefined ? {} : { message: input.message }) });
  }

  private place(input: { readonly channel: string; readonly found: Channel | null; readonly missing: string | null; readonly threads: string | null }): NamedPlace {
    const { channel, found, missing } = input;
    const link = found === null ? discordLink({ guild: Option.none(), channel }) : this.link({ channel: found });
    return {
      id: channel, kind: 'discord-channel', name: found === null ? null : this.titleOf(found), missing, link,
      // How the bot answers there: in threads, unless something it needs is missing, which this says.
      entries: [{ id: THREADS_ENTRY, name: 'replies in threads', link, missing: input.threads, pulls: null, coveredBy: null }],
    };
  }
}

/** ✅, which settles a discussion. */
const CHECK = '✅';

/** The conversation an event is in: its thread, or where it has none, the reply chain it ends or the message itself. */
const conversationOf = (ref: Ref): string => ref.thread ?? ref.root ?? ref.message;

/** A conversation in a thread has the thread's name as its title, under the thread's id. */
const conversationTitleOf = ({ ref, name, givenByWatch }: { ref: Ref; name: Channel['name']; givenByWatch: boolean }) =>
  ref.thread && name ? { conversationTitle: { conversation: ref.thread, title: name, givenByWatch } } : {};

/** A readable channel or one of its active bot-owned threads, through its previous listing. */
type HistoryPlace = { readonly channel: Channel; readonly project: string; readonly through: string } & (
  | { readonly thread: Channel }
  | { readonly thread?: never; readonly startsThreads: boolean; readonly own: ReadonlyArray<Channel> }
);

/** What one message asks, and what it settles. */
interface Taken {
  readonly ancestors: ReadonlyArray<string>;
  readonly author: string;
  /** The words of each post of the bot's in the conversation read with the message, by its first message's id. */
  readonly botWords: ReadonlyMap<string, string>;
  readonly event: SourceEvent;
  readonly looked: Looked;
  readonly to: string;
  readonly verdict: Verdict | null;
}
