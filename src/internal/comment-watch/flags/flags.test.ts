import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option, pipe, Result } from 'effect';
import { DISPATCH_FLAG, DispatchExperiment, OUTSIDE, startingRule } from '../dispatch/experiment';
import { FeatureFlagsLive } from './impl';
import { FeatureFlags, type FlagChange, type IFeatureFlags } from './interface';
import { bucketOf } from './provider';
import { SqliteFlagRules } from './rules';

const run = <A, E>(f: () => Effect.fn.Return<A, E>): A => Effect.runSync(Effect.gen(f));
const runAsync = <A, E>(f: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(f));

/** Flag rules in a fresh database of their own, and OpenFeature evaluating them under a domain no other test shares. */
const setUp = () => {
  let clock = 100;
  const db = new Database(':memory:');
  const rules = new SqliteFlagRules(db, () => clock);
  const flags = Effect.runSync(pipe(FeatureFlags, Effect.provide(FeatureFlagsLive({ rules, domain: `flags-test-${crypto.randomUUID()}` }))));
  return { db, rules, flags, tick: (seconds: number) => { clock += seconds; } };
};
const variantOf = (flags: IFeatureFlags, subject: string, flag = 'f') => runAsync(() => flags.variant({ flag, subject, fallback: 'fallback' }));
const change = (rules: SqliteFlagRules, flagChange: FlagChange) => Effect.runSync(Effect.result(Effect.gen(() => rules.change(flagChange))));

test('the OpenFeature provider reads each rule from its table at every evaluation', async () => {
  const { db, rules, flags } = setUp();
  expect(await variantOf(flags, 'conversation-1')).toBe('fallback');
  run(() => rules.define({ flag: 'f', on: true, split: [{ variant: 'a', percent: 100 }, { variant: 'b', percent: 0 }] }));
  expect(await variantOf(flags, 'conversation-1')).toBe('a');
  // A row written straight into the table is read by the next evaluation, with no restart or cache in between.
  db.run("UPDATE flag_shares SET percent = CASE variant WHEN 'a' THEN 0 ELSE 100 END WHERE flag = 'f'");
  expect(await variantOf(flags, 'conversation-1')).toBe('b');
  db.run("UPDATE flag_rules SET enabled = 0 WHERE flag = 'f'");
  expect(await variantOf(flags, 'conversation-1')).toBe('fallback');
  expect(await variantOf(flags, 'conversation-1', 'another flag')).toBe('fallback');
});

test('a subject keeps its variant while the shares stay the same, and the shares split subjects by percentage', async () => {
  const { rules, flags } = setUp();
  run(() => rules.define({ flag: 'f', on: true, split: [{ variant: 'a', percent: 50 }, { variant: 'b', percent: 30 }, { variant: 'c', percent: 20 }] }));
  const subjects = Array.from({ length: 2000 }, (_, i) => `conversation-${i}`);
  const first = await Promise.all(subjects.map((subject) => variantOf(flags, subject)));
  expect(await Promise.all(subjects.map((subject) => variantOf(flags, subject)))).toEqual(first);
  const counts = { a: 0, b: 0, c: 0 } as Record<string, number>;
  for (const variant of first) counts[variant] = (counts[variant] ?? 0) + 1;
  // 2,000 draws: a share's count lies within 4 percentage points of it far beyond six standard deviations.
  expect(Math.abs(counts['a']! / 2000 - 0.5)).toBeLessThan(0.04);
  expect(Math.abs(counts['b']! / 2000 - 0.3)).toBeLessThan(0.04);
  expect(Math.abs(counts['c']! / 2000 - 0.2)).toBeLessThan(0.04);
  // Each bucket lies where the shares are laid end to end: 0–49 a, 50–79 b, 80–99 c.
  for (const [i, subject] of subjects.entries()) {
    const bucket = bucketOf({ flag: 'f', subject });
    expect(first[i]).toBe(bucket < 50 ? 'a' : bucket < 80 ? 'b' : 'c');
  }
});

