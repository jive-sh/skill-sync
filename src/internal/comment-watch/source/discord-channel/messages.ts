/**
 * DISCORD MESSAGES AS THE WATCH READS THEM. A message is for the agent only where a person says so in it: it mentions the bot,
 * an @mention or a reply that pings it, which Discord lists in the message's `mentions`, or its words tag the agent or start
 * with a command (`protocol.ts`). That holds in a watched channel and in a thread the bot started alike: any other message
 * there is people talking to each other. A bot's message never is, so no bot, this one included, can set off a reply. Without
 * the Message Content intent Discord gives a bot the words only of a message that mentions it or is its own, so a tag or a
 * command typed without a mention can't be read then. The bot's replies are split to Discord's length, the first part
 * starting with 🤖:, and read back as one post. All pure.
 */
import { AGENT_PREFIX, isForTheAgent } from '../../protocol';
import type { BaseMessage } from './api';
import { MAX_TITLE_WORDS, titleTokens } from '../../title';

/** The most characters Discord takes in one message's content. */
export const MAX_MESSAGE_LENGTH = 2000;
const DISCORD_LINK = /\[(?:\\.|[^\[\]\\\n])+\]\(<?https?:\/\/(?:[^\s()<>]|\([^\s()]*\))+>?\)|<?https?:\/\/[^\s<>]+>?/gi;
/** Keep the bot's default names short even when the first word is a URL. */
const THREAD_NAME_LENGTH = 60;
/** A message someone wrote, and a reply to one; every other type is a notice Discord writes (a join, a pin, a thread started). */
const WRITTEN = new Set([0, 19]);
/** Discord's notice in a channel that a thread was started on a message there. */
export const THREAD_CREATED = 18;

export const RESOLVING = 'Marked as done. Resolving conversation…';
export const missingPermissionNotice = (permissions: string) =>
  `Marked as done. I need ${permissions} in this channel to remove the conversation.`;
const settlementNotices = new Set([RESOLVING, ...['Manage Threads', 'Manage Messages', 'Manage Threads and Manage Messages'].map(missingPermissionNotice)]);
export const isSettlementNotice = (text: string) => settlementNotices.has(text);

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

/** A thread's name from the words of the message it is started on, without the bot's tag: its first words, cut at a word. */
export const threadNameOf = (input: { readonly text: string; readonly tag: string }): string => {
  const opening = input.text.replace(new RegExp(`@${input.tag.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')}\\b[\\s,:]*`, 'giu'), ' ');
  const words = titleTokens(opening).slice(0, MAX_TITLE_WORDS).join(' ');
  if (words === '') return 'Question';
  if (words.length <= THREAD_NAME_LENGTH) return words;
  const cut = words.lastIndexOf(' ', THREAD_NAME_LENGTH - 1);
  return `${words.slice(0, cut > 0 ? cut : THREAD_NAME_LENGTH - 1)}…`;
};

/** A message's words with each mention as a name: the bot's as `@<tag>`, as the protocol reads it, anyone else's by their name. */
export const textOf = (input: { readonly message: BaseMessage; readonly bot: string; readonly tag: string }): string =>
  input.message.content.replace(/<@!?(\d+)>/g, (whole, id: string) => {
    if (id === input.bot) return `@${input.tag}`;
    const user = input.message.mentions.find((u) => u.id === id);
    return user === undefined ? whole : `@${nameOf(user)}`;
  });

/** What Discord shows for an account. */
export const nameOf = (user: BaseMessage['author']): string => user.global_name ?? user.username;

/** Text in parts Discord takes, split at a line break, else a space, else anywhere but inside a character. */
export const splitForDiscord = (text: string): ReadonlyArray<string> => {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_MESSAGE_LENGTH) {
    let cut = rest.lastIndexOf('\n', MAX_MESSAGE_LENGTH);
    if (cut <= 0) cut = rest.lastIndexOf(' ', MAX_MESSAGE_LENGTH);
    if (cut <= 0) {
      cut = MAX_MESSAGE_LENGTH;
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    // A space can be inside a link label, and a hard cut can land inside a URL.
    // One extra message of lookahead covers any link that could fit on its own.
    for (const link of rest.slice(0, cut + MAX_MESSAGE_LENGTH).matchAll(DISCORD_LINK)) {
      if (link.index >= cut) break;
      const end = link.index + link[0].length;
      if (end <= cut || link[0].length > MAX_MESSAGE_LENGTH) continue;
      cut = end <= MAX_MESSAGE_LENGTH ? end : link.index;
      if (cut > 1 && rest[cut - 1] === ' ') cut -= 1;
      break;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  return [...parts, rest].filter((part) => part.trim() !== '');
}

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
    if (byBot && isSettlementNotice(m.content)) continue;
    const last = posts.at(-1);
    if (byBot && last?.byBot === true && !m.content.trimStart().startsWith(AGENT_PREFIX)) last.parts.push(m);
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
  botPosts({ messages: input.messages.filter((m) => m.author.id === input.bot && m.message_reference?.message_id === input.to), bot: input.bot });
