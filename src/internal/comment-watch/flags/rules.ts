import { Effect, Option, pipe } from 'effect';
import { Column, PrimaryKey, Query, Table } from 'effect-qb';
import { databaseFailure, type Database } from '../../database';
import { DISPATCH_FLAG, dispatchAlwaysOn, T3_VARIANT } from '../dispatch/experiment';
import { FlagChangeRefused, FlagRulesError, type FlagChange, type FlagRule, type IFlagRules, type VariantShare } from './interface';

const flagRules = Table.make('flag_rules', {
  flag: Column.text().pipe(Column.primaryKey),
  enabled: Column.boolean(),
  changed_at: Column.real(),
});

/**
 * A variant's share of the subjects its flag splits. `position` fixes the order the shares are laid out in, so a subject's
 * bucket keeps its variant while the shares stay the same.
 */
const flagShares = pipe(Table.make('flag_shares', {
  flag: Column.text(),
  variant: Column.text(),
  percent: Column.int(),
  position: Column.int(),
}), (t) => PrimaryKey.make(t, [t.flag, t.variant]));

const SHARES = pipe(
  Query.select({ flag: flagRules.flag, on: flagRules.enabled, changedAt: flagRules.changed_at, variant: flagShares.variant, percent: flagShares.percent, position: flagShares.position }),
  Query.from(flagRules), Query.innerJoin(flagShares, Query.eq(flagShares.flag, flagRules.flag)),
);

interface ShareRow extends VariantShare { readonly flag: string; readonly on: boolean; readonly changedAt: number }

/** Why `shares` cannot be a flag's split over `variants`, or none where they can. Pure. */
const refusalOf = (input: { readonly flag: string; readonly variants: ReadonlyArray<string>; readonly shares: ReadonlyArray<VariantShare> }): string | null => {
  const { flag, variants, shares } = input;
  for (const { variant, percent } of shares) {
    if (!variants.includes(variant)) return `${flag} has no variant ${variant}: its variants are ${variants.join(', ')}`;
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) return `${variant}=${percent} is not a whole percent from 0 to 100`;
  }
  const named = shares.map((share) => share.variant);
  const twice = named.find((variant, i) => named.indexOf(variant) !== i);
  if (twice !== undefined) return `${twice} is given twice`;
  const total = shares.reduce((sum, share) => sum + share.percent, 0);
  return total === 100 ? null : `the shares add up to ${total}%, not 100%`;
};

/** One flag's rule from its share rows, in their order. */
const ruleOf = (rows: ReadonlyArray<ShareRow>): FlagRule => ({
  flag: rows[0]!.flag,
  on: rows[0]!.on,
  split: rows.map(({ variant, percent }) => ({ variant, percent })),
  changedAt: rows[0]!.changedAt,
});

