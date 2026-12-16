/**
 * A CONVERSATION'S TITLE AS THE WORKFLOW KNOWS IT, ON EVERY SOURCE: how long a suggested title may be, what a plain title is,
 * the JSON a reply suggests one in, and the fingerprint kept of a title once its event's words are gone. Pure.
 */
import { Option, Schema } from 'effect';
import { keyOf } from './key';

export const MAX_TITLE_WORDS = 3;
export const titleTokens = (value: string) => value.trim().match(/\S+/gu) ?? [];
export const overlongTitle = (value: string): Option.Option<number> => {
  const count = titleTokens(value).length;
  return count > MAX_TITLE_WORDS ? Option.some(count) : Option.none();
};

/** A plain title of 1–3 words and at most 100 characters, its spacing evened, or none: no mention, link or control mark in it. */
export const titleSuggestion = (value: unknown): Option.Option<string> => {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}‪-‮⁦-⁩]|@|<[#&]|https?:\/\//iu.test(value.trim())) return Option.none();
  if (Option.isSome(overlongTitle(value))) return Option.none();
  const name = value.trim().replace(/\s+/gu, ' ');
  return name.length <= 100 && /[\p{L}\p{N}]/u.test(name) ? Option.some(name) : Option.none();
};

const TitledReply = Schema.fromJsonString(Schema.Struct({ text: Schema.String, threadTitle: Schema.optionalKey(Schema.Unknown) }));
export const titledReply = Schema.decodeUnknownOption(TitledReply);

/** Punctuation, casing and spacing alone cannot make a title more informative. */
export const titleWords = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Keeps one title of a conversation, by the source's own id for the conversation, without its words. */
export const titleKey = (input: { readonly conversation: string; readonly title: string }) => keyOf({ of: input.conversation, id: input.title });
