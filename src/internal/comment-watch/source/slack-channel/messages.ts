import { Array as EffectArray, Option, Schema } from 'effect';
import { keyOf } from '../../key';
import { isAgents, isForTheAgent, isPlan, isReceipt, ownWords } from '../../protocol';
import { verdictOfEmoji, verdictOfText, type Said, type Verdict } from '../../verdicts';
import { Timestamp, firstBlockId, mine, postedText, type Bot, type Message } from '../../../slack/api';
import type { SlackChannelSettings } from './settings';

const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const nonEmpty = (value: string): boolean => value.length > 0;
const ALLOWED_SUBTYPES: ReadonlyArray<string> = ['thread_broadcast', 'file_share', 'me_message'];

/** A join, edit, deletion, webhook or bot post never starts a conversation. */
export const humanMessage = (m: Message): boolean =>
  Option.exists(Option.fromUndefinedOr(m.user), (user) => nonEmpty(user) && user !== 'USLACKBOT') &&
  !Option.exists(Option.fromUndefinedOr(m.bot_id), nonEmpty) &&
  !Option.exists(Option.fromUndefinedOr(m.app_id), nonEmpty) &&
  Option.match(Option.filter(Option.fromUndefinedOr(m.subtype), nonEmpty), {
    onNone: () => true,
    onSome: (subtype) => ALLOWED_SUBTYPES.includes(subtype),
  }) &&
  Option.exists(Option.fromUndefinedOr(m.text), (text) => text.trim().length > 0 && !isAgents(text.replace(/^:robot(?:_face)?:/, '🤖')));

const mention = (bot: Bot) => new RegExp(`<@${bot.id}(?:\\|[^>]+)?>`, 'g');

/**
 * Whether a person's message is for the agent: it mentions the bot, or its words tag the agent or start with a command, the
 * bot's mention shown as the tag (`protocol.ts`). The same for a thread's first message and every reply in it: any other
 * message is people talking to each other.
 */
export const isForTheBot = (input: { message: Message; bot: Bot; tag: string }): boolean =>
  humanMessage(input.message) && !mine(input) &&
  (mention(input.bot).test(ownWords(Option.getOrElse(Option.fromUndefinedOr(input.message.text), () => ''))) || isForTheAgent({ text: wordsOf(input), tag: input.tag }));

/** Slack returns emoji as names, including a double colon before skin-tone modifiers in reactions. */
export const emojiOf = (name: string): string => {
  const base = name.replace(/::skin-tone-[2-6]$/, '');
  if (base === '+1' || base === 'thumbsup') return '👍';
  if (base === '-1' || base === 'thumbsdown') return '👎';
  return Option.isNone(Option.fromNullOr(verdictOfEmoji(name))) ? '' : name;
};

export const wordsOf = (input: { message: Message; bot: Bot; tag: string }): string =>
  Option.getOrElse(Option.fromUndefinedOr(input.message.text), () => '').replace(mention(input.bot), '@' + input.tag)
    .replace(/:(\+1|-1|thumbsup|thumbsdown):(?::skin-tone-[2-6]:)?/g, (_, name: string) => emojiOf(name))
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

// Slack threads identify only the root. Bind the plan to the exact request it answers.
type Watch = Pick<SlackChannelSettings, 'watchId' | 'generation'>;
export const planBlockId = ({ watchId, generation, request, text }: Watch & { request: string; text: string }): string =>
  `${request}/${keyOf({ of: JSON.stringify({ watchId, generation, request }), id: text })}`;

/** An edit can retain the old block ID and fallback text. Only the original post can carry the binding. */
export const planRequest = (message: Message, watch: Watch): Option.Option<string> => {
  if (Option.isSome(Option.fromUndefinedOr(message.edited))) return Option.none();
  return Option.flatMap(firstBlockId(message), (id) =>
    Option.filter(
      EffectArray.head(id.split('/')),
      (request) => request < message.ts && id === planBlockId({ ...watch, request, text: postedText(message) }),
    ),
  );
};

const EditedTimestamp = Schema.Struct({ ts: Timestamp });
const isEditedTimestamp = Schema.is(EditedTimestamp);

/** Slack reuses a message timestamp on edit. A new plan can answer the revised request. */
export const requestPredatesPlan = (request: Message, plan: Message): boolean =>
  Option.match(Option.fromUndefinedOr(request.edited), {
    onNone: () => true,
    onSome: (edit) => isEditedTimestamp(edit) && edit.ts < plan.ts,
  });

/** Include earlier posts for context, but only a message for the bot, from the thread's first one onward, gives an order. */
export const conversation = (input: {
  messages: ReadonlyArray<Message>; bot: Bot; watch: Watch; tag: string; start: Option.Option<string>; after: string;
  maybePrevious: Option.Option<{ readonly decided?: string; readonly reaction?: Verdict; readonly latestPlan?: string }>;
}) => {
  const { bot, tag, after, watch, maybePrevious } = input;
  let maybeLatestPlan = Option.flatMap(maybePrevious, (prev) =>
    Option.orElse(Option.fromUndefinedOr(prev.latestPlan), () => Option.fromUndefinedOr(prev.decided)),
  );
  const maybeReaction = Option.flatMap(maybePrevious, (prev) => Option.fromUndefinedOr(prev.reaction));
  const maybeDecidedByReaction = Option.isSome(maybeReaction)
    ? Option.flatMap(maybePrevious, (prev) => Option.fromUndefinedOr(prev.decided))
    : Option.none<string>();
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
        if (!Option.exists(maybeLatestPlan, (latest) => message.ts < latest)) {
          maybeLatestPlan = Option.some(message.ts);
          const maybeRequester = Option.flatMap(planRequest(message, watch), (id) =>
            Option.flatMap(mapGet(requests, id), (request) =>
              requestPredatesPlan(request, message) ? Option.fromUndefinedOr(request.user) : Option.none(),
            ),
          );
          if (Option.isSome(maybeRequester)) requesters.set(message, maybeRequester.value);
        }
      }
    } else if (role === 'order') {
      // A later typed vote cannot change a recorded reaction. Ignore edited or unauthorized approvals before
      // the shared reader chooses the first typed verdict.
      const maybeVerdict = Option.fromNullOr(verdictOfText({ text, tag }));
      if (Option.isSome(pending) && Option.isSome(maybeVerdict)) {
        const pendingMessage = pending.value;
        const maybeMessageUser = Option.fromUndefinedOr(message.user);
        const unauthorized =
          Option.isSome(Option.fromUndefinedOr(message.edited)) ||
          !Option.exists(maybeMessageUser, (user) => Option.contains(mapGet(requesters, pendingMessage), user));
        if (Option.contains(maybeDecidedByReaction, pendingMessage.ts) || (maybeVerdict.value === 'approved' && unauthorized)) role = 'other';
      }
      if (role === 'order') requests.set(message.ts, message);
    }
    const reactions = Option.contains(maybeDecidedByReaction, message.ts) && requesters.has(message)
      ? [{ emoji: Option.contains(maybeReaction, 'approved') ? '👍' : '👎', byBot: false }] : [];
    posts.push({ post: message, reactions, role, text });
  }
  return { start, posts, requesters, maybeLatestPlan };
};
