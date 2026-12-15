/**
 * DISCORD MESSAGES AS THE WATCH READS THEM. A message is for the agent when it mentions the bot, an @mention or a reply that
 * pings it: those are the messages Discord lets a bot read without the Message Content intent. A bot's message never is, so
 * no bot in the channel, this one included, can set off a reply. The bot's replies are split to Discord's length, the first
 * part starting with 🤖:, and read back as one post. All pure.
 */
import { AGENT_PREFIX } from '../../protocol';
import type { BaseMessage } from './api';

/** The most characters Discord takes in one message's content. */
export const MAX_MESSAGE_LENGTH = 2000;
/** A message someone wrote, and a reply to one; every other type is a notice Discord writes (a join, a pin). */
const WRITTEN = new Set([0, 19]);

/** Whether a message is for the agent: someone, not a bot, wrote it, and it mentions the bot. */
export const isComment = (input: { readonly message: BaseMessage; readonly bot: string }): boolean =>
  input.message.author.bot !== true && WRITTEN.has(input.message.type) && input.message.mentions.some((u) => u.id === input.bot);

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
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  return [...parts, rest].filter((part) => part.trim() !== '');
}

/** One reply of the bot's as it posted it: its first message, and its words with every part. */
export interface BotPost {
  readonly first: string;
  readonly text: string;
}

/**
 * The bot's replies to a message, from its messages after it, oldest first: each that replies to that message and starts
 * with 🤖: is a reply, and each after it that replies to it and doesn't is that reply's next part.
 */
export const botReplies = (input: { readonly messages: ReadonlyArray<BaseMessage>; readonly to: string; readonly bot: string }): ReadonlyArray<BotPost> => {
  const posts: Array<{ readonly first: string; readonly parts: string[] }> = [];
  for (const m of input.messages) {
    if (m.author.id !== input.bot || m.message_reference?.message_id !== input.to) continue;
    const last = posts.at(-1);
    if (m.content.trimStart().startsWith(AGENT_PREFIX) || last === undefined) posts.push({ first: m.id, parts: [m.content] });
    else last.parts.push(m.content);
  }
  return posts.map((p) => ({ first: p.first, text: p.parts.join('\n') }));
};
