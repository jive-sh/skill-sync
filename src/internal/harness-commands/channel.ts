/** ONE HARNESS CHANNEL AS IT IS POLLED: which commands in it still wait for their results. */
import { Array as EffectArray, Effect, Option } from 'effect';
import type { Harnesses } from '../harnesses';
import type { SourceFailure } from '../service-failures';
import { authoredBy, type Message, type SlackApi } from '../slack/api';
import type { Channels } from './channels';
import { commandIn, commandText } from './syntax';
import { resultOf, type CommandPost } from './workflow';

const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));

/**
 * How long a message is still looked for, in seconds: Slack can show one in the channel before its thread has it, and an agent
 * can edit its message into a command.
 */
const REREAD_SECONDS = 60;

/** A channel with the agents that take requests in it, and the threads the settings fix for them. */
export interface HarnessChannel {
  readonly channel: string;
  readonly botUsers: ReadonlyArray<string>;
  readonly threads: ReadonlyArray<string>;
}

/** The channels of the Slack harnesses, each once: several harnesses can share one. */
export const harnessChannels = (harnesses: Harnesses): ReadonlyArray<HarnessChannel> => {
  const slack = Object.values(harnesses).filter((harness) => harness.kind === 'slack');
  return [...new Set(slack.map(({ channel }) => channel))].map((channel) => {
    const here = slack.filter((harness) => harness.channel === channel);
    return {
      channel,
      botUsers: [...new Set(here.map(({ botUser }) => botUser))],
      threads: [...new Set(here.flatMap(({ threadTs }) => Option.toArray(Option.fromUndefinedOr(threadTs))))],
    };
  });
};

/** Before every message, as Slack writes a time. */
const START = '0.000000';
const newest = (times: ReadonlyArray<string>): string => times.reduce((latest, time) => (time > latest ? time : latest), START);
const isRoot = ({ ts, thread_ts }: Message): boolean =>
  Option.match(Option.fromUndefinedOr(thread_ts), { onNone: () => true, onSome: (threadTs) => threadTs === ts });
const lastActive = ({ ts, latest_reply }: Message): string => Option.getOrElse(Option.fromUndefinedOr(latest_reply), () => ts);
const timesIn = (threads: ReadonlyArray<{ readonly messages: ReadonlyArray<Message> }>) => threads.flatMap(({ messages }) => messages.map(({ ts }) => ts));

export class PolledChannel {
  /** Each thread's newest message as it was last seen, and since when it has been the newest, in milliseconds. */
  private threads = new Map<string, { readonly latest: string; readonly since: number }>();

  /** What the record holds now, so a poll that found nothing new writes nothing. */
  private recorded: Option.Option<string> = Option.none();

  private agents: Option.Option<ReadonlyArray<{ readonly id: string; readonly botId?: string }>> = Option.none();

  constructor(private readonly deps: { readonly api: SlackApi; readonly channels: Channels; readonly at: HarnessChannel }) {}

  /**
   * The commands with no result yet, oldest first, and the time before which none is left once these have theirs. Nothing said
   * in the channel before its first read is a command to this machine.
   */
  *unanswered(): Effect.fn.Return<{ readonly commands: ReadonlyArray<CommandPost>; readonly answeredTo: string }, SourceFailure | string> {
    const { api, channels, at: { channel, botUsers, threads: fixed } } = this.deps;
    const maybeAnsweredTo = yield* channels.answeredTo(channel);
    const roots = (yield* api.history({ channel })).messages.filter(isRoot);
    const unlisted = fixed.filter((root) => !roots.some(({ ts }) => ts === root));
    const threadsAfter = (threads: ReadonlyArray<string>, after: string) => Effect.forEach(threads, (root) =>
      Effect.map(Effect.gen(() => api.thread({ channel, root, after })), (messages) => ({ root, messages })));
    if (Option.isNone(maybeAnsweredTo)) {
      const listedTo = newest(roots.map(lastActive));
      return { commands: [], answeredTo: newest([listedTo, ...timesIn(yield* threadsAfter(unlisted, listedTo))]) };
    }
    const after = maybeAnsweredTo.value;
    this.recorded = Option.some(after);
    const active = roots.filter((root) => lastActive(root) > after);
    const toRead = active.filter((root) => !this.isQuiet(root));
    const read = [
      ...toRead.filter(({ latest_reply }) => Option.isNone(Option.fromUndefinedOr(latest_reply))).map((root) => ({ root: root.ts, messages: [root] })),
      ...yield* threadsAfter([...unlisted, ...toRead.filter(({ latest_reply }) => Option.isSome(Option.fromUndefinedOr(latest_reply))).map(({ ts }) => ts)], after),
    ];
    this.threads = new Map(active.map((root) => [root.ts, this.seen(root)]));

    const agents = Option.isSome(this.agents)
      ? this.agents.value
      : yield* Effect.forEach(botUsers, (user) => Effect.gen(() => api.botUser(user)));
    if (Option.isNone(this.agents)) this.agents = Option.some(agents);
    const commands: CommandPost[] = [];
    for (const { root, messages } of read) {
      for (const message of messages) {
        const maybeAgent = EffectArray.findFirst(agents, (bot) => authoredBy(message, bot));
        if (message.ts <= after || Option.isNone(maybeAgent)) continue;
        const command = { channel, root, ts: message.ts, botUser: maybeAgent.value.id, text: commandText(message) };
        if (Option.isSome(commandIn(command.text)) && !(yield* api.hasPost({ messages, ...resultOf(command) }))) commands.push(command);
      }
    }
    const seenTo = newest([...active.map(lastActive), ...timesIn(read)]);
    return {
      commands: commands.sort((a, b) => (a.ts < b.ts ? -1 : 1)),
      answeredTo: newest([after, (Number(seenTo) - REREAD_SECONDS).toFixed(6)]),
    };
  }

  /** Every command up to a time has its result. */
  answered(to: string): Effect.Effect<unknown, string> {
    const { channels, at: { channel } } = this.deps;
    return Option.contains(this.recorded, to) ? Effect.void : channels.recordAnswered({ channel, to });
  }

  /** Has every active thread read again, as after a command that could not be answered. */
  readAgain(): void {
    this.threads.clear();
  }

  private seen(root: Message) {
    const latest = lastActive(root);
    return Option.getOrElse(
      Option.filter(mapGet(this.threads, root.ts), (last) => last.latest === latest),
      () => ({ latest, since: this.deps.api.now() }),
    );
  }

  /** Whether nothing was said in a thread for so long that another read of it finds nothing new. */
  private isQuiet(root: Message): boolean {
    const latest = lastActive(root);
    return Option.exists(
      mapGet(this.threads, root.ts),
      (last) => last.latest === latest && this.deps.api.now() - last.since >= REREAD_SECONDS * 1000,
    );
  }
}