test('the dispatch rule starts off, splitting its variants evenly, so every conversation is assigned off until it is turned on', async () => {
  const { rules, flags } = setUp();
  expect(startingRule(['t3', 'native', 'harness'])).toEqual({
    flag: DISPATCH_FLAG, on: false, split: [{ variant: 't3', percent: 34 }, { variant: 'native', percent: 33 }, { variant: 'harness', percent: 33 }],
  });
  run(() => rules.define(startingRule(['t3', 'native', 'harness'])));
  const experiment = new DispatchExperiment({ flags, variants: new Set(['t3', 'native', 'harness']) });
  const conversations = Array.from({ length: 50 }, (_, i) => `conversation-${i}`);
  expect(new Set(await Promise.all(conversations.map((c) => runAsync(() => experiment.assignmentOf(c)))))).toEqual(new Set([OUTSIDE]));
  expect(Result.isSuccess(change(rules, { kind: 'turn', flag: DISPATCH_FLAG, on: true }))).toBe(true);
  expect(new Set(await Promise.all(conversations.map((c) => runAsync(() => experiment.assignmentOf(c)))))).toEqual(new Set(['t3', 'native', 'harness']));
  // A variant that cannot run on this machine is never assigned: its share goes off.
  const withoutHarness = new DispatchExperiment({ flags, variants: new Set(['t3', 'native']) });
  const assigned = await Promise.all(conversations.map((c) => runAsync(() => withoutHarness.assignmentOf(c))));
  expect(assigned).toContain(OUTSIDE);
  expect(assigned).not.toContain('harness');
});

test('a kept rule stays as it was changed when it is defined again, and gains a new variant at 0%', () => {
  const { rules, tick } = setUp();
  run(() => rules.define(startingRule(['t3', 'native'])));
  tick(5);
  change(rules, { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 10 }, { variant: 'native', percent: 90 }] });
  change(rules, { kind: 'turn', flag: DISPATCH_FLAG, on: true });
  run(() => rules.define(startingRule(['t3', 'native', 'harness'])));
  expect(Option.getOrThrow(run(() => rules.rule(DISPATCH_FLAG)))).toEqual({
    flag: DISPATCH_FLAG, on: true, changedAt: 105,
    split: [{ variant: 't3', percent: 10 }, { variant: 'native', percent: 90 }, { variant: 'harness', percent: 0 }],
  });
});

test.each([
  { name: 'an unknown flag', change: { kind: 'turn', flag: 'missing', on: true }, says: 'there is no flag missing' },
  { name: 'an unknown variant', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 'gpt', percent: 100 }] }, says: `${DISPATCH_FLAG} has no variant gpt: its variants are t3, native, harness` },
  { name: 'shares under 100%', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 60 }, { variant: 'native', percent: 30 }] }, says: 'the shares add up to 90%, not 100%' },
  { name: 'a variant given twice', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 50 }, { variant: 't3', percent: 50 }] }, says: 't3 is given twice' },
  { name: 'a share that is not a whole percent', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 50.5 }, { variant: 'native', percent: 49.5 }] }, says: 't3=50.5 is not a whole percent from 0 to 100' },
] satisfies ReadonlyArray<{ name: string; change: FlagChange; says: string }>)('a change naming $name is refused with why, and changes nothing', ({ change: refusedChange, says }) => {
  const { rules } = setUp();
  run(() => rules.define(startingRule(['t3', 'native', 'harness'])));
  const before = run(() => rules.rules());
  const result = change(rules, refusedChange);
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'FlagChangeRefused', reason: says });
  expect(run(() => rules.rules())).toEqual(before);
});

test('a split leaves out a variant to give it no share, and a turn keeps the shares', () => {
  const { rules, tick } = setUp();
  run(() => rules.define(startingRule(['t3', 'native', 'harness'])));
  tick(10);
  const split = change(rules, { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 'harness', percent: 60 }, { variant: 't3', percent: 40 }] });
  expect(Result.isSuccess(split) && split.success).toEqual({
    flag: DISPATCH_FLAG, on: false, changedAt: 110,
    split: [{ variant: 't3', percent: 40 }, { variant: 'native', percent: 0 }, { variant: 'harness', percent: 60 }],
  });
  const turned = change(rules, { kind: 'turn', flag: DISPATCH_FLAG, on: true });
  expect(Result.isSuccess(turned) && turned.success.split).toEqual([{ variant: 't3', percent: 40 }, { variant: 'native', percent: 0 }, { variant: 'harness', percent: 60 }]);
});
