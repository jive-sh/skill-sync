import { ErrorCode, StandardResolutionReasons } from '@openfeature/server-sdk';
import { expect, test } from 'bun:test';
import { Effect, Option, pipe, Result } from 'effect';
import { DISPATCH_FLAG, DispatchExperiment, DISPATCH_VARIANTS, startingRule } from '../dispatch/experiment';
import { emptyDatabase, openedAsWatch } from '../fakes/opened-store.test';
import { FeatureFlagsLive } from './impl';
import { FeatureFlags, type FlagChange, type IFeatureFlags } from './interface';
import { bucketOf, SqliteFlagProvider, variantAt } from './provider';
import { SqliteFlagRules } from './rules';

const run = <A, E>(f: () => Effect.fn.Return<A, E>): A => Effect.runSync(Effect.gen(f));
const runAsync = <A, E>(f: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(f));

/** Flag rules in a fresh database of their own, and OpenFeature evaluating them under a domain no other test shares. */
const setUp = () => {
  let clock = 100;
  const db = emptyDatabase();
  const rules = new SqliteFlagRules(openedAsWatch(db), () => clock);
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
  const counts = new Map<string, number>();
  const countOf = (key: string) => Option.getOrElse(Option.fromUndefinedOr(counts.get(key)), () => 0);
  for (const variant of first) counts.set(variant, countOf(variant) + 1);
  // 2,000 draws: a share's count lies within 4 percentage points of it far beyond six standard deviations.
  expect(Math.abs(countOf('a') / 2000 - 0.5)).toBeLessThan(0.04);
  expect(Math.abs(countOf('b') / 2000 - 0.3)).toBeLessThan(0.04);
  expect(Math.abs(countOf('c') / 2000 - 0.2)).toBeLessThan(0.04);
  // Each bucket lies where the shares are laid end to end: 0–49 a, 50–79 b, 80–99 c.
  for (const [i, subject] of subjects.entries()) {
    const bucket = bucketOf({ flag: 'f', subject });
    expect(first[i]).toBe(bucket < 50 ? 'a' : bucket < 80 ? 'b' : 'c');
  }
});

test('dispatch always evaluates the split, with only ready variants eligible for new conversations', async () => {
  const { rules, flags } = setUp();
  run(() => rules.define(startingRule));
  expect(run(() => rules.rules())).toEqual([{
    flag: DISPATCH_FLAG, on: true, changedAt: 100,
    split: [{ variant: 't3', percent: 100 }, { variant: 'native', percent: 0 }, { variant: 'custom', percent: 0 }],
  }]);
  const experiment = new DispatchExperiment({ flags, variants: new Set(DISPATCH_VARIANTS) });
  const onlyT3 = new DispatchExperiment({ flags, variants: new Set(['t3']) });
  expect(await runAsync(() => experiment.assignmentOf('start'))).toBe('t3');
  for (const variant of DISPATCH_VARIANTS) {
    run(() => rules.change({ kind: 'split', flag: DISPATCH_FLAG, split: [{ variant, percent: 100 }] }));
    expect(await runAsync(() => experiment.assignmentOf('next'))).toBe(variant);
    expect(await runAsync(() => onlyT3.assignmentOf('next'))).toBe('t3');
  }
});

test.each([true, false])('upgrade preserves effective dispatch shares and bucket order when enabled is %s', (on) => {
  const { rules, db, tick } = setUp();
  db.run('INSERT INTO flag_rules VALUES (?, ?, 90)', [DISPATCH_FLAG, Number(on)]);
  db.run("INSERT INTO flag_shares VALUES (?1, 't3', 10, 1), (?1, 'native', 30, 2), (?1, 'harness', 60, 3)", [DISPATCH_FLAG]);
  run(() => rules.define({ flag: 'other', on: false, split: [{ variant: 'harness', percent: 100 }] }));
  run(() => rules.define(startingRule));
  tick(5);
  run(() => rules.define(startingRule));
  expect(Option.getOrThrow(run(() => rules.rule(DISPATCH_FLAG)))).toEqual({
    flag: DISPATCH_FLAG, on: true, changedAt: on ? 90 : 100,
    split: on ? [{ variant: 't3', percent: 10 }, { variant: 'native', percent: 30 }, { variant: 'custom', percent: 60 }] : startingRule.split,
  });
  expect(Option.getOrThrow(run(() => rules.rule('other')))).toMatchObject({ on: false, split: [{ variant: 'harness', percent: 100 }] });
  expect(Result.isSuccess(change(rules, { kind: 'turn', flag: 'other', on: true }))).toBe(true);
});

