/**
 * DISCORD MESSAGES AS THE WATCH READS THEM. A message is for the agent only where a person says so in it: it mentions the bot,
 * an @mention or a reply that pings it, which Discord lists in the message's `mentions`, or its words tag the agent or start
 * with a command (`protocol.ts`). That holds in a watched channel and in a thread the bot started alike: any other message
 * there is people talking to each other. A bot's message never is, so no bot, this one included, can set off a reply. Without
 * the Message Content intent Discord gives a bot the words only of a message that mentions it or is its own, so a tag or a
 * command typed without a mention can't be read then. The bot's replies are split to Discord's length, the first part
 * starting with 🤖:, and read back as one post. All pure.
 */
import { Array as EffectArray, Option } from 'effect';
import { AGENT_PREFIX, isForTheAgent, RESOLVING } from '../../protocol';
import type { BaseMessage } from '../../../discord/api';

/** A message someone wrote, and a reply to one; every other type is a notice Discord writes (a join, a pin, a thread started). */
const WRITTEN = new Set([0, 19]);
/** Discord's notice in a channel that a thread was started on a message there. */
export const THREAD_CREATED = 18;

/** The notices about settling a thread before 0.33.0, which opened without 🤖:. */
const EARLIER_NOTICES = new Set([RESOLVING, ...['Manage Threads', 'Manage Messages', 'Manage Threads and Manage Messages'].map((permissions) => `Marked as done. I need ${permissions} in this channel to remove the conversation.`)]);
export const isEarlierNotice = (text: string): boolean => EARLIER_NOTICES.has(text);
/** Whether a message says its thread is being resolved, as it is written now or as an earlier release wrote it. */
export const saysResolving = (text: string): boolean => text === RESOLVING || text === `${AGENT_PREFIX} ${RESOLVING}`;

export const isWritten = (message: BaseMessage): boolean => WRITTEN.has(message.type);
const mentionsBot = (input: { readonly message: BaseMessage; readonly bot: string }): boolean => input.message.mentions.some((u) => u.id === input.bot);

/** Whether a person, not a bot, wrote a message. */
export const isPersons = (message: BaseMessage): boolean => message.author.bot !== true && isWritten(message);

/**
 * Whether a message, in a watched channel or in one of the bot's threads, is for the agent: someone, not a bot, wrote it, and
 * it mentions the bot or its words are for the agent, the bot's mention shown as the tag.
 */
export const isComment = (input: { readonly message: BaseMessage; readonly bot: string; readonly tag: string }): boolean =>
  isPersons(input.message) && (mentionsBot(input) || isForTheAgent({ text: textOf(input), tag: input.tag }));

/** Whether Discord gave the bot a person's words: it may read them all, or this message mentions it. */
export const isReadable = (input: { readonly message: BaseMessage; readonly bot: string }): boolean => input.message.content !== '' || mentionsBot(input);

/** A message's words with each mention as a name: the bot's as `@<tag>`, as the protocol reads it, anyone else's by their name. */
export const textOf = (input: { readonly message: BaseMessage; readonly bot: string; readonly tag: string }): string =>
  input.message.content.replace(/<@!?(\d+)>/g, (whole, id: string) => {
    if (id === input.bot) return `@${input.tag}`;
    return Option.match(EffectArray.findFirst(input.message.mentions, (u) => u.id === id), {
      onNone: () => whole,
      onSome: (user) => `@${nameOf(user)}`,
    });
  });

/** What Discord shows for an account. */
export const nameOf = (user: BaseMessage['author']): string => Option.getOrElse(Option.fromNullishOr(user.global_name), () => user.username);

/** One post of a conversation: a person's message, or a reply of the bot's with every message it was split into. */
export interface ConversationPost {
  readonly first: BaseMessage;
  readonly parts: ReadonlyArray<BaseMessage>;
  readonly byBot: boolean;
}

/**
 * Written messages, oldest first, as posts: a bot's message that starts with 🤖:, or follows no post of its, starts a reply,
 * and each of its messages right after that doesn't is that reply's next part. Notices Discord writes are left out, the ones
 * it writes in the bot's name in a thread included.
 */
export const postsOf = (input: { readonly messages: ReadonlyArray<BaseMessage>; readonly bot: string }): ReadonlyArray<ConversationPost> => {
  const posts: Array<{ readonly first: BaseMessage; readonly parts: BaseMessage[]; readonly byBot: boolean }> = [];
  for (const m of input.messages.filter(isWritten)) {
    const byBot = m.author.id === input.bot;
    if (byBot && isEarlierNotice(m.content)) continue;
    const maybeLast = EffectArray.last(posts);
    if (byBot && Option.isSome(maybeLast) && maybeLast.value.byBot && !m.content.trimStart().startsWith(AGENT_PREFIX)) maybeLast.value.parts.push(m);
    else posts.push({ first: m, parts: [m], byBot });
  }
  return posts;
};

/** A reply of the bot's as one text, every part of it. */
export const wordsOf = (post: ConversationPost): string => post.parts.map((m) => m.content).join('\n');

/** One reply of the bot's as it posted it: its first message, and its words with every part. */
export interface BotPost {
  readonly first: string;
  readonly text: string;
  readonly parts: ReadonlyArray<BaseMessage>;
}

/** The bot's replies among messages, oldest first. */
export const botPosts = (input: { readonly messages: ReadonlyArray<BaseMessage>; readonly bot: string }): ReadonlyArray<BotPost> =>
  postsOf(input).filter((p) => p.byBot).map((p) => ({ first: p.first.id, text: wordsOf(p), parts: p.parts }));

/** The bot's Discord replies to a message, from its messages after it, oldest first, every part of one as one reply. */
export const botReplies = (input: { readonly messages: ReadonlyArray<BaseMessage>; readonly to: string; readonly bot: string }): ReadonlyArray<BotPost> =>
  botPosts({
    messages: input.messages.filter((m) =>
      m.author.id === input.bot &&
      Option.contains(Option.flatMap(Option.fromUndefinedOr(m.message_reference), (ref) => Option.fromUndefinedOr(ref.message_id)), input.to),
    ),
    bot: input.bot,
  });
