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
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import { unavailableImages, type ImageProvider, type UploadedImage } from '../../images';
import { keyOf } from '../../key';
import { ACKNOWLEDGEMENT, afterOpening, AGENT_PREFIX, commandOf, DONE, EYES, isAcknowledgement, isPlan, isReceipt, isSettlementNotice } from '../../protocol';
import { latestDone, settleSignals, type SettleFacts } from '../../settlement';
import type { WatchStoreError } from '../../store/interface';
import { created } from '../../notice';
import type { HistoryWindow } from '../interface';
import { VERDICT_KIND, verdictOfEmoji, verdictOfText, type Said, type Verdict } from '../../verdicts';
import type { NamedPlace } from '../../watching';
import { feedbackFields, NO_NEW_SINCE_OPTIONS, Refused, ServiceUnavailable, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listed, type Listing, type NewSinceOptions, type NoticePlace, type PreparedReply, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type SuggestedTitle, type ThreadPost, type ThreadSnapshot, type TitleApplied, type TitleContext } from '../interface';
import { titleKey, titleSuggestion, titleWords } from '../../title';
import { compareSnowflakes, MESSAGE_CONTENT, PAGE, snowflakeBefore, type BaseMessage, type Channel, type DiscordApi, type Message } from '../../../discord/api';
import { splitForDiscord, threadNameOf } from '../../../discord/text';
import { botPosts, botReplies, isComment, isPersons, isEarlierNotice, isReadable, isWritten, nameOf, postsOf, saysResolving, textOf, THREAD_CREATED, wordsOf, type BotPost, type ConversationPost } from './messages';
import { DiscordReactions, ReactionCursor, type HumanReaction } from './reactions';
import { proposalBody, updatesPlan } from './approval';
import { replyParts } from './reply-parts';
import { channelPermissions, DISCORD_PERMISSION, holds } from '../../../discord/permissions';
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

const noneString = Option.getOrNull(Option.none<string>());
const nonePulls: NamedPlace['entries'][number]['pulls'] = Option.getOrNull(Option.none<never>());
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const recordGet = <V>(record: Readonly<Record<string, V>>, key: string): Option.Option<V> => Option.fromUndefinedOr(record[key]);
const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr);
const sameOptional = (a: Option.Option<string>, b: Option.Option<string>): boolean =>
  Option.match(a, { onNone: () => Option.isNone(b), onSome: (value) => Option.contains(b, value) });
const messageRefId = (message: BaseMessage): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(message.message_reference), (ref) => Option.fromUndefinedOr(ref.message_id));
const messageRefChannelId = (message: BaseMessage): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(message.message_reference), (ref) => Option.fromUndefinedOr(ref.channel_id));
const hasBotEyes = (message: BaseMessage): boolean =>
  Option.exists(Option.fromUndefinedOr(message.reactions), (reactions) =>
    reactions.some((r) => r.me && r.emoji.name === EYES),
  );

