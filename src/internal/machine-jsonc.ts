import {
  applyEdits, createScanner, findNodeAtLocation, getNodeValue, modify, parseTree,
  printParseErrorCode, type JSONPath, type Node, type ParseError,
} from 'jsonc-parser';
import { Array as EffectArray, Effect, Option, Predicate, Schema } from 'effect';
import fs from 'node:fs';

/** jsonc-parser recovers partial data on syntax errors. Never use that data to configure or update a machine. */
function tree(text: string): Node {
  const errors: ParseError[] = [];
  const maybeRoot = Option.fromUndefinedOr(parseTree(text, errors, { allowTrailingComma: true }));
  const maybeFirst = EffectArray.head(errors);
  if (Option.isSome(maybeRoot) && Option.isNone(maybeFirst)) return maybeRoot.value;
  const { offset, reason } = Option.match(maybeFirst, {
    onNone: () => ({ offset: 0, reason: 'ValueExpected' }),
    onSome: (first) => ({ offset: first.offset, reason: printParseErrorCode(first.error) }),
  });
  const lines = text.slice(0, offset).split(/\r\n?|\n/);
  const column = Option.getOrThrow(EffectArray.last(lines)).length + 1;
  throw new Error(`Invalid JSONC at line ${lines.length}, column ${column} (${reason})`);
}

export const parseSettings = (text: string): unknown => getNodeValue(tree(text));

const SettingsFile = Schema.Record(Schema.String, Schema.Unknown);
/** The machine settings file as it is now; nothing where there is none. */
export const readMachineSettings = (file: string): Effect.Effect<Record<string, unknown>, string> => Effect.try({
  try: () => Schema.decodeUnknownSync(SettingsFile)(fs.existsSync(file) ? parseSettings(fs.readFileSync(file, 'utf8')) : {}),
  catch: (cause) => String(cause),
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Removing a value through modify also removes the gap between entries, including disabled lines.
 * Remove only the live entry and one separator, wherever the comments are.
 */
function remove(text: string, path: JSONPath): string {
  const value = Option.getOrThrow(Option.fromUndefinedOr(findNodeAtLocation(tree(text), path)));
  const maybeParent = Option.fromUndefinedOr(value.parent);
  const entry = Option.isSome(maybeParent) && maybeParent.value.type === 'property' ? maybeParent.value : value;
  const scan = createScanner(text, true);
  scan.setPosition(entry.offset + entry.length);
  const edits = [{ offset: entry.offset, length: entry.length, content: '' }];
  scan.scan();
  if (text.charAt(scan.getTokenOffset()) === ',') {
    edits.push({ offset: scan.getTokenOffset(), length: 1, content: '' });
  } else {
    const siblings = Option.fromUndefinedOr(entry.parent).pipe(
      Option.flatMap((parent) => Option.fromUndefinedOr(parent.children)),
      Option.getOrThrow,
    );
    const maybePrevious = EffectArray.get(siblings, siblings.indexOf(entry) - 1);
    if (Option.isSome(maybePrevious)) {
      const previous = maybePrevious.value;
      scan.setPosition(previous.offset + previous.length);
      scan.scan();
      if (text.charAt(scan.getTokenOffset()) !== ',') throw new Error('Invalid JSONC separator');
      edits.push({ offset: scan.getTokenOffset(), length: 1, content: '' });
    }
  }
  return applyEdits(text, edits);
}

/** Patch just the active values. Leave comments, unrelated settings and disabled array entries in place. */
export function updateSettings(text: string, key: string, value: unknown): string {
  const settings = parseSettings(text);
  if (!Predicate.isObject(settings)) throw new Error('Machine settings must be a JSON object');
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: text.includes('\r\n') ? '\r\n' : '\n' };
  function patch(path: JSONPath, before: unknown, after: unknown): void {
    if (same(before, after)) return;
    if (Option.isNone(Option.fromUndefinedOr(after))) {
      text = remove(text, path);
    } else if (Predicate.isObject(before) && Predicate.isObject(after)) {
      for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
        patch([...path, name], before[name], after[name]);
      }
    } else if (Array.isArray(before) && Array.isArray(after)) {
      // Watch commands can split or remove a source in the middle. Keep later entries in their own positions.
      let oldEnd = before.length;
      let newEnd = after.length;
      while (oldEnd && newEnd && same(before[oldEnd - 1], after[newEnd - 1])) {
        oldEnd--;
        newEnd--;
      }
      for (let i = 0; i < Math.min(oldEnd, newEnd); i++) patch([...path, i], before[i], after[i]);
      for (let i = oldEnd - 1; i >= newEnd; i--) text = remove(text, [...path, i]);
      for (let i = oldEnd; i < newEnd; i++) {
        text = applyEdits(text, modify(text, [...path, i], after[i], { isArrayInsertion: true, formattingOptions }));
      }
    } else {
      text = applyEdits(text, modify(text, path, after, { formattingOptions }));
    }
  }
  patch([key], settings[key], value);
  parseSettings(text);
  return text;
}
