import { expect, test } from 'bun:test';
import { Effect, Option, Result } from 'effect';
import { decodeHarnesses, harnessNamed, harnessNamedOption, undefinedHarness } from './harnesses';

test('decodeHarnesses returns an empty map when absent and decodes slack and t3 harnesses', () => {
  expect(Effect.runSync(decodeHarnesses(Option.getOrUndefined(Option.none())))).toEqual({});
  const decoded = Effect.runSync(decodeHarnesses({
    writer: { kind: 'slack', channel: 'C123ABC', botUser: 'UCLAUDE', threadTs: '1700000000.000100' },
    local: { kind: 't3', project: 'proj-1' },
  }));
  expect(decoded).toEqual({
    writer: { kind: 'slack', channel: 'C123ABC', botUser: 'UCLAUDE', threadTs: '1700000000.000100' },
    local: { kind: 't3', project: 'proj-1' },
  });
});

test('decodeHarnesses rejects null and unknown excess properties', () => {
  const nullResult = Effect.runSync(Effect.result(decodeHarnesses(Option.getOrNull(Option.none()))));
  expect(Result.isFailure(nullResult)).toBeTrue();
  const excessResult = Effect.runSync(Effect.result(decodeHarnesses({
    local: { kind: 't3', project: 'proj-1', extra: true },
  })));
  expect(Result.isFailure(excessResult)).toBeTrue();
});

test('harnessNamedOption and harnessNamed find own harnesses and ignore inherited properties', () => {
  const harnesses = Effect.runSync(decodeHarnesses({
    local: { kind: 't3', project: 'proj-1' },
  }));
  expect(harnessNamedOption({ harnesses, name: 'local' })).toEqual(Option.some({ kind: 't3', project: 'proj-1' }));
  expect(harnessNamed({ harnesses, name: 'local' })).toEqual({ kind: 't3', project: 'proj-1' });
  expect(harnessNamedOption({ harnesses, name: 'missing' })).toEqual(Option.none());
  expect(Option.isNone(Option.fromUndefinedOr(harnessNamed({ harnesses, name: 'missing' })))).toBe(true);
  expect(harnessNamedOption({ harnesses, name: 'toString' })).toEqual(Option.none());
  expect(Option.isNone(Option.fromUndefinedOr(harnessNamed({ harnesses, name: 'toString' })))).toBe(true);
  expect(undefinedHarness({ setting: 'brief.harness', name: 'missing' })).toContain('brief.harness is "missing"');
});
