/** Discord's message cursor advances only for new messages. Likes can arrive on any earlier bot message. */
import { Schema, type Effect } from 'effect';
import { verdictOfEmoji } from '../../verdicts';
import type { SourceFailure } from '../interface';
import { compareSnowflakes, PAGE, type DiscordApi, type Message, type User } from '../../../discord/api';
import { isWritten } from './messages';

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

  constructor(private readonly api: DiscordApi, private readonly bot: string, previous?: ReactionCursor) {
    this.history = previous?.bot === bot ? { ...previous.history } : {};
    this.seen = new Set(previous?.seen);
  }

  cursor(watched: ReadonlySet<string>): ReactionCursor {
    const history = Object.fromEntries(Object.entries(this.history).filter(([, page]) => watched.has(page.parent)));
    return { bot: this.bot, history, seen: [...this.seen] };
  }

  /** Read new messages immediately. Revisit the last page and rotate through older pages without a history cutoff. */
  *read(input: { readonly channel: string; readonly parent: string; readonly through: string; readonly newer: ReadonlyArray<Message> }): Effect.fn.Return<void, SourceFailure> {
    const { channel, parent, through, newer } = input;
    const previous = this.history[channel];
    const end = String(BigInt(through) + 1n);
    const baseline = previous === undefined ? end : previous.baselineBefore;
    const recent = through === '0' ? [] : yield* this.api.messagesBefore({ channel, before: end, limit: PAGE });
    const before = previous?.before ?? (recent.length === PAGE ? recent[0]!.id : undefined);
    const older = before === undefined ? [] : yield* this.api.messagesBefore({ channel, before, limit: PAGE });
    const next = older.length === PAGE ? older[0]!.id : undefined;
    this.history[channel] = next === undefined ? { parent } : { parent, before: next, ...(baseline === undefined ? {} : { baselineBefore: next }) };
    for (const message of [...older, ...recent, ...newer]) {
      if (message.author.id !== this.bot || !isWritten(message)) continue;
      if (!message.reactions?.some((r) => r.emoji.name !== null && verdictOfEmoji(r.emoji.name) !== null)) continue;
      this.targets.set(message.id, { message, parent, baseline: baseline !== undefined && compareSnowflakes(message.id, baseline) < 0 });
    }
  }

  /** A new reaction can be on a bot post outside both history pages. Never bypass the first-watch baseline. */
  *changed(input: { channel: string; parent: string; message: string }): Effect.fn.Return<void, SourceFailure> {
    const previous = this.history[input.channel];
    if (!previous || previous.parent !== input.parent || this.targets.has(input.message)) return;
    const found = yield* this.api.message(input);
    if (found._tag === 'None') return;
    const message = found.value;
    if (message.author.id !== this.bot || !isWritten(message) || message.channel_id !== input.channel || message.id !== input.message) return;
    this.targets.set(message.id, { message, parent: input.parent,
      baseline: previous.baselineBefore !== undefined && compareSnowflakes(message.id, previous.baselineBefore) < 0 });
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
    for (const r of message.reactions ?? []) {
      const emoji = r.emoji.name;
      if (emoji === null || r.emoji.id != null) continue;
      const verdict = verdictOfEmoji(emoji);
      if (verdict === null || (!target.plan && verdict === 'rejected')) continue;
      const types = (r.count_details?.burst ?? 0) > 0 ? [false, true] : [false];
      for (const burst of types) {
        for (const user of yield* this.api.reactors({ channel: message.channel_id, message: message.id, emoji, burst })) {
          if (user.bot === true || user.id === this.bot) continue;
          if (verdict === 'approved') {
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
