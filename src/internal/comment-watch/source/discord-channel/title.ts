import { Option, Schema } from 'effect';

export const MAX_TITLE_WORDS = 3;
export const titleTokens = (value: string) => value.trim().match(/\S+/gu) ?? [];
export const overlongTitle = (value: string): Option.Option<number> => {
  const count = titleTokens(value).length;
  return count > MAX_TITLE_WORDS ? Option.some(count) : Option.none();
};

/** Recheck pending suggestions from older versions before a rename. */
export const titleSuggestion = (value: unknown): Option.Option<string> => {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]|@|<[#&]|https?:\/\//iu.test(value.trim())) return Option.none();
  if (Option.isSome(overlongTitle(value))) return Option.none();
  const name = value.trim().replace(/\s+/gu, ' ');
  return name.length <= 100 && /[\p{L}\p{N}]/u.test(name) ? Option.some(name) : Option.none();
};

const TitledReply = Schema.fromJsonString(Schema.Struct({ text: Schema.String, threadTitle: Schema.optionalKey(Schema.Unknown) }));
export const titledReply = Schema.decodeUnknownOption(TitledReply);

/** Punctuation, casing and spacing alone cannot make a title more informative. */
export const titleWords = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
