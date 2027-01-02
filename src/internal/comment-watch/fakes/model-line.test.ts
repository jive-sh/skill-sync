/**
 * An agent's words as one that follows the style guide hands them over: ending with the line that names the model writing
 * them, in plain text, in a reply's JSON and in a worker report. What tests of everything else hand over, so that only the
 * tests of a missing model line hand over words without one.
 */
import { Array as EffectArray, Option } from 'effect';
import { MODEL_LINE, withStatedModel } from '../protocol';

export const TEST_MODEL = 'test-model-1';
const LINE = `${MODEL_LINE}${TEST_MODEL}`;

const named = (words: string): string => (withStatedModel(words).words !== words.trimEnd() || words.trimEnd().endsWith(LINE) ? words : `${words.trimEnd()}\n${LINE}`);

/** Parts with the model line ending their last text, or after them where they end with an image. */
const namedParts = (parts: ReadonlyArray<Record<string, unknown>>) =>
  Option.match(EffectArray.last(parts), {
    onSome: (last) => (typeof last['text'] === 'string'
      ? [...parts.slice(0, -1), { ...last, text: named(last['text']) }]
      : [...parts, { text: LINE }]),
    onNone: () => [...parts, { text: LINE }],
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && Option.isSome(Option.fromNullOr(value)) && !Array.isArray(value);

const namedWords = (value: unknown): unknown => {
  if (typeof value === 'string') return named(value);
  if (isRecord(value) && Array.isArray(value['parts'])) {
    return { ...value, parts: namedParts(value['parts'] as ReadonlyArray<Record<string, unknown>>) };
  }
  return value;
};

const parsed = (text: string): Option.Option<Record<string, unknown>> => {
  if (!/^\s*\{/.test(text)) return Option.none();
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? Option.some(value) : Option.none();
  } catch {
    return Option.none();
  }
};

/** The words an agent hands over, naming `TEST_MODEL` in their last line wherever its reply or report holds words. */
export const withModel = (text: string): string =>
  Option.match(parsed(text), {
    onNone: () => named(text),
    onSome: (json) => {
      const fields = ['text', 'progress', 'blocked', 'verified'].filter((field) => field in json);
      const withParts = Array.isArray(json['parts']) ? { parts: namedParts(json['parts'] as ReadonlyArray<Record<string, unknown>>) } : {};
      return JSON.stringify({ ...json, ...Object.fromEntries(fields.map((field) => [field, namedWords(json[field])])), ...withParts });
    },
  });
