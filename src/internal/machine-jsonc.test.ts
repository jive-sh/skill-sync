import { expect, test } from 'bun:test';
import { parseSettings, updateSettings } from './machine-jsonc';

const current = `{
  "endpoint": "https://example.com/a/*literal*/", // local machine
  /* base settings */
  // "inferenceSubscriptions": [{"model": "retired"}],
  "commentWatch": {
    // "tag": "disabled",
    "sources": [
      { "channel": "C1" },
      // { "channel": "C2" },
      {
        "channel": "C3",
        "authors": ["a", /* inactive: "b", */ "c",],
      },
      // { "channel": "C4" },
    ],
  },
}
`;

test('JSONC reads comments, disabled settings and trailing commas without changing strings', () => {
  expect(parseSettings(current)).toEqual({
    endpoint: 'https://example.com/a/*literal*/',
    commentWatch: { sources: [{ channel: 'C1' }, { channel: 'C3', authors: ['a', 'c'] }] },
  });
});

test('JSONC rejects malformed documents with a location, without printing their contents', () => {
  for (const invalid of ['{\n  "private": @private\n}', '{ "private": "unfinished', '{ /* private', '']) {
    expect(() => parseSettings(invalid)).toThrow(/line \d+, column \d+/);
    try { updateSettings(invalid, 'commentWatch', {}); } catch (error) {
      expect(String(error)).not.toContain('private');
    }
  }
  expect(() => updateSettings('[]', 'commentWatch', {})).toThrow('object');
});

test('watch, unwatch and subscription discovery keep disabled lines in nested arrays', () => {
  const sources = [{ channel: 'C1' }, { channel: 'C3', authors: ['a', 'c'] }];
  let text = updateSettings(current, 'inferenceSubscriptions', [{ provider: 'claude' }]);
  for (const next of [
    [...sources, { channel: 'C5' }],
    [sources[1], { channel: 'C5' }],
    [{ channel: 'C3', authors: ['c'] }, { channel: 'C5' }],
    [{ channel: 'C3', authors: ['c'] }],
    [],
  ]) {
    text = updateSettings(text, 'commentWatch', { sources: next });
    expect(parseSettings(text)).toMatchObject({ commentWatch: { sources: next }, inferenceSubscriptions: [{ provider: 'claude' }] });
    for (const comment of ['// local machine', '/* base settings */', '// "inferenceSubscriptions"', '// "tag"', '// { "channel": "C2" },', '// { "channel": "C4" },']) {
      expect(text).toContain(comment);
    }
    if (next.length) expect(text).toContain('/* inactive: "b", */');
  }
});

test('JSON without comments stays strict and no-op updates leave the file byte-identical', () => {
  const original = '{"machine":"mine","commentWatch":{"sources":[1,2,3]}}\n';
  expect(updateSettings(original, 'commentWatch', { sources: [1, 2, 3] })).toBe(original);
  let text = original;
  for (const sources of [[1, 3], [1, 2, 3], [2, 3], [2], [], ['a']]) {
    text = updateSettings(text, 'commentWatch', { sources });
    expect(JSON.parse(text)).toEqual({ machine: 'mine', commentWatch: { sources } });
  }
});
