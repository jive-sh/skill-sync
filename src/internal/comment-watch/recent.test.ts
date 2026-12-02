import { expect, test } from 'bun:test';
import { Recent } from './recent';

test('what was marked is recent for its window, and no longer', () => {
  const recent = new Recent(30);
  recent.mark({ item: 'a', now: 100 });
  expect([29, 30].map((after) => recent.isRecent({ item: 'a', now: 100 + after }))).toEqual([true, false]);
  expect(recent.isRecent({ item: 'b', now: 100 })).toBe(false);
});

test('a mark forgets every one older than the window, so none is kept on', () => {
  const recent = new Recent(30);
  for (let i = 0; i < 100; i += 1) recent.mark({ item: `target ${i}`, now: i * 31 });
  expect(recent.size).toBe(1);
});

test('one forgotten is not recent', () => {
  const recent = new Recent(30);
  recent.mark({ item: 'a', now: 0 });
  recent.forget('a');
  expect([recent.isRecent({ item: 'a', now: 1 }), recent.size]).toEqual([false, 0]);
});
