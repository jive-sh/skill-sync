import { Array as EffectArray, Option } from 'effect';
import { MAX_MESSAGE_LENGTH, splitForDiscord } from '../../../discord/text';

/** Attach the footer's lines to the last part if they fit. The body keeps Discord's usual split points. */
export const replyParts = ({ text, footer }: { readonly text: string; readonly footer: string }): ReadonlyArray<string> => {
  const parts = [...splitForDiscord(text)];
  const maybeLast = EffectArray.last(parts);
  if (Option.isNone(maybeLast) || footer === '') return parts;
  if (maybeLast.value.length + footer.length <= MAX_MESSAGE_LENGTH) parts[parts.length - 1] = maybeLast.value + footer;
  else parts.push(footer.trimStart());
  return parts;
};
