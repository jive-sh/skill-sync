/** Discord's message cursor advances only for new messages. Likes can arrive on any earlier bot message. */
import { Array as EffectArray, Option, Schema, type Effect } from 'effect';
import { verdictOfEmoji } from '../../verdicts';
import type { SourceFailure } from '../interface';
import { compareSnowflakes, PAGE, type DiscordApi, type Message, type User } from '../../../discord/api';
import { isWritten } from './messages';

const recordGet = <V>(record: Readonly<Record<string, V>>, key: string): Option.Option<V> => Option.fromUndefinedOr(record[key]);

const History = Schema.Struct({
  parent: Schema.String,
  /** The next older page to revisit, independently of the most recent page. */
  before: Schema.optionalKey(Schema.String),
  /** Likes further back have never been observed. Discord gives no time for a reaction. */
  baselineBefore: Schema.optionalKey(Schema.String),
});
export const ReactionCursor = Schema.Struct({
  bot: Schema.String,
  history: Schema.Record(Schema.String, History),
  seen: Schema.Array(Schema.String),
});
type ReactionCursor = typeof ReactionCursor.Type;

export interface HumanReaction {
  readonly user: User;
  readonly emoji: string;
  readonly message: Message;
  readonly parent: string;
}

interface Target {
  readonly message: Message;
  readonly parent: string;
  readonly baseline: boolean;
}

/** One listing. Its progress and the events become durable in the same store transaction. */
export class DiscordReactions {
  private readonly history: Record<string, typeof History.Type>;
  private readonly seen: Set<string>;
  private readonly targets = new Map<string, Target>();

  constructor(private readonly api: DiscordApi, private readonly bot: string, maybePrevious: Option.Option<ReactionCursor> = Option.none()) {
    this.history = Option.getOrElse(
      Option.map(Option.filter(maybePrevious, (previous) => previous.bot === bot), (previous) => ({ ...previous.history })),
      (): Record<string, typeof History.Type> => ({}),
    );
    this.seen = new Set(Option.getOrElse(Option.map(maybePrevious, (previous) => previous.seen), (): ReadonlyArray<string> => []));
  }

  cursor(watched: ReadonlySet<string>): ReactionCursor {
    const history = Object.fromEntries(Object.entries(this.history).filter(([, page]) => watched.has(page.parent)));
    return { bot: this.bot, history, seen: [...this.seen] };
  }

  /** Read new messages immediately. Revisit the last page and rotate through older pages without a history cutoff. */
  *read(input: { readonly channel: string; readonly parent: string; readonly through: string; readonly newer: ReadonlyArray<Message> }): Effect.fn.Return<void, SourceFailure> {
    const { channel, parent, through, newer } = input;
    const maybePrevious = recordGet(this.history, channel);
    const end = String(BigInt(through) + 1n);
    const maybeBaseline = Option.match(maybePrevious, {
      onNone: () => Option.some(end),
      onSome: (previous) => Option.fromUndefinedOr(previous.baselineBefore),
    });
    const recent = through === '0' ? [] : yield* this.api.messagesBefore({ channel, before: end, limit: PAGE });
    const maybeBefore = Option.orElse(
      Option.flatMap(maybePrevious, (previous) => Option.fromUndefinedOr(previous.before)),
      () => Option.map(Option.filter(EffectArray.head(recent), () => recent.length === PAGE), (first) => first.id),
    );
    const older = Option.isSome(maybeBefore) ? yield* this.api.messagesBefore({ channel, before: maybeBefore.value, limit: PAGE }) : [];
    const maybeNext = Option.map(Option.filter(EffectArray.head(older), () => older.length === PAGE), (first) => first.id);
    this.history[channel] = Option.match(maybeNext, {
      onNone: () => ({ parent }),
      onSome: (next) => ({ parent, before: next, ...(Option.isSome(maybeBaseline) ? { baselineBefore: next } : {}) }),
    });
    for (const message of [...older, ...recent, ...newer]) {
      if (message.author.id !== this.bot || !isWritten(message)) continue;
      const hasVerdict = Option.exists(Option.fromUndefinedOr(message.reactions), (reactions) =>
        reactions.some((r) => Option.exists(Option.fromNullOr(r.emoji.name), (name) => Option.isSome(Option.fromNullOr(verdictOfEmoji(name))))),
      );
      if (!hasVerdict) continue;
      this.targets.set(message.id, {
        message, parent,
        baseline: Option.exists(maybeBaseline, (baseline) => compareSnowflakes(message.id, baseline) < 0),
      });
    }
  }

