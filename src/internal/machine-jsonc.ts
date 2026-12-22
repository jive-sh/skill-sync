import {
  applyEdits, createScanner, findNodeAtLocation, getNodeValue, modify, parseTree,
  printParseErrorCode, type JSONPath, type Node, type ParseError,
} from 'jsonc-parser';
import { Effect, Schema } from 'effect';
import fs from 'node:fs';

/** jsonc-parser recovers partial data on syntax errors. Never use that data to configure or update a machine. */
function tree(text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  const first = errors[0];
  if (first || !root) {
    const lines = text.slice(0, first?.offset ?? 0).split(/\r\n?|\n/);
    const reason = first ? printParseErrorCode(first.error) : 'ValueExpected';
    throw new Error(`Invalid JSONC at line ${lines.length}, column ${lines.at(-1)!.length + 1} (${reason})`);
  }
  return root;
}

export const parseSettings = (text: string): unknown => getNodeValue(tree(text));

const SettingsFile = Schema.Record(Schema.String, Schema.Unknown);
/** The machine settings file as it is now; nothing where there is none. */
export const readMachineSettings = (file: string): Effect.Effect<Record<string, unknown>, string> => Effect.try({
  try: () => Schema.decodeUnknownSync(SettingsFile)(fs.existsSync(file) ? parseSettings(fs.readFileSync(file, 'utf8')) : {}),
  catch: (cause) => String(cause),
});

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * modify(..., undefined) also removes the gap between entries, including disabled lines.
 * Remove only the live entry and one separator, wherever the comments are.
 */
function remove(text: string, path: JSONPath): string {
  const value = findNodeAtLocation(tree(text), path)!;
  const entry = value.parent?.type === 'property' ? value.parent : value;
  const scan = createScanner(text, true);
  scan.setPosition(entry.offset + entry.length);
  const edits = [{ offset: entry.offset, length: entry.length, content: '' }];
  scan.scan();
  if (text[scan.getTokenOffset()] === ',') {
    edits.push({ offset: scan.getTokenOffset(), length: 1, content: '' });
  } else {
    const siblings = entry.parent!.children!;
    const previous = siblings[siblings.indexOf(entry) - 1];
    if (previous) {
      scan.setPosition(previous.offset + previous.length);
      scan.scan();
      if (text[scan.getTokenOffset()] !== ',') throw new Error('Invalid JSONC separator');
      edits.push({ offset: scan.getTokenOffset(), length: 1, content: '' });
    }
  }
  return applyEdits(text, edits);
}

/** Patch just the active values. Leave comments, unrelated settings and disabled array entries in place. */
export function updateSettings(text: string, key: string, value: unknown): string {
  const settings = parseSettings(text);
  if (!object(settings)) throw new Error('Machine settings must be a JSON object');
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: text.includes('\r\n') ? '\r\n' : '\n' };
  function patch(path: JSONPath, before: unknown, after: unknown): void {
    if (same(before, after)) return;
    if (after === undefined) {
      text = remove(text, path);
    } else if (object(before) && object(after)) {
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
