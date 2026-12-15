import { Option, Schema } from 'effect';

/** A malformed optional suggestion must never invalidate the plan or the worker report. */
export const titleSuggestion = (value: unknown): Option.Option<string> => {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]|@|<[#&]|https?:\/\//iu.test(value)) return Option.none();
  const name = value.trim().replace(/\s+/gu, ' ');
  return name.length <= 100 && /[\p{L}\p{N}]/u.test(name) ? Option.some(name) : Option.none();
};

const PlanReply = Schema.fromJsonString(Schema.Struct({ text: Schema.String, threadTitle: Schema.optionalKey(Schema.Unknown) }));
export const planReply = Schema.decodeUnknownOption(PlanReply);

/** Punctuation, casing and spacing alone cannot make a title more informative. */
export const titleWords = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
