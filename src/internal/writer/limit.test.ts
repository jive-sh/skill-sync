import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { isUsageLimit, resetAfter } from './limit';

const utc = (iso: string) => Date.parse(iso) / 1000;

test('isUsageLimit recognizes provider usage and rate-limit refusals', () => {
  expect(isUsageLimit("You've hit your weekly limit · resets 6am (UTC)")).toBe(true);
  expect(isUsageLimit('Claude usage limit reached')).toBe(true);
  expect(isUsageLimit('HTTP 429 Too Many Requests')).toBe(true);
  expect(isUsageLimit('rate limit exceeded')).toBe(true);
  expect(isUsageLimit('API Error: 529 overloaded')).toBe(false);
});

test('resetAfter parses ISO timestamps with and without milliseconds', () => {
  const at = utc('2026-12-01T19:00:00Z');
  expect(resetAfter({ message: 'Try again at 2026-12-02T06:00:00Z', at })).toEqual(Option.some(utc('2026-12-02T06:00:00Z')));
  expect(resetAfter({ message: 'retry at 2026-12-01T22:00:00.500Z', at })).toEqual(Option.some(utc('2026-12-01T22:00:00.500Z')));
});

test('resetAfter parses Codex dated and time-only refusals and rejects unknown months', () => {
  const at = utc('2026-12-01T19:00:00Z');
  expect(resetAfter({ message: 'You hit your usage limit. Try again at 10:00 PM.', at })).toEqual(Option.some(utc('2026-12-01T22:00:00Z')));
  expect(resetAfter({ message: 'You hit your usage limit. Try again at 12:30 AM.', at })).toEqual(Option.some(utc('2026-12-02T00:30:00Z')));
  expect(resetAfter({ message: 'You hit your usage limit. Try again at Dec 3rd, 2026 11:00 PM.', at })).toEqual(Option.some(utc('2026-12-03T23:00:00Z')));
  expect(resetAfter({ message: 'You hit your usage limit. Try again at Foo 3rd, 2026 11:00 PM.', at })).toEqual(Option.none());
});

test('resetAfter parses Claude UTC resets across day and year boundaries', () => {
  const at = utc('2026-12-01T19:00:00Z');
  expect(resetAfter({ message: 'You hit your weekly limit · resets 9pm (UTC)', at })).toEqual(Option.some(utc('2026-12-01T21:00:00Z')));
  expect(resetAfter({ message: 'You hit your weekly limit · resets 6:15am (UTC)', at })).toEqual(Option.some(utc('2026-12-02T06:15:00Z')));
  expect(resetAfter({ message: 'You hit your weekly limit · resets Nov 27, 6am (UTC)', at })).toEqual(Option.some(utc('2027-11-27T06:00:00Z')));
  expect(resetAfter({ message: 'You hit your weekly limit · resets Dec 15, 12pm (UTC)', at })).toEqual(Option.some(utc('2026-12-15T12:00:00Z')));
  expect(resetAfter({ message: 'You hit your weekly limit · resets Foo 15, 6am (UTC)', at })).toEqual(Option.none());
  expect(resetAfter({ message: 'Claude usage limit reached', at })).toEqual(Option.none());
});
