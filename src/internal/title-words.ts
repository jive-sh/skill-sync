/** The words of a conversation's title, and how many one may have. Pure. */
import { Option, String as EffectString } from 'effect';

export const MAX_TITLE_WORDS = 3;
export const titleTokens = (value: string): string[] =>
  Option.getOrElse(Option.fromNullOr(EffectString.trim(value).match(/\S+/gu)), (): string[] => []);