const attempt = <A, E, R>(what: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, FlagRulesError, R> =>
  Effect.mapError(work, (error) => new FlagRulesError({ reason: `could not ${what}: ${databaseFailure(error)}` }));

/** The flag rules, in two tables of the watch's database: each rule, and each of its variants' shares. */
export class SqliteFlagRules implements IFlagRules {
  constructor(private readonly database: Database, private readonly now: () => number) {}

  *rules(): Effect.fn.Return<ReadonlyArray<FlagRule>, FlagRulesError> {
    const rows = yield* attempt('read the flag rules', this.database.execute(pipe(SHARES, Query.orderBy(flagRules.flag), Query.orderBy(flagShares.position))));
    return [...new Set(rows.map((row) => row.flag))].map((flag) => ruleOf(rows.filter((row) => row.flag === flag)));
  }

  *rule(flag: string): Effect.fn.Return<Option.Option<FlagRule>, FlagRulesError> {
    const rows = yield* attempt('read a flag rule', this.sharesOf(flag));
    return rows.length === 0 ? Option.none() : Option.some(ruleOf(rows));
  }

  *define(rule: Omit<FlagRule, 'changedAt'>): Effect.fn.Return<void, FlagRulesError> {
    const refused = refusalOf({ flag: rule.flag, variants: rule.split.map((share) => share.variant), shares: rule.split });
    if (refused !== null) return yield* Effect.fail(new FlagRulesError({ reason: `the rule defined for ${rule.flag} is not a split: ${refused}` }));
    const { database } = this;
    yield* attempt('define a flag rule', database.transaction(Effect.gen({ self: this }, function* () {
      if (rule.flag === DISPATCH_FLAG) {
        // Preserve bucket positions on enabled watches. A disabled watch sent every conversation to T3.
        const former = (yield* this.sharesOf(rule.flag)).find((share) => share.variant === 'harness');
        if (former !== undefined) {
          yield* database.execute(pipe(Query.delete(flagShares), Query.where(Query.and(Query.eq(flagShares.flag, rule.flag), Query.eq(flagShares.variant, former.variant)))));
          yield* database.execute(Query.insert(flagShares, { flag: rule.flag, variant: 'custom', percent: former.percent, position: former.position }));
        }
        const shares = yield* this.sharesOf(rule.flag);
        if (shares[0]?.on === false) {
          for (const { variant } of shares) yield* this.share({ flag: rule.flag, variant, percent: variant === T3_VARIANT ? 100 : 0 });
          yield* this.turn(rule.flag, true);
        }
      }
      const kept = yield* this.sharesOf(rule.flag);
      yield* database.execute(pipe(Query.insert(flagRules, { flag: rule.flag, enabled: rule.on, changed_at: this.now() }), Query.onConflict('flag', {})));
      const added = rule.split.filter((share) => !kept.some((one) => one.variant === share.variant));
      const next = Math.max(-1, ...kept.map((one) => one.position)) + 1;
      for (const [i, { variant, percent }] of added.entries()) {
        // A variant added to a kept rule starts at 0%, so the shares it was given still add up to 100.
        yield* database.execute(Query.insert(flagShares, { flag: rule.flag, variant, percent: kept.length === 0 ? percent : 0, position: next + i }));
      }
    })));
  }

  *change(change: FlagChange): Effect.fn.Return<FlagRule, FlagChangeRefused | FlagRulesError> {
    const { database } = this;
    const outcome = yield* attempt('change a flag rule', database.transaction(Effect.gen({ self: this }, function* (): Effect.fn.Return<FlagRule | string, unknown> {
      const kept = yield* this.sharesOf(change.flag);
      if (kept.length === 0) return `there is no flag ${change.flag}`;
      if (change.kind === 'turn') {
        if (change.flag === DISPATCH_FLAG) return dispatchAlwaysOn;
        yield* this.turn(change.flag, change.on);
      } else {
        const variants = kept.map((row) => row.variant);
        const refused = refusalOf({ flag: change.flag, variants, shares: change.split });
        if (refused !== null) return refused;
        // A variant the change leaves out gets no share.
        for (const variant of variants) yield* this.share({ flag: change.flag, variant, percent: change.split.find((share) => share.variant === variant)?.percent ?? 0 });
        yield* database.execute(pipe(Query.update(flagRules, { changed_at: this.now() }), Query.where(Query.eq(flagRules.flag, change.flag))));
      }
      return ruleOf(yield* this.sharesOf(change.flag));
    })));
    if (typeof outcome === 'string') return yield* Effect.fail(new FlagChangeRefused({ reason: outcome }));
    return outcome;
  }

  private sharesOf(flag: string) {
    return this.database.execute(pipe(SHARES, Query.where(Query.eq(flagRules.flag, flag)), Query.orderBy(flagShares.position)));
  }

  private share({ flag, variant, percent }: { readonly flag: string } & VariantShare) {
    return this.database.execute(pipe(Query.update(flagShares, { percent }), Query.where(Query.and(Query.eq(flagShares.flag, flag), Query.eq(flagShares.variant, variant)))));
  }

  private turn(flag: string, on: boolean) {
    return this.database.execute(pipe(Query.update(flagRules, { enabled: on, changed_at: this.now() }), Query.where(Query.eq(flagRules.flag, flag))));
  }
}
