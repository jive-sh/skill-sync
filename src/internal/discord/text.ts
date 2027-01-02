/** TEXT AS DISCORD TAKES IT: a long post in the parts it is split into, and the name of a thread. All pure. */
import { Option, String as EffectString } from 'effect';
import { MAX_TITLE_WORDS, titleTokens } from '../title-words';

/** The most characters Discord takes in one message's content. */
export const MAX_MESSAGE_LENGTH = 2000;
const DISCORD_LINK = /\[(?:\\.|[^\[\]\\\n])+\]\(<?https?:\/\/(?:[^\s()<>]|\([^\s()]*\))+>?\)|<?https?:\/\/[^\s<>]+>?/gi;
/** Keep the bot's default names short even when the first word is a URL. */
const THREAD_NAME_LENGTH = 60;

/** A thread's name from the words of the message it is started on, without the bot's tag: its first words, cut at a word. */
export const threadNameOf = (input: { readonly text: string; readonly tag: string }): string => {
  const opening = input.text.replace(new RegExp(`@${input.tag.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')}\\b[\\s,:]*`, 'giu'), ' ');
  const words = titleTokens(opening).slice(0, MAX_TITLE_WORDS).join(' ');
  if (EffectString.isEmpty(words)) return 'Question';
  if (words.length <= THREAD_NAME_LENGTH) return words;
  const cut = words.lastIndexOf(' ', THREAD_NAME_LENGTH - 1);
  return `${words.slice(0, cut > 0 ? cut : THREAD_NAME_LENGTH - 1)}…`;
};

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
      const maybeIndex = Option.fromUndefinedOr(link.index);
      if (Option.isNone(maybeIndex)) continue;
      const index = maybeIndex.value;
      if (index >= cut) break;
      const matched = link[0];
      const end = index + matched.length;
      if (end <= cut || matched.length > MAX_MESSAGE_LENGTH) continue;
      cut = end <= MAX_MESSAGE_LENGTH ? end : index;
      if (cut > 1 && rest.slice(cut - 1, cut) === ' ') cut -= 1;
      break;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  return [...parts, rest].filter((part) => !EffectString.isEmpty(EffectString.trim(part)));
}