test('an enabled two-variant rule gains custom at zero and keeps its shares', () => {
  const { rules } = setUp();
  run(() => rules.define({ flag: DISPATCH_FLAG, on: true, split: [{ variant: 't3', percent: 10 }, { variant: 'native', percent: 90 }] }));
  run(() => rules.define(startingRule));
  expect(Option.getOrThrow(run(() => rules.rule(DISPATCH_FLAG))).split).toEqual([
    { variant: 't3', percent: 10 }, { variant: 'native', percent: 90 }, { variant: 'custom', percent: 0 },
  ]);
});

test.each([
  { name: 'an unknown flag', change: { kind: 'turn', flag: 'missing', on: true }, says: 'there is no flag missing' },
  { name: 'an unknown variant', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 'gpt', percent: 100 }] }, says: `${DISPATCH_FLAG} has no variant gpt: its variants are t3, native, custom` },
  { name: 'shares under 100%', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 60 }, { variant: 'native', percent: 30 }] }, says: 'the shares add up to 90%, not 100%' },
  { name: 'a variant given twice', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 50 }, { variant: 't3', percent: 50 }] }, says: 't3 is given twice' },
  { name: 'a share that is not a whole percent', change: { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 't3', percent: 50.5 }, { variant: 'native', percent: 49.5 }] }, says: 't3=50.5 is not a whole percent from 0 to 100' },
] satisfies ReadonlyArray<{ name: string; change: FlagChange; says: string }>)('a change naming $name is refused with why, and changes nothing', ({ change: refusedChange, says }) => {
  const { rules } = setUp();
  run(() => rules.define(startingRule));
  const before = run(() => rules.rules());
  const result = change(rules, refusedChange);
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'FlagChangeRefused', reason: says });
  expect(run(() => rules.rules())).toEqual(before);
});

test('a split omits zero shares and a control client cannot disable dispatch or use former variant names', () => {
  const { rules, tick } = setUp();
  run(() => rules.define(startingRule));
  tick(10);
  const split = run(() => rules.change({ kind: 'split', flag: DISPATCH_FLAG, split: [{ variant: 'custom', percent: 60 }, { variant: 't3', percent: 40 }] }));
  expect(split).toEqual({
    flag: DISPATCH_FLAG, on: true, changedAt: 110,
    split: [{ variant: 't3', percent: 40 }, { variant: 'native', percent: 0 }, { variant: 'custom', percent: 60 }],
  });
  for (const variant of ['off', 'harness']) {
    expect(Result.isFailure(change(rules, { kind: 'split', flag: DISPATCH_FLAG, split: [{ variant, percent: 100 }] }))).toBe(true);
  }
  expect(Result.isFailure(change(rules, { kind: 'turn', flag: DISPATCH_FLAG, on: false }))).toBe(true);
  expect(run(() => rules.rules())).toEqual([split]);
});

test('missing or empty targeting keys return TARGETING_KEY_MISSING, variantAt returns none outside shares, and define refuses invalid splits', async () => {
  const { rules, flags } = setUp();
  run(() => rules.define({ flag: 'f', on: true, split: [{ variant: 'a', percent: 100 }] }));
  const provider = new SqliteFlagProvider(rules);
  expect(await provider.resolveStringEvaluation('f', 'fallback', {})).toEqual({
    value: 'fallback', reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TARGETING_KEY_MISSING,
  });
  expect(await provider.resolveStringEvaluation('f', 'fallback', { targetingKey: '' })).toEqual({
    value: 'fallback', reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TARGETING_KEY_MISSING,
  });
  expect(await variantOf(flags, '')).toBe('fallback');
  expect(variantAt({ rule: { flag: 'f', on: true, changedAt: 0, split: [{ variant: 'a', percent: 40 }] }, bucket: 50 })).toEqual(Option.none());
  const badDefine = Effect.runSync(Effect.result(Effect.gen(() => rules.define({ flag: 'bad', on: true, split: [{ variant: 'a', percent: 50 }, { variant: 'a', percent: 50 }] }))));
  expect(Result.isFailure(badDefine) && badDefine.failure).toMatchObject({ _tag: 'FlagRulesError', reason: expect.stringContaining('a is given twice') });
});
