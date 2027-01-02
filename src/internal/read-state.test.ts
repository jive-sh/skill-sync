import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { plainText, stateWords } from './read-state';
import { titleTokens } from './title-words';

const at = (time: string) => `[${time}]`;
const NONE = Option.getOrNull(Option.none());

test('stateWords formats all combinations of lastRead and failing', () => {
  expect(stateWords({ lastRead: NONE, failing: NONE }, at)).toBe('not read yet');
  expect(stateWords({ lastRead: '2026-01-01T00:00:00Z', failing: NONE }, at)).toBe('read [2026-01-01T00:00:00Z]');
  expect(stateWords({ lastRead: NONE, failing: { since: '2026-01-02T00:00:00Z', reason: 'timeout' } }, at))
    .toBe('failing since [2026-01-02T00:00:00Z]: timeout; never read');
  expect(stateWords({ lastRead: '2026-01-01T00:00:00Z', failing: { since: '2026-01-02T00:00:00Z', reason: 'HTTP 503' } }, at))
    .toBe('failing since [2026-01-02T00:00:00Z]: HTTP 503; last read [2026-01-01T00:00:00Z]');
});

test('plainText replaces control characters with spaces', () => {
  expect(plainText('hello\n\t\x1bworld')).toBe('hello   world');
});

test('titleTokens splits whitespace-separated words and handles blank strings', () => {
  expect(titleTokens('   ')).toEqual([]);
  expect(titleTokens('  Fix   PR\treview  ')).toEqual(['Fix', 'PR', 'review']);
});