/** Discord returns microseconds on archive but persists milliseconds. Never round into the next millisecond. */
const discordMillis = (timestamp: string): number => {
  const maybeMatch = Option.fromNullOr(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(timestamp));
  if (Option.isNone(maybeMatch)) return Number.NaN;
  const match = maybeMatch.value;
  const maybeClock = captureAt(match, 1);
  const maybeZone = captureAt(match, 3);
  if (Option.isNone(maybeClock) || Option.isNone(maybeZone)) return Number.NaN;
  const clock = maybeClock.value;
  const fraction = Option.getOrElse(captureAt(match, 2), () => '');
  const zone = maybeZone.value;
  // Date.parse normalizes some impossible dates. Verify the calendar and time before applying the offset.
  const local = new Date(`${clock}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== clock) return Number.NaN;
  return Date.parse(`${clock}.${fraction.padEnd(3, '0').slice(0, 3)}${zone}`);
};

/** Keep the author's identity and edits, never the message text or a temporary attachment URL. */
const revision = (message: BaseMessage) => keyOf({ of: message.channel_id, id: JSON.stringify({
  id: message.id, author: message.author.id, type: message.type, content: message.content,
  edited: Option.getOrNull(Option.fromNullishOr(message.edited_timestamp)),
  attachments: Option.getOrElse(Option.fromUndefinedOr(message.attachments), (): ReadonlyArray<unknown> => []),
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
const ThreadState = Schema.Struct({ parent: Schema.String, after: Schema.String });
type ThreadState = typeof ThreadState.Type;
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
  threads: Schema.optionalKey(Schema.Record(Schema.String, ThreadState)),
  /** Comments found earlier whose 👀 may still have to change, until a read sees it right. */
  looking: Schema.Array(Waiting),
  plans: Schema.optionalKey(Schema.Array(OpenPlan)),
  reactions: Schema.optionalKey(ReactionCursor),
}));
type Cursor = (typeof Cursor)['Type'];
const Cleanup = Schema.Struct({
  bot: Snowflake, guild: Snowflake, starter: Schema.String, discussion: Schema.String,
  stage: Schema.Literals(['new', 'notifying', 'announced', 'archived', 'deleting', 'deleted']),
  notice: Schema.optionalKey(Snowflake),
  checks: Schema.optionalKey(Schema.Number),
});
type Cleanup = typeof Cleanup.Type;
const Ref = Schema.fromJsonString(Schema.Struct({
  /** Where the comment, or the plan, is. */
  channel: Schema.String,
  message: Schema.String,
  watchId: Schema.optionalKey(Schema.String),
  /** Absent on older comments and where the bot could not start threads. */
  thread: Schema.optionalKey(Schema.String),
  reactor: Schema.optionalKey(Schema.String),
  root: Schema.optionalKey(Schema.String),
  /** Only new settlement signals carry this snapshot. Only a confirmed archive advances it to archived. */
  settlement: Schema.optionalKey(Schema.Struct({
    parent: Snowflake, last: Snowflake, archiveTimestamp: Schema.String, archived: Schema.Boolean,
    /** Only a new human signal can bind the starter to the bot and server that read it. */
    cleanup: Schema.optionalKey(Cleanup),
  })),
}));
type Ref = (typeof Ref)['Type'];

/** A comment the listing looked at, for its 👀. */
interface Looked { readonly key: string; readonly message: BaseMessage; readonly parent: string }
/** What a server tells of the bot: its roles, every role's permissions, and the threads not archived. */
interface Server { readonly member: ReadonlyArray<string>; readonly roles: ReadonlyArray<{ readonly id: string; readonly permissions: string }>; readonly threads: ReadonlyArray<Channel> }
/** What the bot may do in a channel, and what `skill-sync watching` says of what it may not. */
interface Abilities { readonly startsThreads: boolean; readonly maybeMissing: Option.Option<string> }

export class DiscordChannelSource implements ICommentSource {
  readonly id = 'discord';
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly replyFormat = 'markdown' as const;
  /** Replies longer than one message are split (`splitForDiscord`). */
  readonly maxPostBytes = Option.none<number>();
  readonly authorize = SOURCE_DEFAULTS.authorize;
  readonly removeDeletedImage = SOURCE_DEFAULTS.removeDeletedImage;
  readonly images = Option.some((event: Pick<SourceEvent, 'ref'>) => this.resolveImages(event));
  readonly prepareReply = Option.some((event: Pick<SourceEvent, 'key' | 'ref'>) => this.resolvePrepareReply(event));
  /** The bot's account id: who the comments mention, and whose posts are mine. */
  private maybeBot = Option.none<string>();
  /** The channels and threads as the last read found them. */
  private readonly channels = new Map<string, Channel>();
  /** The settings of each readable channel and active bot-owned thread in the last successful listing. */
  private reminderChannels: ReadonlyMap<string, DiscordChannelSettings> = new Map();
  /** The comments the last listing looked at, with their reactions as it read them. */
  private last: ReadonlyArray<Looked> = [];
  /** Comments whose 👀 was right when last shown, so the next listing looks at them no more. */
  private readonly settled = new Set<string>();
  private restored = false;
  private fullListing = false;

  constructor(private readonly set: { readonly channels: ReadonlyArray<DiscordChannelSettings>; readonly tag: string }, private readonly api: DiscordApi) {
    this.settings = set.channels.map((c) => this.place({ channel: c.channel, maybeFound: Option.none(), maybeMissing: Option.none(), maybeThreads: Option.none() }));
  }

  /** The original delivery already established that the message was for this bot. Do not reinterpret older tags. */
  acceptsReminder(event: Pick<SourceEvent, 'ref' | 'target' | 'key' | 'post' | 'kind'>): boolean {
    const ref = Schema.decodeUnknownOption(Ref)(event.ref);
    if (Option.isNone(ref) || event.target.kind !== 'project') return false;
    const { channel, message, thread } = ref.value;
    const maybeSettings = mapGet(this.reminderChannels, channel);
    if (Option.isNone(maybeSettings) || maybeSettings.value.watchId !== ref.value.watchId) return false;
    // A channel comment may name the thread it will start. A reply in a thread names that thread as its channel.
    return Option.match(Option.fromUndefinedOr(thread), {
      onNone: () => true,
      onSome: (t) => t === channel || t === message,
    });
  }

  /** A listing is what names the channel each thread is in. */
  awaitsListing(event: Pick<SourceEvent, 'ref' | 'target' | 'key' | 'post' | 'kind'>): boolean {
    return !this.acceptsReminder(event);
  }

  *newSince(cursor: Option.Option<string>, options: NewSinceOptions = NO_NEW_SINCE_OPTIONS): Effect.fn.Return<Listing, SourceFailure | WatchStoreError> {
    const was: Cursor = Option.isNone(cursor) ? { after: {}, looking: [] } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const bot = yield* this.bot();
    const maybePickup = options.pickup;
    const maybeFocus = Option.map(maybePickup, (p) => p.notice);
    const maybeHistory = options.history;
    const maybeUnanswered = options.unanswered;
    const wasFirst: Readonly<Record<string, string>> = Option.getOrElse(Option.fromUndefinedOr(was.first), () => ({}));
    const wasStarted: Readonly<Record<string, string>> = Option.getOrElse(Option.fromUndefinedOr(was.started), () => ({}));
    const wasWatchIds: Readonly<Record<string, string>> = Option.getOrElse(Option.fromUndefinedOr(was.watchIds), () => ({}));
    const wasThreads: Readonly<Record<string, ThreadState>> = Option.getOrElse(Option.fromUndefinedOr(was.threads), () => ({}));
    const continuing = new Set(this.set.channels.filter((c) =>
      sameOptional(Option.fromUndefinedOr(c.watchId), recordGet(wasWatchIds, c.channel)) && Option.isSome(recordGet(was.after, c.channel)),
    ).map((c) => c.channel));
    // Both paths must use the same first-read boundary, even for a newly discovered thread that
    // is older than the parent channel's current cursor.
    const threadWindow = (channel: string, thread: string, previous: string) => {
      const baseline = compareSnowflakes(thread, previous) < 0 ? previous : thread;
      const maybeKept = Option.filter(recordGet(wasThreads, thread), (kept) => kept.parent === channel);
      const firstBoundary = Option.getOrElse(recordGet(wasFirst, channel), () => previous);
      const boundary = Option.match(maybeKept, {
        onSome: (kept) => Option.getOrElse(recordGet(wasFirst, thread), () => kept.after),
        onNone: () => (compareSnowflakes(thread, firstBoundary) > 0
          ? thread
          : Option.getOrElse(recordGet(wasStarted, channel), () => baseline)),
      });
      const from = Option.match(maybeKept, {
        onSome: (kept) => kept.after,
        onNone: () => (compareSnowflakes(boundary, baseline) > 0 ? boundary : baseline),
      });
      return { boundary, from };
    };
    this.fullListing = Option.isNone(maybeFocus);
    let maybeDirect = Option.none<Message>();
    let maybeLate = Option.none<Message>();
    let maybeMarked = Option.none<string>();
    const unavailable = () => new ServiceUnavailable({
      service: 'Discord', reason: 'the notified message or its active thread is not visible yet', plain: 'waiting for Discord to show the notified message',
    });
    if (Option.isSome(maybePickup)) {
      const currentPickup = maybePickup.value;
      const focus = currentPickup.notice;
      this.last = [];
      const skip = { threads: [], events: [], settles: [], notes: [], watched: [], cursor: Option.getOrThrow(cursor) };
      const maybePrevious = recordGet(was.after, focus.resource);
      if (focus.bot !== bot || !Schema.is(Snowflake)(focus.conversation) || !Schema.is(Snowflake)(focus.post) ||
          !this.set.channels.some((c) => c.channel === focus.resource)) return skip;
      if (Option.isNone(maybePrevious) || !continuing.has(focus.resource)) return yield* Effect.fail(unavailable());
      const previous = maybePrevious.value;
      const location = yield* this.channelOf(focus.conversation);
      if ('missing' in location) return yield* Effect.fail(unavailable());
      if (location.channel.guild_id !== focus.tenant || location.channel.id !== focus.conversation) return skip;
      const thread = focus.resource !== focus.conversation;
      const threadActive = Option.exists(Option.fromUndefinedOr(location.channel.thread_metadata), (meta) => !meta.archived);
      if (thread && (location.channel.owner_id !== bot || location.channel.parent_id !== focus.resource || !threadActive)) return skip;
      const { from, boundary } = thread
        ? threadWindow(focus.resource, focus.conversation, previous)
        : { from: previous, boundary: Option.getOrElse(recordGet(wasFirst, focus.resource), () => previous) };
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
          if (Option.isNone(maybeHistory)) return yield* Effect.fail(unavailable());
          maybeLate = Option.some(message);
        } else {
          maybeDirect = Option.some(message);
          if (isReadable(input) && isComment(input) && !this.completes(input) &&
              Option.isNone(Option.fromNullOr(verdictOfText({ text: textOf(input), tag: this.set.tag }))) &&
              (yield* currentPickup.eligible(key, message.id)) && !hasBotEyes(message)) {
            const confirmed = currentPickup.requested(key, created(message.timestamp));
            const done = yield* Effect.result(Effect.gen(() => this.api.react({ ...at, emoji: EYES, reacted: true })));
            if (Result.isSuccess(done)) { yield* confirmed(); maybeMarked = Option.some(key); }
          }
        }
      }
    }
    // Discord's single-message endpoint can see a post before the channel page includes it. Supply
    // that same verified message to the ordinary plan, verdict and settlement logic exactly once.
    const includeDirect = (messages: ReadonlyArray<Message>, channel: string) =>
      Option.match(maybeDirect, {
        onNone: () => messages,
        onSome: (direct) => (direct.channel_id !== channel || messages.some((m) => m.id === direct.id)
          ? messages
          : [...messages, direct].sort((a, b) => compareSnowflakes(a.id, b.id))),
      });
    const application = yield* this.api.application();
    const after: Record<string, string> = {};
    const first: Record<string, string> = {};
    const started: Record<string, string> = {};
    const watchIds: Record<string, string> = {};
    const maybeWasSweptAt = Option.fromUndefinedOr(was.sweptAt);
    const maybeSweep = Option.isNone(maybeFocus)
      ? Option.filter(maybeHistory, (h) => !Option.exists(maybeWasSweptAt, (swept) => swept > h.dueBefore))
      : Option.none<HistoryWindow>();
    const maybeSweptAt = Option.orElse(Option.map(maybeSweep, (s) => s.now), () => maybeWasSweptAt);
    const historyNotes: string[] = [];
    const unreadThreads = new Set<string>();
    const retryHistory = new Set(
      Option.getOrElse(Option.fromUndefinedOr(was.retryHistory), (): ReadonlyArray<string> => []).filter((id) =>
        continuing.has(Option.getOrElse(Option.map(recordGet(wasThreads, id), (t) => t.parent), () => id)),
      ),
    );
    let revisited = 0;
    const threads: Record<string, ThreadState> = {};
    const plans = new Map(
      Option.getOrElse(Option.fromUndefinedOr(was.plans), (): ReadonlyArray<OpenPlan> => [])
        .filter((p) => continuing.has(p.parent))
        .map((p) => [p.conversation, p] as const),
    );
    const reactions = new DiscordReactions(
      this.api,
      bot,
      Option.map(Option.fromUndefinedOr(was.reactions), (saved) => ({
        ...saved,
        history: Object.fromEntries(Object.entries(saved.history).filter(([, page]) => continuing.has(page.parent))),
      })),
    );
    const replies = new Map<string, Taken[]>();
    const decided = new Map<string, Option.Option<SourceEvent>>();
    const servers = new Map<string, Server>();
    const reminderChannels = new Map<string, DiscordChannelSettings>();
    const watched: NamedPlace[] = [];
    const events: Array<Omit<Listed, 'conversation'>> = [];
    const settles: SettleSignal[] = [];
    const snapshots: ThreadSnapshot[] = [];
    const comments: Looked[] = [];
    let read = 0;
    let unreadable = 0;
    const take = (reading: Taken, channel: Channel, recovered = false) => Effect.gen({ self: this }, function* () {
      const maybePlan = EffectArray.findFirst([...plans.values()], (p) =>
        p.channel === reading.looked.message.channel_id &&
        (p.channel === p.parent ? reading.ancestors.includes(p.message) : p.conversation === p.channel) &&
        compareSnowflakes(p.message, reading.event.post) < 0,
      );
      // A historical verdict is never an ordinary order. Only the existing decision path can emit it.
      if (recovered && Option.isSome(reading.maybeVerdict)) {
        if (Option.isNone(maybePlan)) return;
        const plan = maybePlan.value;
        const updates = Option.getOrElse(Option.fromUndefinedOr(plan.updates), (): ReadonlyArray<string> => []);
        if (Option.isNone(Option.fromUndefinedOr(plan.digest)) || updates.some((id) => compareSnowflakes(id, reading.event.post) >= 0)) return;
        if (reading.to !== plan.message && !updates.includes(reading.to)) return;
        for (const verdict of ['approved', 'rejected']) {
          if (Option.isSome(maybeHistory) && (yield* maybeHistory.value.known(this.keyOf({ channel: plan.channel, message: `${plan.message}/${verdict}` })))) return;
        }
        // Suppress an invalid or losing signal. A verified decision replaces this entry below.
        decided.set(reading.event.key, Option.none());
      }
      const maybePlanWords = Option.flatMap(maybePlan, (plan) => mapGet(reading.botWords, plan.message));
      const event = Option.match(maybePlan, {
        onNone: () => reading.event,
        onSome: (plan) => ({
          ...reading.event,
          discordPlan: this.link({ channel, at: plan.channel, message: plan.message }),
          ...(Option.isSome(maybePlanWords) ? { pendingPlan: maybePlanWords.value } : {}),
        }),
      });
      events.push({ before: false, reopens: false, event });
      if (Option.isSome(maybePlan) && Option.isSome(reading.maybeVerdict)) {
        const plan = maybePlan.value;
        const updates = Option.getOrElse(Option.fromUndefinedOr(plan.updates), (): ReadonlyArray<string> => []);
        if (reading.to === plan.message || updates.includes(reading.to)) {
          replies.set(plan.message, [...Option.getOrElse(mapGet(replies, plan.message), (): ReadonlyArray<Taken> => []), reading]);
        }
      }
      comments.push(reading.looked);
    });

    // Keep successes even if Discord won't return context for another message in this window.
    const revisit = (place: HistoryPlace) => Effect.gen({ self: this }, function* () {
      const id = place.kind === 'thread' ? place.thread.id : place.channel.id;
      const discovered = place.kind === 'thread' && Option.isNone(recordGet(wasThreads, id));
      if (Option.isNone(maybeHistory)) return;
      if (Option.isSome(maybeFocus)
        ? !Option.exists(maybeLate, (m) => m.channel_id === id)
        : Option.isNone(maybeSweep) && !retryHistory.has(id) && !discovered) return;
      const currentHistory = maybeHistory.value;
      retryHistory.delete(id);
      const cutoff = snowflakeBefore(currentHistory.since);
      const maybeFirstId = recordGet(first, id);
      if (Option.isNone(maybeFirstId)) return;
      const afterBoundary = compareSnowflakes(maybeFirstId.value, cutoff) > 0 ? maybeFirstId.value : cutoff;
      if (compareSnowflakes(afterBoundary, place.through) >= 0 || Option.exists(maybeLate, (m) => compareSnowflakes(m.id, afterBoundary) <= 0)) return;
      const result = yield* Effect.result(Effect.gen(() =>
        this.everyAfter({ channel: id, after: Option.getOrElse(Option.map(maybeLate, (m) => m.id), () => afterBoundary) }),
      ));
      if (Result.isFailure(result)) {
        if (Option.isSome(maybeFocus)) return yield* Effect.fail(result.failure);
        retryHistory.add(id);
        historyNotes.push(`history for ${id} could not be read: ${result.failure.reason}`);
        return;
      }
      const answered = new Set(
        result.success
          .filter((m) => m.author.id === bot && isWritten(m) && !isReceipt(m.content) && !isEarlierNotice(m.content))
          .flatMap((m) => Option.toArray(messageRefId(m))),
      );
      for (const message of Option.match(maybeLate, { onNone: () => result.success, onSome: (m) => [m] })) {
        if (compareSnowflakes(message.id, place.through) > 0 || answered.has(message.id) ||
            !isComment({ message, bot, tag: this.set.tag }) || this.completes({ message, bot }) ||
            (yield* currentHistory.known(this.keyOf({ channel: id, message: message.id })))) continue;
        const checked = yield* Effect.result(Effect.gen(() => this.missed({ place, message, bot })));
        if (Result.isFailure(checked)) {
          if (Option.isSome(maybeFocus)) return yield* Effect.fail(checked.failure);
          retryHistory.add(id);
          historyNotes.push(`history for ${id}/${message.id} could not be read: ${checked.failure.reason}`);
        } else if (Option.isSome(checked.success)) {
          if (Option.isSome(maybeLate) && Option.isSome(maybePickup) && Option.isNone(checked.success.value.maybeVerdict)) {
            yield* maybePickup.value.eligible(checked.success.value.event.key, message.id);
          }
          yield* take(checked.success.value, place.channel, true);
          revisited++;
        }
      }
    });

    for (const settings of this.set.channels) {
      const { channel } = settings;
      if (Option.exists(maybeFocus, (focus) => channel !== focus.resource)) continue;
      const maybeWatchId = Option.fromUndefinedOr(settings.watchId);
      if (Option.isSome(maybeWatchId)) watchIds[channel] = maybeWatchId.value;
      const maybePrevious = continuing.has(channel) ? recordGet(was.after, channel) : Option.none<string>();
      if (Option.isSome(maybePrevious)) {
        first[channel] = Option.getOrElse(recordGet(wasFirst, channel), () => maybePrevious.value);
        const maybeStarted = recordGet(wasStarted, channel);
        if (Option.isSome(maybeStarted)) started[channel] = maybeStarted.value;
        for (const [id, kept] of Object.entries(wasThreads)) {
          if (kept.parent !== channel) continue;
          first[id] = Option.getOrElse(recordGet(wasFirst, id), () => kept.after);
          threads[id] = kept;
        }
      }
      const found = yield* this.channelOf(channel);
      if ('missing' in found) {
        if (Option.isSome(maybeFocus)) return yield* Effect.fail(unavailable());
        if (Option.isSome(maybePrevious)) after[channel] = maybePrevious.value;
        watched.push(this.place({ channel, maybeFound: Option.none(), maybeMissing: Option.some(found.missing), maybeThreads: Option.none() }));
        continue;
      }
      const maybeGuild = Option.fromUndefinedOr(found.channel.guild_id);
      let maybeServer = Option.flatMap(maybeGuild, (guild) => mapGet(servers, guild));
      if (Option.isSome(maybeGuild) && Option.isNone(maybeServer)) {
        const loaded: Server = {
          ...(yield* this.api.rolesInServer({ guild: maybeGuild.value, bot })),
          threads: yield* this.api.activeThreads(maybeGuild.value),
        };
        servers.set(maybeGuild.value, loaded);
        maybeServer = Option.some(loaded);
      }
      const can = this.abilities({ channel: found.channel, maybeServer, bot, application });
      watched.push(this.place({ channel, maybeFound: Option.some(found.channel), maybeMissing: Option.none(), maybeThreads: can.maybeMissing }));
      // Threads the bot started on messages in this channel: the conversations it answers there.
      const own = Option.getOrElse(Option.map(maybeServer, (s) => s.threads), (): ReadonlyArray<Channel> => [])
        .filter((t) => t.parent_id === channel && t.owner_id === bot);
      if (Option.exists(maybeFocus, (focus) => focus.conversation !== channel && !own.some((t) => t.id === focus.conversation))) {
        return yield* Effect.fail(unavailable());
      }
      reminderChannels.set(channel, settings);
      for (const thread of own) reminderChannels.set(thread.id, settings);
      if (Option.isNone(maybePrevious)) {
        // Everything there now was there before the channel was first watched.
        const latestMessages = yield* this.api.messages({ channel, after: Option.none() });
        after[channel] = Option.getOrElse(Option.map(EffectArray.head(latestMessages), (m) => m.id), () => '0');
        first[channel] = after[channel];
        if (Option.isSome(maybeHistory)) started[channel] = snowflakeBefore(maybeHistory.value.now);
        yield* reactions.read({ channel, parent: channel, through: after[channel], newer: [] });
        for (const t of own) {
          const maybeLastId = Option.fromNullishOr(t.last_message_id);
          const through = Option.isSome(maybeLastId)
            ? maybeLastId.value
            : Option.getOrElse(
                Option.map(EffectArray.head(yield* this.api.messages({ channel: t.id, after: Option.none() })), (m) => m.id),
                () => t.id,
              );
          threads[t.id] = { parent: channel, after: through };
          first[t.id] = through;
          yield* reactions.read({ channel: t.id, parent: channel, through, newer: [] });
        }
        continue;
      }
      const previous = maybePrevious.value;
      const readParent = Option.match(maybeFocus, { onNone: () => true, onSome: (focus) => focus.conversation === channel });
      const messages = readParent ? includeDirect(yield* this.everyAfter({ channel, after: previous }), channel) : [];
      if (readParent) yield* reactions.read({ channel, parent: channel, through: previous, newer: messages });
      read += messages.length;
      after[channel] = Option.getOrElse(Option.map(EffectArray.last(messages), (m) => m.id), () => previous);
      // A reply among the same messages can decide a plan before reactions are considered.
      this.notePlans({ channel: found.channel, plans, messages, bot, parent: channel, conversationOf: messageRefId });
      for (const message of messages.filter((m) => isComment({ message: m, bot, tag: this.set.tag }) && !this.completes({ message: m, bot }))) {
        const taken = yield* this.channelComment({ message, channel: found.channel, bot, startsThreads: can.startsThreads });
        yield* take(taken, found.channel);
      }

      yield* revisit({ kind: 'channel', channel: found.channel, through: previous, startsThreads: can.startsThreads, own });

      for (const thread of own) {
        if (Option.exists(maybeFocus, (focus) => thread.id !== focus.conversation)) continue;
        this.channels.set(thread.id, thread);
        // The old cursor omitted archived threads. On rediscovery, don't turn historical likes into new approvals.
        const { boundary, from } = threadWindow(channel, thread.id, previous);
        first[thread.id] = boundary;
        // A thread can disappear after Discord lists it. Finish its reads before changing its cursor or deciding a plan.
        const batch = yield* Effect.result(Effect.gen({ self: this }, function* () {
          const inThread = includeDirect(yield* this.everyAfter({ channel: thread.id, after: from }), thread.id);
          const readings: Taken[] = [];
          for (const message of inThread.filter(isPersons)) {
            if (!isReadable({ message, bot })) {
              unreadable += 1;
              continue;
            }
            if (this.completes({ message, bot }) || !isComment({ message, bot, tag: this.set.tag })) continue;
            readings.push(yield* this.threadComment({ message, thread, channel: found.channel, bot }));
          }
          const readResult = yield* this.readThread({ thread, channel: found.channel, bot });
          yield* reactions.read({ channel: thread.id, parent: channel, through: from, newer: inThread });
          return { inThread, readings, ...readResult };
        }));
        if (Result.isFailure(batch)) {
          if (Option.isSome(maybeFocus)) return yield* Effect.fail(batch.failure);
          unreadThreads.add(thread.id);
          if (Option.isSome(maybeSweep)) retryHistory.add(thread.id);
          historyNotes.push(`thread ${thread.id} could not be read: ${batch.failure.reason}`);
          continue;
        }
        const { inThread, readings, signals, snapshot } = batch.success;
        read += inThread.length;
        threads[thread.id] = { parent: channel, after: Option.getOrElse(Option.map(EffectArray.last(inThread), (m) => m.id), () => from) };
        this.notePlans({ channel: found.channel, plans, messages: inThread, bot, parent: channel, conversationOf: () => Option.some(thread.id) });
        yield* revisit({ kind: 'thread', channel: found.channel, through: from, thread });
        for (const reading of readings) yield* take(reading, found.channel);
        settles.push(...signals);
        snapshots.push(snapshot);
      }
    }

    const missing = watched.filter((p) => Option.isSome(Option.fromNullOr(p.missing))).map((p) => p.id);
    const stillWatched = new Set(this.set.channels.map((c) => c.channel));
    if (Option.isSome(maybeFocus) && maybeFocus.value.kind === 'reaction' && !missing.includes(maybeFocus.value.resource) && reminderChannels.has(maybeFocus.value.conversation)) {
      yield* reactions.changed({ channel: maybeFocus.value.conversation, parent: maybeFocus.value.resource, message: maybeFocus.value.post });
    }
    const likes: HumanReaction[] = [];
    // Read the explicit plan even when it is off the rotating history page. Resolve all its signals together.
    const open = new Map<OpenPlan, Message>();
    for (const [conversation, plan] of plans) {
      if (!stillWatched.has(plan.parent)) { plans.delete(conversation); continue; }
      if (missing.includes(plan.parent) || unreadThreads.has(plan.channel) || Option.exists(maybeFocus, (focus) => plan.channel !== focus.conversation)) continue;
      const message = yield* this.api.message(plan);
      if (Option.isNone(message) || message.value.author.id !== bot || !isWritten(message.value) || !isPlan(message.value.content)) {
        plans.delete(conversation);
        continue;
      }
      open.set(plan, message.value);
      likes.push(...(yield* reactions.onPlan({ message: message.value, parent: plan.parent })));
    }
    const linked = new Set([...open.keys()].flatMap((plan) => Option.getOrElse(Option.fromUndefinedOr(plan.updates), (): ReadonlyArray<string> => [])));
    likes.push(...(yield* reactions.remaining(linked)));
    const consumed = new Set<HumanReaction>();
    for (const [plan, message] of open) {
      const ids = [plan.message, ...Option.getOrElse(Option.fromUndefinedOr(plan.updates), (): ReadonlyArray<string> => [])];
      const signals = likes.filter((like) => like.message.channel_id === plan.channel && ids.includes(like.message.id));
      const answers = Option.getOrElse(mapGet(replies, plan.message), (): ReadonlyArray<Taken> => []);
      if (signals.length === 0 && answers.length === 0) continue;
      const maybeRejection: Option.Option<Taken | HumanReaction> = Option.orElse(
        EffectArray.findFirst(answers, (r) => Option.contains(r.maybeVerdict, 'rejected')),
        () => EffectArray.findFirst(signals, (r) => Option.contains(Option.fromNullOr(verdictOfEmoji(r.emoji)), 'rejected')),
      );
      const maybeSignal: Option.Option<Taken | HumanReaction> = Option.orElse(
        maybeRejection,
        () => Option.orElse(EffectArray.head(answers), () => EffectArray.head(signals)),
      );
      if (Option.isNone(maybeSignal)) continue;
      const signal = maybeSignal.value;
      const channel = yield* this.channelOrFail(plan.parent);
      const maybeThread = Option.flatMap(
        Option.flatMap(Option.fromUndefinedOr(channel.guild_id), (guild) => mapGet(servers, guild)),
        (server) => EffectArray.findFirst(server.threads, (t) => t.id === plan.channel && t.owner_id === bot && t.parent_id === plan.parent),
      );
      if (plan.channel !== plan.parent && Option.isNone(maybeThread)) continue;
      const event = yield* this.decision({ plan, message, bot, channel, rejected: Option.isSome(maybeRejection), signal, maybeThread });
      plans.delete(plan.conversation);
      if (Option.isNone(event)) continue;
      // Keep a reply verdict at its original position. Other signals on this plan make no additional item.
      for (const answer of answers) decided.set(answer.event.key, answer === signal ? Option.some(event.value) : Option.none());
      if (!('event' in signal)) events.push({ before: false, reopens: false, event: event.value });
      reactions.decided({ messages: ids, people: new Set([...answers.map((a) => a.author), ...signals.map((s) => s.user.id)]) });
      for (const like of signals) consumed.add(like);
    }
    for (const like of likes) {
      if (consumed.has(like) || !Option.contains(Option.fromNullOr(verdictOfEmoji(like.emoji)), 'approved')) continue;
      events.push({ before: false, reopens: false, event: yield* this.feedback({ like, bot, plans }) });
    }

    // 0.27.0 dropped unanswered comments after a style refusal. Restore their references without replaying deliveries.
    const pending = new Map(
      was.looking
        .filter((w) => continuing.has(Option.getOrElse(Option.fromUndefinedOr(w.parent), () => w.channel)))
        .map((w) => [w.message, w] as const),
    );
    if (Option.isNone(maybeFocus) && !this.restored && Option.isSome(maybeUnanswered)) {
      for (const event of yield* maybeUnanswered.value()) {
        const ref = yield* this.refOf(event);
        const maybeChannelWatchId = Option.flatMap(mapGet(reminderChannels, ref.channel), (s) => Option.fromUndefinedOr(s.watchId));
        if (!sameOptional(Option.fromUndefinedOr(ref.watchId), maybeChannelWatchId)) continue;
        if (pending.has(ref.message)) continue;
        if (ref.thread !== ref.channel) pending.set(ref.message, { channel: ref.channel, message: ref.message });
        else {
          // An archived thread may no longer be in the cursor or the active threads.
          const thread = yield* this.channelOf(ref.channel);
          if ('channel' in thread && thread.channel.owner_id === bot) {
            const maybeParentId = Option.filter(Option.fromNullishOr(thread.channel.parent_id), (p) => p.length > 0);
            if (Option.isSome(maybeParentId)) {
              pending.set(ref.message, { channel: ref.channel, message: ref.message, parent: maybeParentId.value });
            }
          }
        }
      }
    }
    // Keep checking each comment until its reply is posted and 👀 is gone.
    // One in a channel that could not be read now is kept for a read that can.
    const listed = new Set(comments.map((c) => c.message.id));
    const earlier: Looked[] = [];
    const unread: Array<typeof Waiting.Type> = [];
    for (const waiting of pending.values()) {
      if (Option.exists(maybeFocus, (focus) => waiting.channel !== focus.conversation)) { unread.push(waiting); continue; }
      const parent = Option.getOrElse(Option.fromUndefinedOr(waiting.parent), () => waiting.channel);
      if (listed.has(waiting.message) || this.settled.has(waiting.message) || !stillWatched.has(parent)) continue;
      if (missing.includes(parent) || unreadThreads.has(waiting.channel)) { unread.push(waiting); continue; }
      const again = yield* this.api.message(waiting);
      if (Option.isSome(again)) earlier.push({ key: this.keyOf(waiting), message: again.value, parent });
    }
    const looking = [...earlier, ...comments.filter((c) => !decided.has(c.key))];
    this.last = Option.match(maybeMarked, {
      onNone: () => looking,
      onSome: (marked) => looking.filter((row) => row.key !== marked),
    });
    if (Option.isNone(maybeFocus)) this.reminderChannels = reminderChannels;
    else {
      const focusResource = maybeFocus.value.resource;
      const kept = [...this.reminderChannels].filter(([id]) =>
        id !== focusResource && !Option.exists(recordGet(wasThreads, id), (t) => t.parent === focusResource),
      );
      this.reminderChannels = new Map([...kept, ...reminderChannels]);
    }
    this.settled.clear();
    const readChannels = this.set.channels.length - missing.length;
    return {
      events: events.flatMap((entry) => Option.match(mapGet(decided, entry.event.key), {
        onNone: () => [entry],
        onSome: (maybeVerdict) => Option.match(maybeVerdict, {
          onNone: () => [],
          onSome: (verdict) => [{ before: false, event: verdict }],
        }),
      })).map((entry) => {
        const ref = Schema.decodeUnknownSync(Ref)(entry.event.ref);
        const maybeWatchId = Option.flatMap(mapGet(reminderChannels, ref.channel), (s) => Option.fromUndefinedOr(s.watchId));
        const event = Option.match(maybeWatchId, {
          onNone: () => entry.event,
          onSome: (watchId) => ({ ...entry.event, ref: JSON.stringify({ ...ref, watchId }) }),
        });
        return { ...entry, event, conversation: conversationOf(ref), reopens: false };
      }),
      settles,
      threads: snapshots,
      cursor: JSON.stringify({
        after, first, started, watchIds, retryHistory: [...retryHistory],
        ...(Option.isSome(maybeSweptAt) ? { sweptAt: maybeSweptAt.value } : {}),
        threads, reactions: reactions.cursor(stillWatched),
        looking: [...unread, ...looking.map((c) => ({ channel: c.message.channel_id, message: c.message.id, ...(c.parent === c.message.channel_id ? {} : { parent: c.parent }) }))],
        plans: [...plans.values()],
      } satisfies Cursor),
      watched,
      notes: [
        `${readChannels} channel${readChannels === 1 ? '' : 's'} and ${Object.keys(threads).length} thread${Object.keys(threads).length === 1 ? '' : 's'} read, ${read} new message${read === 1 ? '' : 's'}, ${events.length} for the bot`,
        ...(Option.isSome(maybeSweep) || revisited > 0 ? [`re-read recent history, ${revisited} possible misses`] : []), ...historyNotes,
        ...(unreadable === 0 ? [] : [`${unreadable} message${unreadable === 1 ? '' : 's'} in the bot's threads it can't read without the Message Content intent`]),
        ...(missing.length === 0 ? [] : [`not read: channel ${missing.join(', ')}`]),
      ],
    };
  }

  /**
   * Shows 👀, the bot's reaction, on each queued comment until a reply to it is recorded, and takes it off once one is. One
   * never queued here is left alone: only the bot's own reaction is ever changed.
   */
  *showReceived({ desired, requested }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, WatchStoreError> {
    // Find has now committed the restored cursor.
    if (this.fullListing) this.restored = true;
    const failed: string[] = [];
    let changed = 0;
    for (const { key, message } of this.last) {
      const state = yield* desired(key);
      const wanted = state === 'show';
      const shown = hasBotEyes(message);
      if (state === 'ignore' || wanted === shown) {
        if (!wanted) this.settled.add(message.id);
        continue;
      }
      const maybeConfirm = wanted ? Option.some(requested()) : Option.none();
      const done = yield* Effect.result(Effect.gen(() => this.api.react({ channel: message.channel_id, message: message.id, emoji: EYES, reacted: wanted })));
      if (Result.isFailure(done)) {
        failed.push(`👀 could not be ${wanted ? 'added' : 'taken off'}: ${done.failure.reason}`);
        continue;
      }
      changed += 1;
      if (Option.isSome(maybeConfirm)) yield* maybeConfirm.value(key, created(message.timestamp));
      if (!wanted) this.settled.add(message.id);
    }
    return { changed, failed };
  }

  *clearReceived(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<void, SourceFailure> {
    const { channel, message } = yield* this.refOf(event);
    yield* this.api.react({ channel, message, emoji: EYES, reacted: false });
  }

  /** The comment, then each reply of the bot's after it in its conversation, every part of one as one post. */
  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const { ref, started } = yield* this.conversation(event);
    const bot = yield* this.bot();
    const comment = yield* this.api.message(ref);
    if (Option.isNone(comment)) return yield* Effect.fail(this.gone(ref));
    const channel = yield* this.channelOrFail(ref.channel);
    const maybeThread = Option.fromUndefinedOr(ref.thread);
    const where = Option.getOrElse(maybeThread, () => ref.channel);
    // A thread not started yet holds no reply.
    const after = started ? yield* this.everyAfter({ channel: where, after: ref.message }) : [];
    // A retry of a reaction reply must match the target, even when another reply in this thread has identical words.
    const replies = Option.isNone(maybeThread) || Option.isSome(Option.fromUndefinedOr(ref.reactor)) || comment.value.author.id === bot
      ? botReplies({ messages: after, to: ref.message, bot }) : botPosts({ messages: after, bot });
    return [
      { ...THREAD_POST_DEFAULTS, post: comment.value.id, author: nameOf(comment.value.author), text: textOf({ message: comment.value, bot, tag: this.set.tag }), url: this.link({ channel, at: ref.channel, message: comment.value.id }), mine: comment.value.author.id === bot },
      ...replies.map((reply) => this.botThreadPost({ reply, channel, at: where })),
    ];
  }

  /** A reply of the bot's, every message it was split into as a part of it. */
  private botThreadPost({ reply, channel, at }: { readonly reply: BotPost; readonly channel: Channel; readonly at: string }): ThreadPost {
    const link = (message: string) => this.link({ channel, at, message });
    return {
      ...THREAD_POST_DEFAULTS,
      post: reply.first, author: 'the bot', text: reply.text, url: link(reply.first), mine: true,
      parts: Option.some(reply.parts.map((m) => {
        const attachments = Option.getOrElse(Option.fromUndefinedOr(m.attachments), () => []);
        return {
          post: m.id,
          text: m.content,
          url: link(m.id),
          files: attachments.map((file) => ({
            remote: file.filename + '/' + file.size,
            alt: Option.getOrElse(Option.fromNullishOr(file.description), () => ''),
            after: Option.none<number>(),
          })),
        };
      })),
    };
  }

  /**
   * Posts the words in the comment's conversation, in as many messages as Discord's length needs: in its thread, started on
   * the comment first where it is in the channel, or as Discord replies to it where its conversation has no thread.
   */
  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const prepared = yield* this.resolvePrepareReply(event);
    let maybeFirst = Option.none<ThreadPost>();
    for (const content of splitForDiscord(text)) {
      const made = yield* prepared.send(content, []);
      if (Option.isNone(maybeFirst)) maybeFirst = Option.some(made);
    }
    if (Option.isNone(maybeFirst)) return yield* Effect.fail(new Refused({ service: 'Discord', reason: 'the reply holds no words', status: Option.none(), plain: 'the reply holds no words' }));
    return { ...maybeFirst.value, text };
  }

  private *resolveImages(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const ref = yield* this.refOf(event);
    const channel = yield* this.api.channel(ref.channel);
    const maybeParentId = Option.filter(Option.fromNullishOr(channel.parent_id), (id) => id.length > 0);
    const parent = Option.isSome(Option.fromUndefinedOr(channel.thread_metadata)) && Option.isSome(maybeParentId)
      ? yield* this.api.channel(maybeParentId.value)
      : channel;
    const maybeGuild = Option.filter(Option.fromUndefinedOr(parent.guild_id), (id) => id.length > 0);
    if (Option.isNone(maybeGuild)) return yield* Effect.fail(unavailableImages('Discord could not confirm this server’s attachment permissions.'));
    const guild = maybeGuild.value;
    const bot = yield* this.bot();
    const { member, roles } = yield* this.api.rolesInServer({ guild, bot });
    const permissions = channelPermissions({
      guild, member: { id: bot, roles: member }, roles,
      overwrites: Option.getOrElse(Option.fromUndefinedOr(parent.permission_overwrites), () => []),
    });
    if (!holds({ permissions, needed: DISCORD_PERMISSION.ATTACH_FILES })) {
      return yield* Effect.fail(unavailableImages('The Discord bot needs Attach Files in the destination channel.'));
    }
    // Discord accepts files atomically with the message. Its read-back is the attachment receipt.
    return { reference: Option.none(), *upload(image) { return image.name + '/' + image.bytes.length; }, *verify() {} };
  }

  private *resolvePrepareReply(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<PreparedReply, SourceFailure> {
    const { ref, started } = yield* this.conversation(event);
    const channel = yield* this.channelOrFail(ref.channel);
    const maybeThread = Option.fromUndefinedOr(ref.thread);
    const maybeStartThread = Option.filter(maybeThread, (t) => t !== ref.channel);
    const startsIt = Option.isSome(maybeStartThread);
    if (Option.isSome(maybeStartThread) && !started) yield* this.threadOn({ ...ref, thread: maybeStartThread.value });
    const destination = Option.getOrElse(maybeThread, () => ref.channel);
    // Post reply also reconciles by target and text, after an outage longer than Discord keeps a nonce.
    const once = (content: string) => content === `${AGENT_PREFIX} ${ACKNOWLEDGEMENT}` || content.startsWith(`${AGENT_PREFIX} ${DONE}`)
      ? { nonce: keyOf({ of: ref.message, id: content }) } : {};
    const post = (content: string, files: ReadonlyArray<UploadedImage>) => {
      if (files.length > 0) {
        return this.api.attach({ channel: destination, ...(startsIt ? {} : { to: ref.message }), content, files });
      }
      return Option.isSome(maybeStartThread)
        ? this.api.post({ channel: maybeStartThread.value, content })
        : this.api.reply({ channel: destination, to: ref.message, content, ...once(content) });
    };
    const link = (message: string) => this.link({ channel, at: destination, message });
    return {
      parts: replyParts,
      *send(content, files) {
        const made = yield* post(content, files);
        return { ...THREAD_POST_DEFAULTS, post: made.id, author: 'the bot', text: content, url: link(made.id), mine: true };
      },
    };
  }

  /** Deletes Discord's notice in the channel that the bot started the comment's thread, where there is one. */
  *removeNotices(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<Removed, SourceFailure> {
    const { ref } = yield* this.conversation(event);
    const maybeThread = Option.filter(Option.fromUndefinedOr(ref.thread), (t) => t !== ref.channel);
    if (Option.isNone(maybeThread)) return { removed: 0, failed: [] };
    const thread = maybeThread.value;
    const bot = yield* this.bot();
    // The notice comes right after the message the thread is started on, whose id the thread has.
    const after = yield* this.api.messages({ channel: ref.channel, after: Option.some(thread) });
    const failed: string[] = [];
    let removed = 0;
    for (const notice of after.filter((m) => m.type === THREAD_CREATED && m.author.id === bot && Option.contains(messageRefChannelId(m), thread))) {
      const done = yield* Effect.result(Effect.gen(() => this.api.remove({ channel: ref.channel, message: notice.id })));
      if (Result.isSuccess(done)) removed += 1;
      else failed.push(done.failure.reason);
    }
    return { removed, failed };
  }

  private *ancestors(message: Message): Effect.fn.Return<ReadonlyArray<BaseMessage>, SourceFailure> {
    const above: BaseMessage[] = [];
    const maybeReference = messageRefId(message);
    const maybeReferencedField = Option.fromUndefinedOr(message.referenced_message);
    let maybeUp: Option.Option<BaseMessage> = Option.flatMap(maybeReferencedField, Option.fromNullOr);
    if (Option.isNone(maybeReferencedField) && Option.isSome(maybeReference) &&
        Option.getOrElse(messageRefChannelId(message), () => message.channel_id) === message.channel_id) {
      maybeUp = yield* this.api.message({ channel: message.channel_id, message: maybeReference.value });
    }
    while (Option.isSome(maybeUp) && above.length < CONVERSATION_DEPTH) {
      const up = maybeUp.value;
      above.unshift(up);
      const maybeNext = messageRefId(up);
      maybeUp = Option.isNone(maybeNext) ? Option.none() : yield* this.api.message({ channel: message.channel_id, message: maybeNext.value });
    }
    return above;
  }

  /** What a message in the channel that mentions the bot asks, with the chain of replies it ends, read up as far as `CONVERSATION_DEPTH`. */
  private *channelComment(input: { readonly message: Message; readonly channel: Channel; readonly bot: string; readonly startsThreads: boolean }): Effect.fn.Return<Taken, SourceFailure> {
    const { message, channel, bot } = input;
    const above = yield* this.ancestors(message);
    // A chain of Discord replies is read as it is, one message a post.
    const posts = [...above, message].map((m): ConversationPost => ({ first: m, parts: [m], byBot: m.author.id === bot }));
    // A reply to the bot goes on a conversation it answered with Discord replies, before 0.27.0: it goes on there.
    const inReplies = Option.exists(Option.fromNullishOr(message.referenced_message), (refMsg) => refMsg.author.id === bot) || !input.startsThreads;
    const maybeRoot = Option.map(EffectArray.head(above), (first) => first.id);
    const ref: Ref = inReplies
      ? { channel: channel.id, message: message.id, ...(Option.isSome(maybeRoot) ? { root: maybeRoot.value } : {}) }
      : { channel: channel.id, message: message.id, thread: message.id };
    const name = threadNameOf({ text: textOf({ message, bot, tag: this.set.tag }), tag: this.set.tag });
    return this.taken({ posts, message, bot, ref, channel, at: channel.id, name });
  }

  /** What a person's message in a thread the bot started asks, with the message the thread is on and the thread before it. */
  private *threadComment(input: { readonly message: Message; readonly thread: Channel; readonly channel: Channel; readonly bot: string }): Effect.fn.Return<Taken, SourceFailure> {
    const { message, thread, channel, bot } = input;
    const starter = yield* this.api.message({ channel: channel.id, message: thread.id });
    const before = yield* this.api.messagesBefore({ channel: thread.id, before: message.id, limit: PAGE });
    const posts = postsOf({ messages: [...Option.toArray(starter), ...before, message], bot });
    return this.taken({
      posts, message, bot, ref: { channel: thread.id, message: message.id, thread: thread.id }, channel, at: thread.id,
      title: `${this.titleOf(channel)} › ${Option.getOrElse(Option.fromNullishOr(thread.name), () => 'a thread')}`,
      name: thread.name,
    });
  }

  /** An explicit Discord reply addresses its target, even when a different plan is closer. */
  private taken(input: {
    readonly posts: ReadonlyArray<ConversationPost>; readonly message: BaseMessage; readonly bot: string; readonly ref: Ref; readonly channel: Channel;
    readonly at: string; readonly title?: string; readonly name: Channel['name'];
  }): Taken {
    const { posts, message, bot } = input;
    const words = (p: ConversationPost) => (p.byBot ? wordsOf(p) : p.first.content === '' ? UNREADABLE : textOf({ message: p.first, bot, tag: this.set.tag }));
    const key = this.keyOf({ channel: message.channel_id, message: message.id });
    const text = textOf({ message, bot, tag: this.set.tag });
    const maybeAbove = EffectArray.last(posts.filter((p) => p.byBot && !isReceipt(wordsOf(p))));
    return {
      author: message.author.id, ancestors: posts.map((p) => p.first.id),
      botWords: new Map(posts.filter((p) => p.byBot).map((p) => [p.first.id, wordsOf(p)])),
      to: Option.getOrElse(Option.orElse(messageRefId(message), () => Option.map(maybeAbove, (p) => p.first.id)), () => ''),
      maybeVerdict: Option.fromNullOr(verdictOfText({ text, tag: this.set.tag })),
      event: {
        key, post: message.id, kind: 'comment',
        title: Option.getOrElse(Option.fromUndefinedOr(input.title), () => this.titleOf(input.channel)),
        where: noneString,
        // The bot names the thread it starts on a channel comment.
        ...conversationTitleOf({ ref: input.ref, name: input.name, givenByWatch: input.ref.thread === message.id }),
        text, ref: JSON.stringify(input.ref satisfies Ref),
        url: this.link({ channel: input.channel, at: input.at, message: message.id }), target: { kind: 'project' },
        opening: noneString, acknowledgementLine: noneString,
        conversation: posts.slice(-CONVERSATION_DEPTH).map((p) => ({ author: p.byBot ? 'agent' : nameOf(p.first.author), text: words(p) })),
        // The pending plan is the open one `newSince` finds for the conversation; `text` shows the bot's mention as the tag.
        ...feedbackFields({ words: text, tag: this.set.tag, pendingPlan: Option.none() }),
      },
      looked: { key, message, parent: input.channel.id },
    };
  }

  /** Notes the newest plan of each conversation the bot posted one in, among new messages. */
  private notePlans(input: { readonly channel: Channel; readonly plans: Map<string, OpenPlan>; readonly messages: ReadonlyArray<BaseMessage>; readonly bot: string; readonly parent: string; readonly conversationOf: (first: BaseMessage) => Option.Option<string> }): void {
    for (const post of postsOf({ messages: input.messages, bot: input.bot })) {
      if (!post.byBot) continue;
      const maybeConversation = input.conversationOf(post.first);
      const words = wordsOf(post);
      // The author names the exact proposal. Proximity, a shared display name or the word “example” is insufficient.
      const maybeRoot = EffectArray.findFirst([...input.plans.values()], (p) =>
        p.channel === post.first.channel_id &&
        updatesPlan({ words, plan: this.link({ channel: input.channel, at: p.channel, message: p.message }) }),
      );
      if (Option.isSome(maybeRoot)) {
        const root = maybeRoot.value;
        // Cursors from before the upgrade have no digest for the original plan.
        const maybeDigest = Option.map(Option.fromUndefinedOr(root.digest), (d) => post.parts.reduce((of, m) => keyOf({ of, id: m.content }), d));
        const existingUpdates = Option.getOrElse(Option.fromUndefinedOr(root.updates), (): ReadonlyArray<string> => []);
        input.plans.set(root.conversation, {
          ...root,
          ...(Option.isSome(maybeDigest) ? { digest: maybeDigest.value } : {}),
          updates: [...existingUpdates, ...post.parts.map((m) => m.id)],
        });
      } else if (Option.isSome(maybeConversation) && isPlan(words) && !proposalBody(words).startsWith('- For [this plan](')) {
        input.plans.set(maybeConversation.value, {
          channel: post.first.channel_id, message: post.first.id, parent: input.parent, conversation: maybeConversation.value,
          digest: keyOf({ of: post.first.id, id: words }),
        });
      }
    }
  }

  /** Keep the exact target even if the conversation has moved on. Only its own thread or reply chain supplies context. */
  private *feedback(input: {
    readonly like: HumanReaction; readonly bot: string; readonly plans: ReadonlyMap<string, OpenPlan>;
  }): Effect.fn.Return<SourceEvent, SourceFailure> {
    const { like: { message, parent, user, emoji }, bot, plans } = input;
    const channel = yield* this.channelOrFail(parent);
    const at = message.channel_id;
    const inThread = parent !== at;
    const ref: Ref = { channel: at, message: message.id, reactor: user.id, ...(inThread ? { thread: at } : {}) };
    const post = `${message.id}/like/${user.id}`;
    const context = new Map<string, BaseMessage>();
    let title = this.titleOf(channel);
    const maybeThread = inThread ? Option.some(yield* this.channelOrFail(at)) : Option.none<Channel>();
    if (Option.isSome(maybeThread)) {
      title += ` › ${Option.getOrElse(Option.fromNullishOr(maybeThread.value.name), () => 'a thread')}`;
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
    const maybePlan = inThread
      ? mapGet(plans, at)
      : EffectArray.findFirst([...plans.values()], (p) => p.channel === at && (context.has(p.message) || Option.contains(messageRefId(message), p.conversation)));
    const maybePending = Option.map(
      Option.filter(maybePlan, (plan) => plan.channel === at && compareSnowflakes(plan.message, message.id) < 0),
      (plan) => plan.message,
    );
    if (Option.isSome(maybePending) && !context.has(maybePending.value)) {
      const earlier = yield* this.api.message({ channel: at, message: maybePending.value });
      if (Option.isSome(earlier) && earlier.value.author.id === bot) context.set(maybePending.value, earlier.value);
    }
    const conversation = [...context.values()].sort((a, b) => compareSnowflakes(a.id, b.id)).map((m) => ({
      author: m.author.id !== bot ? nameOf(m.author)
        : Option.contains(maybePending, m.id) ? 'agent (pending plan)' : m.id === message.id ? 'agent (liked message)' : 'agent',
      text: m.content === '' ? UNREADABLE : textOf({ message: m, bot, tag: this.set.tag }),
    }));
    const text = `${nameOf(user)} reacted ${emoji} to this exact message of yours:\n${message.content}`;
    const root = Option.getOrElse(EffectArray.head([...context.keys()]), () => message.id);
    return {
      key: this.keyOf({ channel: at, message: post }), post, kind: 'reaction', title, where: noneString, text,
      ...Option.match(maybeThread, {
        onNone: () => ({}),
        onSome: (thread) => conversationTitleOf({ ref, name: thread.name, givenByWatch: false }),
      }),
      ref: JSON.stringify(inThread ? ref : { ...ref, root }), url: this.link({ channel, at, message: message.id }), target: { kind: 'project' },
      ...Option.match(maybePending, {
        onNone: () => ({}),
        onSome: (pending) => ({ discordPlan: this.link({ channel, at, message: pending }) }),
      }),
      opening: noneString, acknowledgementLine: noneString, conversation: [...conversation, { author: nameOf(user), text: emoji }],
    };
  }

  /** Every decision on a proposal has the original plan's identity, including a typed approval or a like on an update. */
  private *decision(input: {
    readonly plan: OpenPlan; readonly message: Message; readonly bot: string;
    readonly channel: Channel; readonly rejected: boolean; readonly signal: HumanReaction | Taken;
    readonly maybeThread: Option.Option<Channel>;
  }): Effect.fn.Return<Option.Option<SourceEvent>, SourceFailure> {
    const { plan, message, bot, channel, signal, rejected, maybeThread } = input;
    const following = yield* this.api.messages({ channel: plan.channel, after: Option.some(plan.message) });
    const maybeFirstPost = EffectArray.head(postsOf({ messages: [message, ...following], bot }));
    if (Option.isNone(maybeFirstPost)) return Option.none();
    const original = wordsOf(maybeFirstPost.value);
    const url = this.link({ channel, at: plan.channel, message: plan.message });
    if (!rejected && !/^\*\*Plan\*\*\s*\n- \S/m.test(afterOpening(original))) return Option.none();
    const text = [original];
    if (!rejected) {
      for (const id of Option.getOrElse(Option.fromUndefinedOr(plan.updates), (): ReadonlyArray<string> => [])) {
        const part = yield* this.api.message({ channel: plan.channel, message: id });
        if (Option.isNone(part) || part.value.author.id !== bot || !isWritten(part.value)) return Option.none();
        text.push(part.value.content);
      }
    }
    if (!rejected && Option.exists(Option.fromUndefinedOr(plan.digest), (digest) => text.reduce((of, id) => keyOf({ of, id }), plan.message) !== digest)) {
      return Option.none();
    }
    const verdict = rejected ? 'rejected' : 'approved';
    const id = `${plan.message}/${verdict}`;
    const ref: Ref = { channel: plan.channel, message: plan.message, ...(plan.channel === plan.parent ? {} : { thread: plan.channel }) };
    return Option.some({
      key: this.keyOf({ channel: plan.channel, message: id }), post: 'event' in signal ? signal.event.post : id,
      kind: VERDICT_KIND[verdict], title: this.titleOf(channel), where: noneString, text: text.join('\n\n'),
      ...(rejected ? {} : Option.match(maybeThread, {
        onNone: () => ({}),
        onSome: (thread) => conversationTitleOf({ ref, name: thread.name, givenByWatch: false }),
      })),
      ref: JSON.stringify(ref), url, discordPlan: url, target: { kind: 'project' }, opening: noneString, acknowledgementLine: noneString,
      conversation: 'event' in signal ? signal.event.conversation : [
        { author: nameOf(signal.user), text: `${signal.emoji} on ${this.link({ channel, at: plan.channel, message: signal.message.id })}` },
        { author: 'agent', text: original },
      ],
    });
  }

  /**
   * The thread a suggestion would rename, read again now: still this bot's own, active and unlocked, under a channel this
   * watch keeps and in that channel's server, and still titled as it was when the item was found.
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
    if (ref.thread !== thread || (suggested.claim && (starter || Option.isSome(Option.fromUndefinedOr(ref.reactor)))) || (starter && ref.message !== thread) ||
        ![thread, ref.message, suggested.post].every((value) => id(value)) || !Option.contains(titleSuggestion(suggestion), suggestion) ||
        target.kind !== 'project') return Option.none();
    const bot = (yield* this.api.me()).id;
    const latest = yield* this.api.channel(thread);
    const maybeParent = Option.filter(Option.fromNullishOr(latest.parent_id), (p) => p.length > 0);
    const maybeMeta = Option.fromUndefinedOr(latest.thread_metadata);
    const maybeName = Option.filter(Option.fromNullishOr(latest.name), (n) => n.length > 0);
    if (latest.id !== thread || latest.type !== 11 || latest.owner_id !== bot || Option.isNone(maybeParent) || maybeParent.value === thread ||
        (starter && ref.channel !== maybeParent.value) || !this.set.channels.some((c) => c.channel === maybeParent.value) ||
        Option.isNone(maybeMeta) || maybeMeta.value.archived || maybeMeta.value.locked || Option.isNone(maybeName) ||
        titleKey({ conversation: thread, title: maybeName.value }) !== found || titleWords(maybeName.value) === titleWords(suggestion)) return Option.none();
    const watched = yield* this.api.channel(maybeParent.value);
    if (Option.isNone(Option.fromUndefinedOr(watched.guild_id)) || latest.guild_id !== watched.guild_id) return Option.none();
    return Option.some({ ref, thread, parent: maybeParent.value, bot, name: maybeName.value });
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
        (!starter && !Option.contains(messageRefId(receipt.value), ref.message))) return Option.none();
    // A claim starts the approved plan. A reply answers a person's message, or a like on one of the bot's own.
    const answer = suggested.claim ? original.value : receipt.value;
    if (answer.author.id !== bot || !isWritten(answer) ||
        (suggested.claim ? !isPlan(answer.content) || !isAcknowledgement(receipt.value.content)
          : Option.isNone(Option.fromUndefinedOr(ref.reactor)) ? !isPersons(original.value) : original.value.author.id !== bot || !isWritten(original.value))) return Option.none();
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
    const maybeShown = Option.flatMap(
      Option.fromUndefinedOr(message.reactions),
      (reactions) => EffectArray.findFirst(reactions, (r) => Option.isNone(Option.fromNullishOr(r.emoji.id)) && r.emoji.name === CHECK),
    );
    if (Option.isNone(maybeShown)) return [];
    const shown = maybeShown.value;
    if (Option.getOrElse(Option.fromUndefinedOr(shown.count), () => 0) <= (shown.me ? 1 : 0)) return [];
    const users = new Set<string>();
    const types = Option.exists(Option.fromUndefinedOr(shown.count_details), (details) => details.burst > 0) ? [false, true] : [false];
    for (const burst of types) {
      for (const user of yield* this.api.reactors({ channel: message.channel_id, message: message.id, emoji: CHECK, burst })) {
        if (user.id !== bot && user.bot !== true) users.add(user.id);
      }
    }
    return [...users];
  }

  /**
   * A thread of the bot's as it is now, and the signals to settle it (`settlement.ts`), from the message it was started on, every
   * message in it, and who left ✅ on that first message and on the agent's latest Done. A thread is one discussion, named by the
   * thread. Both carry what deleting the thread checks against: the bot, the server, the first message and every message in the
   * thread as they are now. Without that first message it is never deleted.
   */
  private *readThread(input: {
    readonly thread: Channel; readonly channel: Channel; readonly bot: string;
  }): Effect.fn.Return<{ readonly signals: ReadonlyArray<SettleSignal>; readonly snapshot: ThreadSnapshot }, SourceFailure> {
    const { thread, channel, bot } = input;
    const maybeWatchId = Option.flatMap(
      EffectArray.findFirst(this.set.channels, (c) => c.channel === channel.id),
      (c) => Option.fromUndefinedOr(c.watchId),
    );
    const starter = yield* this.api.message({ channel: channel.id, message: thread.id });
    const messages = yield* this.everyAfter({ channel: thread.id, after: thread.id });
    const maybeGuild = Option.filter(Option.fromUndefinedOr(channel.guild_id), (guild) => thread.guild_id === guild);
    const maybeCleanup = Option.isSome(starter) && Option.isSome(maybeGuild)
      ? Option.some<Cleanup>({
        bot, guild: maybeGuild.value, starter: revision(starter.value), stage: 'new',
        discussion: keyOf({ of: thread.id, id: messages.map(revision).join('/') }),
      })
      : Option.none<Cleanup>();
    const ref = JSON.stringify({
      channel: thread.id, message: thread.id, thread: thread.id,
      ...(Option.isSome(maybeWatchId) ? { watchId: maybeWatchId.value } : {}),
      settlement: {
        parent: channel.id,
        last: Option.getOrElse(Option.map(EffectArray.last(messages), (m) => m.id), () => thread.id),
        archiveTimestamp: Option.getOrElse(Option.map(Option.fromUndefinedOr(thread.thread_metadata), (meta) => meta.archive_timestamp), () => ''),
        archived: false,
        ...(Option.isSome(maybeCleanup) ? { cleanup: maybeCleanup.value } : {}),
      },
    } satisfies Ref);
    const snapshot: ThreadSnapshot = {
      discussion: thread.id, conversation: thread.id, ref, closed: Option.isNone(maybeCleanup),
      posts: postsOf({ messages: [...Option.toArray(starter), ...messages], bot }).map((post): ThreadPost => {
        const { first, parts, byBot } = post;
        const at = first.channel_id;
        if (!byBot) return { ...THREAD_POST_DEFAULTS, post: first.id, author: nameOf(first.author), text: textOf({ message: first, bot, tag: this.set.tag }), url: this.link({ channel, at, message: first.id }), mine: false };
        const reply = this.botThreadPost({ reply: { first: first.id, text: wordsOf(post), parts }, channel, at });
        // An approval stands once the watch has read it: nothing on Discord takes it back.
        return isPlan(reply.text) ? { ...reply, approvalKey: Option.some(this.keyOf({ channel: at, message: `${first.id}/approved` })) } : reply;
      }),
    };
    const maybeFacts = yield* this.settleFacts({ starter, messages, bot });
    const signals = Option.isNone(maybeFacts) ? [] : settleSignals({
      facts: maybeFacts.value, source: this.id, discussion: thread.id, conversation: thread.id, ref,
      target: { kind: 'project' }, url: this.link({ channel, at: thread.id }), idOf: (post) => post.first.id,
    });
    return { signals, snapshot };
  }

  /** A thread's posts, the message it was started on first, and who left ✅ on that message and on the latest Done; none where it has no post. */
  private *settleFacts(input: {
    readonly starter: Option.Option<Message>; readonly messages: ReadonlyArray<Message>; readonly bot: string;
  }): Effect.fn.Return<Option.Option<SettleFacts<ConversationPost>>, SourceFailure> {
    const { starter, messages, bot } = input;
    const posts = this.said({ messages: [...Option.toArray(starter), ...messages], bot });
    const maybeFirstPost = EffectArray.head(posts);
    if (Option.isNone(maybeFirstPost)) return Option.none();
    const original = maybeFirstPost.value.post;
    const maybeDone = Option.filter(latestDone(posts), (done) => done !== original);
    const onOriginal = Option.isSome(starter) ? yield* this.checkedBy({ message: starter.value, bot }) : [];
    const onDone = Option.isSome(maybeDone) ? yield* this.checkedBy({ message: maybeDone.value.first, bot }) : [];
    // Discord archives an idle thread by itself, so an archived thread is no person's resolve.
    return Option.some({ posts, tag: this.set.tag, original, checks: Option.some({ emoji: CHECK, original: onOriginal, done: onDone }), resolved: false });
  }

  /**
   * The bot's own thread: as a post on the message it was started on, which goes in the thread. None where the thread is gone,
   * locked, or archived by anyone but this settlement, and for a signal too old to settle it: a post would change it for nothing.
   */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    const ref = yield* this.refOf(signal);
    const maybeThreadId = Option.fromUndefinedOr(ref.thread);
    const maybeSettlement = Option.fromUndefinedOr(ref.settlement);
    const maybeCleanup = Option.flatMap(maybeSettlement, (s) => Option.fromUndefinedOr(s.cleanup));
    if (Option.isNone(maybeThreadId) || Option.isNone(maybeSettlement) || Option.isNone(maybeCleanup)) return Option.none();
    const thread = maybeThreadId.value;
    const settlement = maybeSettlement.value;
    const cleanup = maybeCleanup.value;
    const maybeThread = yield* this.api.findChannel(thread);
    if (Option.isNone(maybeThread)) return Option.none();
    const { owner_id: owner, parent_id: parent, thread_metadata: rawMetadata } = maybeThread.value;
    const maybeMetadata = Option.fromUndefinedOr(rawMetadata);
    if (owner !== cleanup.bot || parent !== settlement.parent || Option.isNone(maybeMetadata) || maybeMetadata.value.locked ||
        (maybeMetadata.value.archived && !settlement.archived)) return Option.none();
    return Option.some({ ref: JSON.stringify({ channel: settlement.parent, message: thread, thread } satisfies Ref), opening: Option.none() });
  }

  /**
   * Archives and deletes the thread, then deletes the message it was started on, each write after the same checks. The watch's
   * notice that it is resolving the conversation must be there, with nothing newer than what the signal settles but its own
   * notices, for five seconds before the first write. An archive found without our confirmation never authorizes deletion.
   */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const ref = yield* this.refOf(signal);
    const maybeThread = Option.fromUndefinedOr(ref.thread);
    const outside = new Refused({ service: 'Discord', reason: 'the discussion is in no thread of the bot\'s under a watched channel', status: Option.none(), plain: 'the discussion is in no thread of the bot\'s' });
    if (Option.isNone(maybeThread) || maybeThread.value !== ref.channel || !Schema.is(Snowflake)(maybeThread.value)) return yield* Effect.fail(outside);
    const thread = maybeThread.value;
    const maybeSnapshot = Option.fromUndefinedOr(ref.settlement);
    const maybeCleanup = Option.flatMap(maybeSnapshot, (s) => Option.fromUndefinedOr(s.cleanup));
    const found = yield* this.api.findChannel(thread);
    const bot = (yield* this.api.me()).id;
    const removing = Option.exists(maybeSnapshot, (s) => s.archived) &&
      Option.exists(maybeCleanup, (c) => Option.isSome(Option.fromUndefinedOr(c.notice)) && (c.stage === 'deleting' || c.stage === 'deleted'));
    if (Option.isNone(found) && !removing) return { settled: 'the thread is gone already' };
    const maybeParent = Option.isSome(found) ? Option.filter(Option.fromNullishOr(found.value.parent_id), (p) => p.length > 0) : Option.map(maybeSnapshot, (s) => s.parent);
    if (Option.isNone(maybeParent) || maybeParent.value === thread ||
        !this.set.channels.some((c) => c.channel === maybeParent.value && c.watchId === ref.watchId)) return yield* Effect.fail(outside);
    const parent = maybeParent.value;
    if (Option.isSome(found)) {
      const channel = found.value;
      const maybeMeta = Option.fromUndefinedOr(channel.thread_metadata);
      if (channel.id !== thread || channel.type !== 11 || channel.owner_id !== bot || Option.isNone(maybeMeta)) return yield* Effect.fail(outside);
      if (maybeMeta.value.archived && !Option.exists(maybeSnapshot, (s) => s.archived)) return { settled: 'the thread was closed already' };
    }
    if (Option.isNone(maybeSnapshot) || Option.isNone(maybeCleanup)) {
      return { open: 'the thread changed or the signal predates archive confirmation' };
    }
    const snapshot = maybeSnapshot.value;
    const cleanup = maybeCleanup.value;
    if (cleanup.bot !== bot || snapshot.parent !== parent ||
        signal.conversation !== thread || signal.discussion !== thread || ref.message !== thread) {
      return { open: 'the thread changed or the signal predates archive confirmation' };
    }
    const owned = (candidate: Channel) => candidate.id === thread && candidate.type === 11 && candidate.owner_id === bot &&
      candidate.parent_id === parent && candidate.guild_id === cleanup.guild;
    const archiveTime = discordMillis(snapshot.archiveTimestamp);
    if (!Number.isFinite(archiveTime)) return { open: 'the thread archive time could not be confirmed' };
    const checkpoint = (next: Cleanup, maybeArchivedAt: Option.Option<string> = Option.none()) => JSON.stringify({ ...ref, settlement: {
      ...snapshot, cleanup: next,
      ...Option.match(maybeArchivedAt, { onNone: () => ({}), onSome: (archiveTimestamp) => ({ archived: true, archiveTimestamp }) }),
    } } satisfies Ref);
    const watched = yield* this.api.channel(parent);
    if (watched.id !== parent || watched.guild_id !== cleanup.guild || Option.isSome(Option.fromUndefinedOr(watched.thread_metadata))) return yield* Effect.fail(outside);
    const { member, roles } = yield* this.api.rolesInServer({ guild: cleanup.guild, bot });
    const permissions = channelPermissions({
      guild: cleanup.guild, member: { id: bot, roles: member }, roles,
      overwrites: Option.getOrElse(Option.fromUndefinedOr(watched.permission_overwrites), () => []),
    });
    const can = (needed: bigint) => holds({ permissions, needed });
    if (!can(DISCORD_PERMISSION.VIEW_CHANNEL | DISCORD_PERMISSION.READ_MESSAGE_HISTORY)) return yield* Effect.fail(outside);
    const starter = yield* this.api.message({ channel: parent, message: thread });
    // Only a thread this settle was already removing gets this far without being found.
    const removingStarter = Option.isNone(found);
    if (removingStarter && Option.isNone(starter)) return { settled: REMOVED };
    if (Option.isNone(starter) || starter.value.channel_id !== parent || starter.value.id !== thread || !isPersons(starter.value) ||
        revision(starter.value) !== cleanup.starter) {
      if (removingStarter) return { settled: 'the thread is gone but its original channel message changed and was left in place' };
      return { open: 'the original channel message could not be confirmed' };
    }
    // The notice is posted once, so where the thread is settled again others can follow it.
    const maybeCleanupNotice = Option.fromUndefinedOr(cleanup.notice);
    const newestAtNotice = Option.match(maybeCleanupNotice, {
      onNone: () => snapshot.last,
      onSome: (noticeId) => (compareSnowflakes(noticeId, snapshot.last) > 0 ? noticeId : snapshot.last),
    });
    // Discord may still show the deleted thread briefly. Never issue another thread DELETE on this path.
    const maybeStarterFlags = Option.fromUndefinedOr(starter.value.flags);
    if ((removingStarter && (Option.getOrElse(maybeStarterFlags, () => 0) & HAS_THREAD) !== 0) || (cleanup.stage === 'deleted' && Option.isSome(found))) {
      if (Option.isSome(found)) {
        const maybeFoundMeta = Option.fromUndefinedOr(found.value.thread_metadata);
        if (!owned(found.value) || Option.isNone(maybeFoundMeta) || !maybeFoundMeta.value.archived ||
            maybeFoundMeta.value.locked || discordMillis(maybeFoundMeta.value.archive_timestamp) !== archiveTime ||
            found.value.last_message_id !== newestAtNotice) return { open: 'the thread changed after deletion was attempted' };
      }
      const checks = Option.getOrElse(Option.fromUndefinedOr(cleanup.checks), () => 0);
      if (checks >= 3) return { settled: 'the thread still appears attached, so the original channel message was left in place' };
      return { settled: 'waiting for Discord to confirm thread removal', resumeAfterSeconds: Option.some(5),
        resumeWith: checkpoint({ ...cleanup, stage: 'deleted', checks: checks + 1 }) };
    }
    if (removingStarter) {
      // A lost DELETE can look like lost visibility. A second, independent read must show no thread on this exact starter.
      if (Option.isNone(maybeStarterFlags) || !can(DISCORD_PERMISSION.MANAGE_MESSAGES)) {
        return { settled: 'the thread is no longer visible but removal of the original channel message could not be authorized' };
      }
      const removed = yield* Effect.result(Effect.gen(() => this.api.remove({ channel: parent, message: thread, retry: false })));
      if (Result.isSuccess(removed)) return { settled: REMOVED };
      if (removed.failure._tag === 'Refused') return { settled: `deleted the thread but Discord refused to delete the original channel message: ${removed.failure.reason}` };
      return yield* Effect.fail(removed.failure);
    }
    const maybeMetadata = Option.fromUndefinedOr(found.value.thread_metadata);
    if (!owned(found.value) || Option.isNone(maybeMetadata) || snapshot.archived !== maybeMetadata.value.archived ||
        discordMillis(maybeMetadata.value.archive_timestamp) !== archiveTime || cleanup.stage === 'deleted') return { open: 'the thread changed while it was checked' };
    if (maybeMetadata.value.locked) return { open: 'the thread is locked, and is left as it is' };
    const messages = yield* this.everyAfter({ channel: thread, after: thread });
    // Deleting a thread can't be undone, so the signal is read again from the thread as it is now.
    const maybeFacts = yield* this.settleFacts({ starter, messages, bot });
    const given = Option.isNone(maybeFacts) ? [] : settleSignals({
      facts: maybeFacts.value, source: this.id, discussion: thread, conversation: thread, ref: signal.ref,
      target: signal.target, url: signal.url, idOf: (post) => post.first.id,
    });
    if (given.length === 0) return { open: 'no signal to settle the thread is left in it' };
    const latest = yield* this.api.channel(thread);
    const maybeCurrent = Option.fromUndefinedOr(latest.thread_metadata);
    const maybeLast = EffectArray.last(messages);
    // Only the watch's own notices may follow what the signal settles: another signal of this thread may have left one before.
    const following = messages.filter((m) => compareSnowflakes(m.id, snapshot.last) > 0);
    const isNotice = (m: Message) => m.author.id === bot && m.channel_id === thread && m.type === 0 &&
      Option.isNone(Option.filter(Option.fromNullishOr(m.edited_timestamp), (ts) => ts.length > 0)) &&
      (isSettlementNotice(m.content) || isEarlierNotice(m.content));
    const maybeNotice = EffectArray.last(messages.filter((m) => isNotice(m) && saysResolving(m.content)));
    const discussion = messages.filter((m) => compareSnowflakes(m.id, ref.message) >= 0 && compareSnowflakes(m.id, snapshot.last) <= 0);
    const maybeOriginalLast = EffectArray.last(discussion);
    const originalLastValid = Option.exists(maybeOriginalLast, (orig) =>
      orig.id === snapshot.last &&
      (snapshot.archived || Option.exists(Option.fromNullishOr(orig.timestamp), (ts) => ts.length > 0 && archiveTime <= discordMillis(ts))),
    );
    const noticeMismatch = Option.exists(maybeCleanupNotice, (expected) => !Option.contains(Option.map(maybeNotice, (n) => n.id), expected));
    if (!owned(latest) || Option.isNone(maybeLast) || Option.isNone(maybeCurrent) || maybeCurrent.value.locked || maybeCurrent.value.archived !== snapshot.archived ||
        discordMillis(maybeCurrent.value.archive_timestamp) !== archiveTime || latest.last_message_id !== maybeLast.value.id ||
        !originalLastValid ||
        keyOf({ of: thread, id: discussion.map(revision).join('/') }) !== cleanup.discussion ||
        !following.every(isNotice) || noticeMismatch) {
      return { open: 'the thread changed while it was checked' };
    }
    const last = maybeLast.value;
    const announcing = cleanup.stage === 'new' || cleanup.stage === 'notifying';
    if (announcing && snapshot.archived) return { open: 'the archive was not confirmed' };
    const missing = [
      ...(!can(DISCORD_PERMISSION.MANAGE_THREADS) ? ['Manage Threads'] : []),
      ...(!can(DISCORD_PERMISSION.MANAGE_MESSAGES) ? ['Manage Messages'] : []),
      ...(announcing && !can(DISCORD_PERMISSION.SEND_MESSAGES_IN_THREADS) ? ['Send Messages in Threads'] : []),
    ];
    if (missing.length > 0) {
      const named = [missing.slice(0, -1).join(', '), ...Option.toArray(EffectArray.last(missing))].filter(Boolean).join(' and ');
      return { missing: {
        permission: `the ${named} permission${missing.length > 1 ? 's' : ''} in <#${parent}>`,
        grant: `hover over <#${parent}> in the channel list, click its cog icon, open Permissions, add this bot and allow ${named}`,
      } };
    }
    if (Option.isNone(maybeNotice)) return { open: 'the settlement notice could not be confirmed' };
    if (announcing) {
      return { settled: 'confirmed the settlement notice', resumeAfterSeconds: Option.some(5), resumeWith: checkpoint({ ...cleanup, stage: 'announced', notice: maybeNotice.value.id }) };
    }
    if (snapshot.archived) {
      if (cleanup.stage === 'archived') return { settled: 'deletion pending', resumeAfterSeconds: Option.none(), resumeWith: checkpoint({ ...cleanup, stage: 'deleting' }) };
      if (cleanup.stage !== 'deleting') return { open: 'the archive was not confirmed' };
      const deleted = yield* Effect.result(Effect.gen(() => this.api.deleteThread(thread)));
      if (Result.isSuccess(deleted) || (deleted.failure._tag === 'Refused' && Option.contains(deleted.failure.status, 404))) {
        return { settled: 'thread deletion attempted, original channel message pending', resumeAfterSeconds: Option.none(), resumeWith: checkpoint({ ...cleanup, stage: 'deleted' }) };
      }
      if (deleted.failure._tag === 'Refused') return { settled: `archived the thread but Discord refused deletion: ${deleted.failure.reason}` };
      return yield* Effect.fail(deleted.failure);
    }
    if (cleanup.stage !== 'announced') {
      return { open: 'the thread changed while it was checked' };
    }
    const closed = yield* this.api.archive(thread);
    const maybeClosedMeta = Option.fromUndefinedOr(closed.thread_metadata);
    if (!owned(closed) || Option.isNone(maybeClosedMeta) || !maybeClosedMeta.value.archived || maybeClosedMeta.value.locked ||
        closed.last_message_id !== last.id || !Number.isFinite(discordMillis(maybeClosedMeta.value.archive_timestamp))) return yield* Effect.fail(new Refused({
      service: 'Discord', reason: 'archive was not confirmed', plain: 'the thread may still be open', status: Option.none(),
    }));
    return { settled: 'archived the thread, deletion pending', resumeAfterSeconds: Option.none(), resumeWith: checkpoint({ ...cleanup, stage: 'archived' }, Option.some(maybeClosedMeta.value.archive_timestamp)) };
  }

  /** A legacy reference can predate a thread the bot started on that message. Never start one for such a reference. */
  private *conversation(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<{ readonly ref: Ref; readonly started: boolean }, SourceFailure> {
    const ref = yield* this.refOf(event);
    const maybeThread = Option.fromUndefinedOr(ref.thread);
    if (Option.contains(maybeThread, ref.channel)) return { ref, started: true };
    if (Option.isSome(maybeThread)) return { ref, started: Option.isSome(yield* this.api.findChannel(maybeThread.value)) };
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
  private abilities(input: { readonly channel: Channel; readonly maybeServer: Option.Option<Server>; readonly bot: string; readonly application: { readonly id: string; readonly flags?: number } }): Abilities {
    const { channel, maybeServer, bot, application } = input;
    const permissions = Option.match(
      Option.all({ server: maybeServer, guild: Option.fromUndefinedOr(channel.guild_id) }),
      {
        onNone: () => 0n,
        onSome: ({ server, guild }) => channelPermissions({
          guild, member: { id: bot, roles: server.member }, roles: server.roles,
          overwrites: Option.getOrElse(Option.fromUndefinedOr(channel.permission_overwrites), () => []),
        }),
      },
    );
    const startsThreads = holds({ permissions, needed: DISCORD_PERMISSION.CREATE_PUBLIC_THREADS | DISCORD_PERMISSION.SEND_MESSAGES_IN_THREADS });
    const readsAll = (Option.getOrElse(Option.fromUndefinedOr(application.flags), () => 0) & (MESSAGE_CONTENT.everywhere | MESSAGE_CONTENT.limited)) !== 0;
    const maybeMissing = !startsThreads
      ? Option.some("the bot can't start threads here: it needs Create Public Threads and Send Messages in Threads, so it answers each message with a Discord reply to it")
      : readsAll
        ? Option.none<string>()
        : Option.some(`a message in the bot's threads is read only where it mentions the bot: turn on Message Content Intent at https://discord.com/developers/applications/${application.id}/bot`);
    return { startsThreads, maybeMissing };
  }

  /** A channel answer can be a standalone post in the thread on the question. Never reopen an archive. */
  private *missed({ place, message, bot }: { place: HistoryPlace; message: Message; bot: string }): Effect.fn.Return<Option.Option<Taken>, SourceFailure> {
    const { channel } = place;
    if (place.kind === 'thread') {
      return Option.some(yield* this.threadComment({ message, thread: place.thread, channel, bot }));
    }
    const existing = yield* this.api.findChannel(message.id);
    if (Option.isSome(existing)) {
      const thread = existing.value;
      const isArchived = Option.exists(Option.fromUndefinedOr(thread.thread_metadata), (meta) => meta.archived);
      if (thread.owner_id !== bot || thread.parent_id !== channel.id || isArchived ||
          !place.own.some((t) => t.id === thread.id)) return Option.none();
      const replies = yield* this.everyAfter({ channel: thread.id, after: message.id });
      if (replies.some((m) => m.author.id === bot && isWritten(m) && Option.isNone(messageRefId(m)) && !isReceipt(m.content) && !isEarlierNotice(m.content))) return Option.none();
    }
    return Option.some(yield* this.channelComment({ message, channel, bot, startsThreads: place.startsThreads }));
  }

  /** Every message after one, oldest first, a page at a time. */
  private *everyAfter(input: { readonly channel: string; readonly after: string }): Effect.fn.Return<ReadonlyArray<Message>, SourceFailure> {
    const all: Message[] = [];
    for (let after = input.after; ;) {
      const page = yield* this.api.messages({ channel: input.channel, after: Option.some(after) });
      const newer = page.filter((m) => compareSnowflakes(m.id, after) > 0);
      all.push(...newer);
      const maybeLastNewer = EffectArray.last(newer);
      if (page.length < PAGE || Option.isNone(maybeLastNewer)) return all;
      after = maybeLastNewer.value.id;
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
    if (failure._tag === 'Refused' && Option.contains(failure.status, 404)) return { missing: NOT_THERE };
    if (failure._tag === 'Refused' && Option.contains(failure.status, 403)) return { missing: NOT_ALLOWED };
    return yield* Effect.fail(failure);
  }

  private *channelOrFail(channel: string): Effect.fn.Return<Channel, SourceFailure> {
    const maybeKnown = mapGet(this.channels, channel);
    if (Option.isSome(maybeKnown)) return maybeKnown.value;
    const found = yield* this.channelOf(channel);
    if ('missing' in found) return yield* Effect.fail(new Refused({ service: 'Discord', reason: `channel ${channel}: ${found.missing}`, status: Option.none(), plain: found.missing }));
    return found.channel;
  }

  /** The bot's account id, read once: a new token is a new bot only after a restart, which the dashboard's token change makes. */
  private *bot(): Effect.fn.Return<string, SourceFailure> {
    if (Option.isSome(this.maybeBot)) return this.maybeBot.value;
    const me = yield* this.api.me();
    this.maybeBot = Option.some(me.id);
    return me.id;
  }

  private gone(ref: Ref): Refused {
    return new Refused({ service: 'Discord', reason: `message ${ref.message} is no longer in channel ${ref.channel}`, status: Option.some(404), plain: 'the message is no longer in the channel' });
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<Ref> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  private keyOf(input: { readonly channel: string; readonly message: string }): string {
    return keyOf({ of: this.id, id: `${input.channel}/${input.message}` });
  }

  private titleOf(channel: Channel): string {
    return Option.match(Option.fromNullishOr(channel.name), {
      onNone: () => 'a Discord channel',
      onSome: (name) => `#${name}`,
    });
  }

  /** The link to a channel, or a message in it or in one of its threads (`at`); a thread is in its channel's server. */
  private link(input: { readonly channel: Channel; readonly at?: string; readonly message?: string }): string {
    const maybeMessage = Option.fromUndefinedOr(input.message);
    return discordLink({
      guild: Option.fromNullishOr(input.channel.guild_id),
      channel: Option.getOrElse(Option.fromUndefinedOr(input.at), () => input.channel.id),
      ...(Option.isSome(maybeMessage) ? { message: maybeMessage.value } : {}),
    });
  }

  private place(input: { readonly channel: string; readonly maybeFound: Option.Option<Channel>; readonly maybeMissing: Option.Option<string>; readonly maybeThreads: Option.Option<string> }): NamedPlace {
    const { channel, maybeFound, maybeMissing, maybeThreads } = input;
    const link = Option.match(maybeFound, {
      onNone: () => discordLink({ guild: Option.none(), channel }),
      onSome: (found) => this.link({ channel: found }),
    });
    return {
      id: channel, kind: 'discord-channel',
      name: Option.getOrNull(Option.map(maybeFound, (found) => this.titleOf(found))),
      missing: Option.getOrNull(maybeMissing),
      link,
      // How the bot answers there: in threads, unless something it needs is missing, which this says.
      entries: [{ id: THREADS_ENTRY, name: 'replies in threads', link, missing: Option.getOrNull(maybeThreads), pulls: nonePulls, coveredBy: noneString }],
    };
  }
}

/** ✅, which settles a discussion. */
const CHECK = '✅';

/** The conversation an event is in: its thread, or where it has none, the reply chain it ends or the message itself. */
const conversationOf = (ref: Ref): string =>
  Option.getOrElse(Option.orElse(Option.fromUndefinedOr(ref.thread), () => Option.fromUndefinedOr(ref.root)), () => ref.message);

/** A conversation in a thread has the thread's name as its title, under the thread's id. */
const conversationTitleOf = ({ ref, name, givenByWatch }: { ref: Ref; name: Channel['name']; givenByWatch: boolean }) =>
  Option.match(
    Option.all({
      conversation: Option.filter(Option.fromUndefinedOr(ref.thread), (t) => t.length > 0),
      title: Option.filter(Option.fromNullishOr(name), (n) => n.length > 0),
    }),
    {
      onNone: () => ({}),
      onSome: ({ conversation, title }) => ({ conversationTitle: { conversation, title, givenByWatch } }),
    },
  );

/** A readable channel or one of its active bot-owned threads, through its previous listing. */
type HistoryPlace =
  | { readonly kind: 'thread'; readonly channel: Channel; readonly through: string; readonly thread: Channel }
  | { readonly kind: 'channel'; readonly channel: Channel; readonly through: string; readonly startsThreads: boolean; readonly own: ReadonlyArray<Channel> };

/** What one message asks, and what it settles. */
interface Taken {
  readonly ancestors: ReadonlyArray<string>;
  readonly author: string;
  /** The words of each post of the bot's in the conversation read with the message, by its first message's id. */
  readonly botWords: ReadonlyMap<string, string>;
  readonly event: SourceEvent;
  readonly looked: Looked;
  readonly to: string;
  readonly maybeVerdict: Option.Option<Verdict>;
}