  /** A new reaction can be on a bot post outside both history pages. Never bypass the first-watch baseline. */
  *changed(input: { channel: string; parent: string; message: string }): Effect.fn.Return<void, SourceFailure> {
    const maybePrevious = recordGet(this.history, input.channel);
    if (Option.isNone(maybePrevious) || maybePrevious.value.parent !== input.parent || this.targets.has(input.message)) return;
    const found = yield* this.api.message(input);
    if (Option.isNone(found)) return;
    const message = found.value;
    if (message.author.id !== this.bot || !isWritten(message) || message.channel_id !== input.channel || message.id !== input.message) return;
    this.targets.set(message.id, {
      message, parent: input.parent,
      baseline: Option.exists(Option.fromUndefinedOr(maybePrevious.value.baselineBefore), (baseline) => compareSnowflakes(message.id, baseline) < 0),
    });
  }

  /** Open plans have always been watched, including during an upgrade. One approval consumes one like. */
  *onPlan(input: { readonly message: Message; readonly parent: string }): Effect.fn.Return<ReadonlyArray<HumanReaction>, SourceFailure> {
    this.targets.delete(input.message.id);
    return yield* this.people({ ...input, baseline: false, plan: true });
  }

  /** Each person who decided this plan has already been heard on all its linked messages. */
  decided(input: { readonly messages: ReadonlyArray<string>; readonly people: ReadonlySet<string> }): void {
    for (const message of input.messages) for (const person of input.people) this.seen.add(`${message}/${person}`);
  }

  *remaining(updates: ReadonlySet<string>): Effect.fn.Return<ReadonlyArray<HumanReaction>, SourceFailure> {
    const likes: HumanReaction[] = [];
    for (const target of this.targets.values()) {
      const plan = updates.has(target.message.id);
      likes.push(...(yield* this.people({ ...target, plan })));
    }
    return likes;
  }

  private *people(target: Target & { readonly plan: boolean }): Effect.fn.Return<ReadonlyArray<HumanReaction>, SourceFailure> {
    const { message, parent, baseline } = target;
    const result: HumanReaction[] = [];
    const maybeReactions = Option.fromUndefinedOr(message.reactions);
    if (Option.isNone(maybeReactions)) return result;
    for (const r of maybeReactions.value) {
      const maybeEmoji = Option.fromNullOr(r.emoji.name);
      if (Option.isNone(maybeEmoji) || Option.isSome(Option.fromNullishOr(r.emoji.id))) continue;
      const emoji = maybeEmoji.value;
      const maybeVerdict = Option.fromNullOr(verdictOfEmoji(emoji));
      if (Option.isNone(maybeVerdict) || (!target.plan && maybeVerdict.value === 'rejected')) continue;
      const types = Option.exists(Option.fromUndefinedOr(r.count_details), (details) => details.burst > 0) ? [false, true] : [false];
      for (const burst of types) {
        for (const user of yield* this.api.reactors({ channel: message.channel_id, message: message.id, emoji, burst })) {
          if (user.bot === true || user.id === this.bot) continue;
          if (maybeVerdict.value === 'approved') {
            // A person removing or changing the skin tone of their thumb hasn't given a new instruction.
            const key = `${message.id}/${user.id}`;
            if (this.seen.has(key)) continue;
            this.seen.add(key);
            if (baseline) continue;
          }
          result.push({ message, parent, emoji, user });
        }
      }
    }
    return result;
  }
}
