import { Option, Schema } from 'effect';
import { keyOf } from '../../key';
import { isAgents, isForTheAgent, isPlan, isReceipt, ownWords } from '../../protocol';
import { verdictOfEmoji, verdictOfText, type Said, type Verdict } from '../../verdicts';
import { Timestamp, firstBlockId, postedText, type Bot, type Message } from './api';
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

/** An edit can retain the old block ID and fallback text. Only the original post can carry the binding. */
export const planRequest = (message: Message, watch: Watch): string | undefined => {
  const id = firstBlockId(message);
  if (message.edited !== undefined || Option.isNone(id)) return;
  const request = id.value.split('/')[0]!;
  return request < message.ts && id.value === planBlockId({ ...watch, request, text: postedText(message) }) ? request : undefined;
};

/** Slack reuses a message timestamp on edit. A new plan can answer the revised request. */
export const requestPredatesPlan = (request: Message, plan: Message) => {
  const edit = request.edited;
  return edit === undefined || (typeof edit === 'object' && edit !== null && 'ts' in edit &&
    Schema.is(Timestamp)(edit.ts) && edit.ts < plan.ts);
};

/** Include earlier posts for context, but only a message for the bot, from the thread's first one onward, gives an order. */
export const conversation = (input: {
  messages: ReadonlyArray<Message>; bot: Bot; watch: Watch; tag: string; start: Option.Option<string>; after: string;
  previous?: { readonly decided?: string; readonly reaction?: Verdict; readonly latestPlan?: string } | undefined;
}) => {
  const { bot, tag, after, watch, previous } = input;
  let latestPlan = previous?.latestPlan ?? previous?.decided;
  const decidedByReaction = previous?.reaction ? previous.decided : undefined;
  let start = input.start;
  const posts: Said<Message>[] = [];
  const requests = new Map<string, Message>();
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
        if (!latestPlan || message.ts >= latestPlan) {
          latestPlan = message.ts;
          const id = planRequest(message, watch);
          const request = id && requests.get(id);
          if (request && requestPredatesPlan(request, message)) requesters.set(message, request.user!);
        }
      }
    } else if (role === 'order') {
      // A later typed vote cannot change a recorded reaction. Ignore edited or unauthorized approvals before
      // the shared reader chooses the first typed verdict.
      const verdict = verdictOfText({ text, tag });
      if (Option.isSome(pending) && verdict !== null) {
        const unauthorized = message.edited !== undefined || requesters.get(pending.value) !== message.user;
        if (pending.value.ts === decidedByReaction || (verdict === 'approved' && unauthorized)) role = 'other';
      }
      if (role === 'order') requests.set(message.ts, message);
    }
    const reactions = message.ts === decidedByReaction && requesters.has(message)
      ? [{ emoji: previous?.reaction === 'approved' ? '👍' : '👎', byBot: false }] : [];
    posts.push({ post: message, reactions, role, text });
  }
  return { start, posts, requesters, latestPlan };
};
