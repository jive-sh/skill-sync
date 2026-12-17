import { Option } from 'effect';
import { keyOf } from '../../key';
import { isAgents, isForTheAgent, isPlan, isReceipt, ownWords } from '../../protocol';
import { verdictOfEmoji, verdictOfText, type Said } from '../../verdicts';
import { firstBlockId, postedText, type Bot, type Message } from './api';
import type { SlackChannelSettings } from './settings';

export const mine = (input: { message: Message; bot: Bot }) =>
  input.message.user === input.bot.id || input.message.bot_id === input.bot.botId;

/** A join, edit, deletion, webhook or bot post never starts a conversation. */
export const humanMessage = (m: Message) => !!m.user && m.user !== 'USLACKBOT' && !m.bot_id && !m.app_id &&
  (!m.subtype || ['thread_broadcast', 'file_share', 'me_message'].includes(m.subtype)) && !!m.text?.trim() && !isAgents(m.text.replace(/^:robot(?:_face)?:/, '🤖'));

const mention = (bot: Bot) => new RegExp(`<@${bot.id}(?:\\|[^>]+)?>`, 'g');

/**
 * Whether a person's message is for the agent: it mentions the bot, or its words tag the agent or start with a command, the
 * bot's mention shown as the tag (`protocol.ts`). The same for a thread's first message and every reply in it: any other
 * message is people talking to each other.
 */
export const isForTheBot = (input: { message: Message; bot: Bot; tag: string }) =>
  humanMessage(input.message) && !mine(input) &&
  (mention(input.bot).test(ownWords(input.message.text ?? '')) || isForTheAgent({ text: wordsOf(input), tag: input.tag }));

/** Slack returns emoji as names, including a double colon before skin-tone modifiers in reactions. */
export const emojiOf = (name: string) => {
  const base = name.replace(/::skin-tone-[2-6]$/, '');
  if (base === '+1' || base === 'thumbsup') return '👍';
  if (base === '-1' || base === 'thumbsdown') return '👎';
  return verdictOfEmoji(name) === null ? '' : name;
};

export const wordsOf = (input: { message: Message; bot: Bot; tag: string }) =>
  (input.message.text ?? '').replace(mention(input.bot), '@' + input.tag)
    .replace(/:(\+1|-1|thumbsup|thumbsdown):(?::skin-tone-[2-6]:)?/g, (_, name: string) => emojiOf(name))
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

// Slack threads identify only the root. Bind the plan to the exact request it answers without exposing the project ID.
type Watch = Pick<SlackChannelSettings, 'project' | 'watchId' | 'generation'>;
export const planBlockId = ({ project, watchId, generation, request, text }: Watch & { request: string; text: string }) =>
  `${request}/${keyOf({ of: JSON.stringify({ project, watchId, generation, request }), id: text })}`;

/** Include earlier posts for context, but only a message for the bot, from the thread's first one onward, gives an order. */
export const conversation = (input: {
  messages: ReadonlyArray<Message>; bot: Bot; watch: Watch; tag: string; start: Option.Option<string>; after: string;
}) => {
  const { bot, tag, after, watch } = input;
  let start = input.start;
  const posts: Said<Message>[] = [];
  const authors = new Map<string, string>();
  const requesters = new Map<Message, string>();
  let pending = Option.none<Message>();
  for (const message of input.messages) {
    const agent = mine({ message, bot });
    if (!agent && !humanMessage(message)) continue;
    const forTheBot = isForTheBot({ message, bot, tag });
    if (Option.isNone(start) && message.ts > after && forTheBot) start = Option.some(message.ts);
    const text = agent ? postedText(message) : wordsOf({ message, bot, tag });
    let role: Said<Message>['role'] = agent ? 'agent' : Option.isSome(start) && message.ts >= start.value && forTheBot ? 'order' : 'other';
    if (agent && !isReceipt(text)) {
      pending = Option.none();
      if (isPlan(text)) {
        pending = Option.some(message);
        const id = firstBlockId(message);
        if (Option.isSome(id)) {
          const request = id.value.split('/')[0]!;
          const author = authors.get(request);
          if (author && id.value === planBlockId({ ...watch, request, text })) requesters.set(message, author);
        }
      }
    } else if (role === 'order') {
      authors.set(message.ts, message.user!);
      // Exclude unauthorized votes before the shared reader picks the first typed verdict.
      if (Option.isSome(pending) && verdictOfText({ text, tag }) === 'approved' &&
          requesters.get(pending.value) !== message.user) role = 'other';
    }
    posts.push({ post: message, reactions: [], role, text });
  }
  return { start, posts, requesters };
};
