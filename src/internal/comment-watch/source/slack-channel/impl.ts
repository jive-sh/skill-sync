/** Slack shares Find, Deliver and Post with the other comment sources. Only Slack's history and message format live here. */
import { Effect, Option, Result, Schema } from 'effect';
import type { ImageProvider, UploadedImage } from '../../images';
import { keyOf } from '../../key';
import { ordinaryRequest, type Pickup } from '../../notice';
import { unansweredOrders } from '../../intake';
import { isPlan } from '../../protocol';
import { newestPlan, readConversation, VERDICT_KIND, verdictOfEmoji, type Reaction, type Said } from '../../verdicts';
import { readSettlement } from '../../settlement';
import type { NamedPlace } from '../../watching';
import { feedbackFields, Refused, ServiceUnavailable, type HistoryWindow, type ICommentSource, type Listed, type Listing, type ObservedThread, type Removed, type SettleSignal, type Shown, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import { keptOpen } from '../kept-open';
import { untitled } from '../untitled';
import { Timestamp, postedFiles, postedText, type Bot, type Message, type SlackApi } from './api';
import { conversation, wordsOf, emojiOf, humanMessage, isForTheBot, mine, planBlockId, planRequest, requestPredatesPlan } from './messages';
import { ChannelId, type SlackChannelSettings } from './settings';

const WatchId = Schema.optionalKey(Schema.NonEmptyString);
const Reference = Schema.Struct({
  team: Schema.String, bot: Schema.String, project: Schema.NonEmptyString, channel: ChannelId, root: Timestamp, message: Timestamp,
  watchId: WatchId, generation: Schema.optionalKey(Schema.NonEmptyString), approved: Schema.optionalKey(Schema.NonEmptyString),
  /** A typed rejection keeps the reply as its message and names the plan separately. */
  plan: Schema.optionalKey(Timestamp),
});
const Ref = Schema.fromJsonString(Reference);
type Ref = typeof Ref.Type;
const Thread = Schema.Struct({
  root: Timestamp, start: Timestamp, after: Timestamp, decided: Schema.optionalKey(Timestamp),
  /** Never fall back to an earlier plan if Slack later drops the newest one from the thread. */
  latestPlan: Schema.optionalKey(Timestamp),
  /** A reaction has no post to reread. Keep its decision for feedback and settlement after a restart. */
  reaction: Schema.optionalKey(Schema.Literals(['approved', 'rejected'])),
  /** The agent's latest Done, and who had put ✅ on the first post when the watch first saw it: theirs is not a fresh one. */
  done: Schema.optionalKey(Timestamp), checkedBefore: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Thread = typeof Thread.Type;
const Channel = Schema.Struct({
  watchId: WatchId,
  after: Schema.String, since: Schema.String, threads: Schema.Array(Thread),
  looking: Schema.Array(Reference), inspected: Schema.Record(Schema.String, Timestamp),
});
type Channel = typeof Channel.Type;
const Cursor = Schema.fromJsonString(Schema.Struct({ team: Schema.String, bot: Schema.String, channels: Schema.Record(Schema.String, Channel) }));
type Cursor = typeof Cursor.Type;
const postId = (ref: Pick<Ref, 'team' | 'channel' | 'message'>) => `${ref.team}/${ref.channel}/${ref.message}`;
/** A thread's own id, as its events and settle signals name its conversation. */
const conversationOf = (input: { team: string; channel: string; root: string }) => `${input.team}/${input.channel}/${input.root}`;
const key = (ref: Pick<Ref, 'team' | 'channel' | 'message'>) => keyOf({ of: 'slack', id: postId(ref) });
const link = (input: { bot: Bot; channel: string; message?: string }) =>
  `${input.bot.origin}/archives/${input.channel}${input.message ? '/p' + input.message.replace('.', '') : ''}`;
const place = (input: { channel: string; bot?: Bot; name?: string; missing?: string }): NamedPlace => ({
  id: input.channel, kind: 'slack-channel', name: input.name ?? null, missing: input.missing ?? null, entries: [],
  link: input.bot ? link({ bot: input.bot, channel: input.channel }) : 'https://slack.com/app_redirect?channel=' + input.channel,
});
const more = (page: { has_more?: boolean; response_metadata?: { next_cursor?: string } }) => !!(page.has_more || page.response_metadata?.next_cursor);

// Readback and reconciliation must use the same IDs, text, attachment order and ownership.
const threadPosts = (bot: Bot, channel: string, messages: readonly Message[], approved?: string): ThreadPost[] => messages.map(message => {
  const files = postedFiles(message);
  const post = postId({ team: bot.team, channel, message: message.ts });
  return {
    ...(approved === message.ts ? { approvalKey: keyOf({ of: 'slack', id: post + '/approved' }) } : {}),
    post, author: message.user ?? 'bot', text: postedText(message),
    ...(files.length ? { files } : {}),
    url: link({ bot, channel, message: message.ts }), mine: mine({ bot, message }),
  };
});

export class SlackChannelSource implements ICommentSource {
  readonly id = 'slack';
  readonly settings: ReadonlyArray<NamedPlace>;
  // Slack counts characters, not bytes. SlackApi.post enforces that limit.
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  /** Slack has no way to close a thread: a settled one is marked so and stays open for replies. */
  readonly settle = keptOpen.settle;
  private last: ReadonlyArray<Ref> = [];
  private readonly settled = new Set<string>();
  private readonly api: SlackApi;

  constructor(private readonly input: { channels: ReadonlyArray<SlackChannelSettings>; tag: string; api: SlackApi }) {
    this.api = input.api;
    this.settings = input.channels.map(({ channel }) => place({ channel }));
  }

  *newSince(cursor: Option.Option<string>, unanswered: () => ReadonlyArray<Pick<SourceEvent, 'ref'>> = () => [], history?: HistoryWindow, pickup?: Pickup): Effect.fn.Return<Listing, SourceFailure> {
    const bot = yield* this.api.identity();
    const was = Option.isSome(cursor) ? yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value)) : undefined;
    const previous = was?.team === bot.team && was.bot === bot.id ? was.channels : {};
    const focus = pickup?.notice;
    const channels: Record<string, Channel> = focus ? { ...previous } : {};
    const watched: NamedPlace[] = [];
    const events: Listed[] = [];
    const settles: SettleSignal[] = [];
    const observedThreads: ObservedThread[] = [];
    const looking: Ref[] = [];
    const pending = unanswered().flatMap((event) => Option.toArray(Schema.decodeUnknownOption(Ref)(event.ref)))
      .filter((ref) => ref.team === bot.team && ref.bot === bot.id);
    for (const settings of this.input.channels) {
      const { channel } = settings;
      if (focus && (focus.tenant !== bot.team || channel !== focus.resource || !Schema.is(Timestamp)(focus.post) || !Schema.is(Timestamp)(focus.conversation))) continue;
      const before = previous[channel]?.watchId === settings.watchId ? previous[channel] : undefined;
      if (focus && !before) continue;
      const read = yield* Effect.result(Effect.gen(() => this.readChannel({ settings, bot, before, pending, pickup, history })));
      if (Result.isFailure(read)) {
        if (read.failure._tag === 'ServiceUnavailable') return yield* Effect.fail(read.failure);
        if (before) channels[channel] = before;
        watched.push(place({ channel, bot, missing: read.failure.plain }));
        continue;
      }
      const { state, name, found, signals } = read.success;
      channels[channel] = settings.watchId ? { ...state, watchId: settings.watchId } : state;
      watched.push(place({ channel, bot, name }));
      events.push(...found);
      settles.push(...signals);
      observedThreads.push(...read.success.observedThreads);
      looking.push(...state.looking.filter(ref => !focus || ref.message === focus.post));
    }
    this.last = looking;
    if (focus && !watched.length) return { watched, events, settles, notes: [], cursor: Option.getOrThrow(cursor) };
    this.settled.clear();
    return {
      watched, events, settles, observedThreads, cursor: JSON.stringify({ team: bot.team, bot: bot.id, channels } satisfies Cursor),
      notes: [`${watched.filter((p) => !p.missing).length} Slack channels read, ${events.length} new comments and verdicts`],
    };
  }

  private *readChannel(input: {
    settings: SlackChannelSettings; bot: Bot; before: Channel | undefined; pending: ReadonlyArray<Ref>; pickup: Pickup | undefined; history: HistoryWindow | undefined;
  }): Effect.fn.Return<{ state: Channel; name: string; found: Listed[]; signals: SettleSignal[]; observedThreads: ObservedThread[] }, SourceFailure> {
    const { settings, bot } = input;
    const { channel, project } = settings;
    const name = yield* this.api.channel(channel);
    const since = (this.api.now() / 1000).toFixed(6);
    const pickup = input.pickup;
    let page: { messages: readonly Message[]; has_more?: boolean; response_metadata?: { next_cursor?: string } } = pickup ? { messages: [] } : yield* this.api.history({ channel });
    const after = page.messages[0]?.ts ?? input.before?.after ?? '0';
    const before: Channel = input.before ?? { after, since, threads: [], looking: [], inspected: {} };
    const observedThreads: ObservedThread[] = [];
    const known = pickup ? undefined : input.history?.known;
    const observe = (root: string, messages: readonly Message[], approved?: string) => observedThreads.push({
      conversation: conversationOf({ team: bot.team, channel, root }), posts: threadPosts(bot, channel, messages, approved),
    });

    // Reactions and edits need not advance latest_reply. Each scheduled scan covers every
    // page and thread, while a push notice stays scoped to its verified conversation.
    const history = [...page.messages];
    while (more(page)) {
      const latest = page.messages.at(-1)!.ts;
      page = yield* this.api.history({ channel, latest });
      if (page.messages.length && page.messages[0]!.ts >= latest) return yield* Effect.fail(new ServiceUnavailable({
        service: 'Slack', reason: 'Slack history did not advance', plain: 'Slack returned an incomplete channel history',
      }));
      history.push(...page.messages);
    }
    const threads = new Map(before.threads.map((t) => [t.root, t]));
    const inspected = { ...before.inspected };
    const waiting = new Map([...before.looking, ...input.pending].filter((r) => r.channel === channel &&
      r.watchId === settings.watchId && r.generation === settings.generation && r.project === project && !this.settled.has(key(r))).map((r) => [r.message, r]));
    const read = new Map<string, string>();
    for (const m of history.reverse()) {
      const root = m.thread_ts ?? m.ts;
      const tracked = threads.get(root);
      if (tracked) read.set(root, tracked.after);
      else if (m.ts === root && m.ts > before.after && isForTheBot({ message: m, bot, tag: this.input.tag })) read.set(root, '0');
      else if (known && m.ts === root && m.ts > before.since && !m.edited && isForTheBot({ message: m, bot, tag: this.input.tag }) &&
        !known(key({ team: bot.team, channel, message: m.ts }))) read.set(root, before.after);
      else if (m.thread_ts || m.latest_reply || inspected[root]) {
        if (!read.has(root)) read.set(root, inspected[root] ?? before.since);
      } else observe(root, [m]);
    }
    if (pickup) {
      const { notice } = pickup;
      const message = yield* this.api.message({ channel, message: notice.post });
      const root = message.thread_ts ?? message.ts;
      if (message.ts === notice.post && (notice.kind === 'reaction' || root === notice.conversation)) {
        const from = threads.get(root)?.after ?? inspected[root] ?? (root === message.ts ? before.after : before.since);
        const candidate = { message, bot, tag: this.input.tag };
        if (notice.kind === 'comment' && message.ts > from && isForTheBot(candidate) &&
            ordinaryRequest({ text: wordsOf(candidate), tag: this.input.tag }) &&
            (yield* this.api.person(message.user!)) === true) {
          const ref = { channel, project, team: bot.team, bot: bot.id, root, message: message.ts };
          const id = key(ref);
          if (pickup.eligible(id, postId(ref)) && !message.reactions?.some(r => r.name === 'eyes' && r.users.includes(bot.id))) {
            const confirmed = pickup.requested(id, Number(message.ts));
            const shown = yield* Effect.result(Effect.gen(() => this.api.eyes({ ...ref, show: true })));
            if (Result.isSuccess(shown)) confirmed();
          }
        }
        read.set(root, from);
      }
    } else for (const t of before.threads) read.set(t.root, t.after);
    const found: Listed[] = [];
    const signals: SettleSignal[] = [];
    for (const [root, from] of read) {
      const previous = threads.get(root);
      const result = yield* Effect.result(Effect.gen(() => this.api.thread({ channel, root })));
      threads.delete(root);
      if (Result.isFailure(result)) {
        if (result.failure._tag === 'Refused' && result.failure.status === 404) continue;
        return yield* Effect.fail(result.failure);
      }
      const last = result.success.at(-1)!.ts;
      // The initial listing observes history without replaying old mentions or approvals.
      const boundary = known && from > before.since ? before.since : from;
      if (!input.before || (!previous && last <= boundary)) {
        observe(root, result.success);
        continue;
      }
      // A Slack app can have a user ID. Verify authors before treating their words as orders or verdicts.
      const messages: Message[] = [];
      for (const message of result.success) {
        if (mine({ message, bot }) || (humanMessage(message) && (yield* this.api.person(message.user!)) === true)) messages.push(message);
      }
      const { start, posts, requesters, latestPlan } = conversation({
        messages, bot, watch: settings, tag: this.input.tag, start: Option.fromNullishOr(previous?.start),
        after: boundary, previous,
      });
      if (Option.isNone(start)) { observe(root, result.success); inspected[root] = last; continue; }
      delete inspected[root];
      let decided = previous?.decided;
      const plan = newestPlan(posts);
      const requester = plan && requesters.get(plan);
      const tag = this.input.tag;
      let reactionVerdict = previous?.reaction;
      let readings = readConversation({ posts, tag });
      // A typed decision takes precedence in the same read. Give feedback and settlement the same reaction as the verdict.
      const typed = readings.find(r => r.kind === 'reply verdict' && r.plan === plan);
      let approvalConfirmed = typed?.kind === 'reply verdict' && typed.verdict === 'approved';
      if (plan && requester && !typed && (plan.ts !== decided || previous?.reaction !== 'rejected')) {
        const reactions = yield* this.verdictReactions({ channel, plan, bot, requester });
        approvalConfirmed = reactions.some(r => verdictOfEmoji(r.emoji) === 'approved');
        if (plan.ts !== decided && reactions.length) {
          const index = posts.findIndex(s => s.post === plan);
          posts[index] = { ...posts[index]!, reactions };
          readings = readConversation({ posts, tag });
        }
      }
      observe(root, result.success, plan && requester && approvalConfirmed && plan.ts >= start.value ? plan.ts : undefined);
      const unanswered = known && unansweredOrders(posts, tag);
      for (const reading of readings) {
        const reaction = reading.kind === 'reaction verdict';
        const message = reaction ? reading.plan : reading.post;
        if (!reaction && message.ts <= from) {
          // Surface a visible receipt again even if a prior scan cleared it. Find
          // chooses whether it should still be there from the current request state.
          if (known && reading.kind === 'comment' && message.reactions?.some(r => r.name === 'eyes' && r.users.includes(bot.id))) {
            waiting.set(message.ts, { team: bot.team, bot: bot.id, project, channel, root, message: message.ts,
              ...(settings.watchId ? { watchId: settings.watchId } : {}), ...(settings.generation ? { generation: settings.generation } : {}) });
          }
          if (!known || !unanswered?.has(message) || message.ts <= before.since || message.edited ||
              known(key({ team: bot.team, channel, message: message.ts }))) continue;
        }
        if (reading.kind !== 'comment') {
          if (!requesters.has(reading.plan) || reading.plan.ts < start.value || reading.plan.ts === previous?.decided) continue;
          if (reading.plan === plan) {
            decided = reading.plan.ts;
            reactionVerdict = reaction ? reading.verdict : undefined;
          }
        }
        // A typed approval and a reaction on the same plan must produce one worker assignment.
        const approved = reading.kind !== 'comment' && reading.verdict === 'approved';
        const ref = { team: bot.team, bot: bot.id, project, channel, root, message: approved ? reading.plan.ts : message.ts,
          ...(settings.watchId ? { watchId: settings.watchId } : {}), ...(settings.generation ? { generation: settings.generation } : {}),
          ...(reading.kind === 'reply verdict' && !approved ? { plan: reading.plan.ts } : {}),
          ...(approved ? { approved: keyOf({ of: 'slack-plan', id: postedText(reading.plan) }) } : {}) };
        const post = postId(ref) + (approved || reaction ? '/' + reading.verdict : '');
        const until = reaction ? posts.length : posts.findIndex((s) => s.post === message) + 1;
        const event: SourceEvent = {
          key: keyOf({ of: this.id, id: post }), post, ref: JSON.stringify(ref), title: name,
          target: { kind: 'project', id: project }, url: link({ bot, channel, message: ref.message }),
          kind: reading.kind === 'comment' ? 'comment' : VERDICT_KIND[reading.verdict],
          text: reading.kind === 'comment' ? posts[until - 1]!.text : postedText(reading.plan),
          where: null, opening: null, acknowledgementLine: null,
          conversation: posts.slice(Math.max(0, until - 10), until).map((s) => ({ author: s.role === 'agent' ? 'agent' : s.post.user!, text: s.text })),
          ...(reading.kind === 'comment' ? feedbackFields({
            words: posts[until - 1]!.text, tag,
            pendingPlan: Option.map(Option.filter(reading.pendingPlan, p => requesters.has(p) && p.ts !== previous?.decided), postedText),
          }) : {}),
        };
        found.push({ before: false, event, conversation: conversationOf({ team: bot.team, channel, root }) });
        if (reading.kind === 'comment') waiting.set(message.ts, ref);
      }
      const settled = yield* this.settleSignals({ settings, bot, root, start: start.value, posts, previous });
      signals.push(...settled.signals);
      threads.set(root, {
        root, after: last > from ? last : from, start: start.value, ...(latestPlan ? { latestPlan } : {}),
        ...(decided ? { decided } : {}), ...(reactionVerdict ? { reaction: reactionVerdict } : {}), ...settled.kept,
      });
    }
    return { name, found, signals, observedThreads, state: {
      after: after > before.after ? after : before.after, since: before.since,
      threads: [...threads.values()], looking: [...waiting.values()], inspected,
    } };
  }

  /**
   * What settles a thread after the agent's latest Done, whoever gives it: a `clanker COMPLETE` after it, or a fresh ✅, on the
   * Done or on the request that started the thread. Slack dates no reaction, so a ✅ on that request counts only if it was not
   * there when the watch first saw the Done.
   */
  private *settleSignals(input: {
    settings: SlackChannelSettings; bot: Bot; root: string; start: string; posts: ReadonlyArray<Said<Message>>; previous: Thread | undefined;
  }): Effect.fn.Return<{ signals: SettleSignal[]; kept: Pick<Thread, 'done' | 'checkedBefore'> }, SourceFailure> {
    const { settings, bot, root, start, posts, previous } = input;
    const { channel, project } = settings;
    const settlement = readSettlement({ posts, tag: this.input.tag });
    if (settlement === null) return { signals: [], kept: {} };
    const done = settlement.done;
    const original = posts.find((s) => s.post.ts === start)?.post ?? posts[0]!.post;
    const checks = (message: string) => Effect.map(Effect.gen(() => this.api.reactions({ channel, message })),
      (reactions) => reactions.filter((r) => r.name === 'white_check_mark').flatMap((r) => r.users.filter((u) => u !== bot.id)));
    const onDone = yield* checks(done.ts);
    const onOriginal = original.ts === done.ts ? [] : yield* checks(original.ts);
    const checkedBefore = previous?.done === done.ts ? previous.checkedBefore ?? [] : onOriginal;
    const ref = { team: bot.team, bot: bot.id, project, channel, root, message: done.ts,
      ...(settings.watchId ? { watchId: settings.watchId } : {}), ...(settings.generation ? { generation: settings.generation } : {}) } satisfies Ref;
    const signal = (given: { id: string; said: string }): SettleSignal => ({
      key: keyOf({ of: this.id, id: `settle/${bot.team}/${channel}/${given.id}` }), discussion: `${conversationOf({ team: bot.team, channel, root })}/${done.ts}`,
      conversation: conversationOf({ team: bot.team, channel, root }), ref: JSON.stringify(ref), target: { kind: 'project', id: project },
      url: link({ bot, channel, message: done.ts }), said: given.said, open: settlement.open,
    });
    return {
      signals: [
        ...onDone.map((user) => signal({ id: `${done.ts}/${user}`, said: '✅ on the Done' })),
        ...onOriginal.filter((user) => !checkedBefore.includes(user)).map((user) => signal({ id: `${original.ts}/${user}`, said: '✅ on the first post' })),
        ...settlement.commands.map((message) => signal({ id: message.ts, said: `${this.input.tag} COMPLETE after the Done` })),
      ],
      kept: { done: done.ts, checkedBefore },
    };
  }

  private *verdictReactions(input: { channel: string; plan: Message; bot: Bot; requester: string }): Effect.fn.Return<Reaction[], SourceFailure> {
    const reactions: Reaction[] = [];
    let missingReactor = false;
    for (const r of yield* this.api.reactions({ channel: input.channel, message: input.plan.ts })) {
      const emoji = emojiOf(r.name);
      if (!emoji) continue;
      if (verdictOfEmoji(emoji) === 'approved') {
        if (r.users.includes(input.requester)) reactions.push({ emoji, byBot: false });
        continue;
      }
      for (const user of r.users) {
        if (user === input.bot.id) continue;
        const person = yield* this.api.person(user);
        if (person === 'unknown') missingReactor = true;
        if (person === true) {
          // As on Discord, one human rejection vetoes simultaneous likes in either order.
          return [{ emoji, byBot: false }];
        }
      }
      // Slack can omit users. Don't approve while an opposing reaction is unattributed.
      if (r.count !== undefined && r.count > r.users.length) missingReactor = true;
    }
    return missingReactor ? [] : reactions;
  }

  *clearReceived(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<void, SourceFailure> {
    const { ref } = yield* this.where(event);
    yield* this.api.eyes({ ...ref, show: false });
  }

  *showReceived({ desired, requested }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, import('../../store/interface').WatchStoreError> {
    const failed: string[] = [];
    let changed = 0;
    const api = this.api;
    for (const ref of this.last) {
      const id = key(ref);
      const state = desired(id);
      if (state === 'ignore') continue;
      const show = state === 'show';
      const done = yield* Effect.result(Effect.gen(function* () {
        const bot = yield* api.identity();
        // reactions.get always includes the account making the request when that account reacted.
        const shown = (yield* api.reactions(ref)).some((r) => r.name === 'eyes' && r.users.includes(bot.id));
        if (show === shown) return;
        const confirm = show ? requested() : undefined;
        yield* api.eyes({ ...ref, show });
        return { confirm };
      }));
      if (Result.isFailure(done)) {
        if (done.failure._tag === 'Refused' && done.failure.status === 404) this.settled.add(id);
        else failed.push('👀: ' + done.failure.plain);
      } else {
        if (done.success) {
          changed++;
          if (done.success.confirm) yield* done.success.confirm(id, Number(ref.message));
        }
        if (!show) this.settled.add(id);
      }
    }
    return { changed, failed };
  }

  private *where(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<{ bot: Bot; ref: Ref }, SourceFailure> {
    const changed = new Refused({ service: 'Slack', status: null, reason: 'Slack watch changed', plain: 'this bot no longer watches this channel' });
    const ref = yield* Effect.mapError(Schema.decodeUnknownEffect(Ref)(event.ref), () => changed);
    if (!this.input.channels.some((c) => c.channel === ref.channel && c.project === ref.project &&
        c.watchId === ref.watchId && c.generation === ref.generation)) return yield* Effect.fail(changed);
    const bot = yield* this.api.identity();
    if (ref.team !== bot.team || ref.bot !== bot.id) return yield* Effect.fail(changed);
    return { bot, ref };
  }

  *authorize(event: Pick<SourceEvent, 'ref' | 'target' | 'kind'>): Effect.fn.Return<void, SourceFailure> {
    const { bot, ref } = yield* this.where(event);
    const changed = new Refused({ service: 'Slack', status: null, reason: 'Slack approval changed', plain: 'this Slack approval is no longer valid' });
    if (event.target.kind !== 'project' || event.target.id !== ref.project || (event.kind === 'plan approved' && !ref.approved)) {
      return yield* Effect.fail(changed);
    }
    yield* this.api.channel(ref.channel);
    if (event.kind !== 'plan approved') return;
    // Recheck the approved post and the request it answered, even if the vote itself has since been removed.
    const plan = yield* this.api.message(ref);
    const request = planRequest(plan, ref);
    if (!request || plan.ts !== ref.message || plan.thread_ts !== ref.root || !mine({ message: plan, bot }) ||
        ref.approved !== keyOf({ of: 'slack-plan', id: postedText(plan) })) return yield* Effect.fail(changed);
    const message = yield* this.api.message({ channel: ref.channel, message: request });
    if (message.ts !== request || (message.thread_ts ?? message.ts) !== ref.root || !requestPredatesPlan(message, plan) ||
        !isForTheBot({ message, bot, tag: this.input.tag })) {
      return yield* Effect.fail(changed);
    }
  }

  *thread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const { bot, ref } = yield* this.where(event);
    const messages = yield* this.api.thread(ref);
    if (!messages.some((m) => m.ts === ref.message)) return yield* Effect.fail(new Refused({
      service: 'Slack', status: 404, reason: 'message deleted', plain: 'the Slack message is gone',
    }));
    return threadPosts(bot, ref.channel, messages.filter(message => message.ts >= ref.message));
  }

  *images(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ref } = yield* this.where(event);
    return this.api.images(ref.channel);
  }

  *reply(event: Pick<SourceEvent, 'ref'>, text: string, images?: ReadonlyArray<UploadedImage>): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { bot, ref } = yield* this.where(event);
    const message = yield* this.api.post({ channel: ref.channel, root: ref.root, text, ...(images ? { images } : {}),
      ...(isPlan(text) ? { planId: planBlockId({ ...ref, request: ref.message, text }) } : {}) });
    return { post: postId({ ...ref, message }), author: bot.name, text, mine: true, url: link({ bot, channel: ref.channel, message }) };
  }

  *removeNotices(): Effect.fn.Return<Removed> { return { removed: 0, failed: [] }; }
}
