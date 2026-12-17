import type { Database } from 'bun:sqlite';
import { Effect, Option } from 'effect';
import { DISPATCH_FLAG, dispatchAlwaysOn, T3_VARIANT } from '../dispatch/experiment';
import { FlagChangeRefused, FlagRulesError, type FlagChange, type FlagRule, type IFlagRules, type VariantShare } from './interface';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS flag_rules (
    flag TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), changed_at REAL NOT NULL
  )`,
  // A variant's share of the subjects its flag splits. `position` fixes the order the shares are laid out in, so a
  // subject's bucket keeps its variant while the shares stay the same.
  `CREATE TABLE IF NOT EXISTS flag_shares (
    flag TEXT NOT NULL REFERENCES flag_rules (flag), variant TEXT NOT NULL,
    percent INTEGER NOT NULL CHECK (percent BETWEEN 0 AND 100), position INTEGER NOT NULL,
    PRIMARY KEY (flag, variant)
  )`,
];

interface ShareRow { readonly flag: string; readonly enabled: number; readonly changed_at: number; readonly variant: string; readonly percent: number }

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
  on: rows[0]!.enabled === 1,
  split: rows.map(({ variant, percent }) => ({ variant, percent })),
  changedAt: rows[0]!.changed_at,
});

/** The flag rules, in two tables of the watch's database: each rule, and each of its variants' shares. */
export class SqliteFlagRules implements IFlagRules {
  private readonly sql;

  constructor(private readonly db: Database, private readonly now: () => number) {
    for (const statement of SCHEMA) db.run(statement);
    this.sql = {
      all: db.query<ShareRow, []>(`SELECT r.flag, r.enabled, r.changed_at, s.variant, s.percent
        FROM flag_rules r JOIN flag_shares s USING (flag) ORDER BY r.flag, s.position`),
      one: db.query<ShareRow, [string]>(`SELECT r.flag, r.enabled, r.changed_at, s.variant, s.percent
        FROM flag_rules r JOIN flag_shares s USING (flag) WHERE r.flag = ? ORDER BY s.position`),
      addRule: db.query<null, [string, number, number]>('INSERT INTO flag_rules (flag, enabled, changed_at) VALUES (?, ?, ?) ON CONFLICT (flag) DO NOTHING'),
      addShare: db.query<null, [string, string, number]>(`INSERT INTO flag_shares (flag, variant, percent, position)
        VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(position) + 1, 0) FROM flag_shares WHERE flag = ?1)) ON CONFLICT (flag, variant) DO NOTHING`),
      turn: db.query<null, [number, number, string]>('UPDATE flag_rules SET enabled = ?, changed_at = ? WHERE flag = ?'),
      share: db.query<null, [number, string, string]>('UPDATE flag_shares SET percent = ? WHERE flag = ? AND variant = ?'),
      touch: db.query<null, [number, string]>('UPDATE flag_rules SET changed_at = ? WHERE flag = ?'),
    };
  }

  *rules(): Effect.fn.Return<ReadonlyArray<FlagRule>, FlagRulesError> {
    const rows = yield* this.attempt('read the flag rules', () => this.sql.all.all());
    return [...new Set(rows.map((row) => row.flag))].map((flag) => ruleOf(rows.filter((row) => row.flag === flag)));
  }

  *rule(flag: string): Effect.fn.Return<Option.Option<FlagRule>, FlagRulesError> {
    const rows = yield* this.attempt('read a flag rule', () => this.sql.one.all(flag));
    return rows.length === 0 ? Option.none() : Option.some(ruleOf(rows));
  }

  *define(rule: Omit<FlagRule, 'changedAt'>): Effect.fn.Return<void, FlagRulesError> {
    const refused = refusalOf({ flag: rule.flag, variants: rule.split.map((share) => share.variant), shares: rule.split });
    if (refused !== null) return yield* Effect.fail(new FlagRulesError({ reason: `the rule defined for ${rule.flag} is not a split: ${refused}` }));
    yield* this.attempt('define a flag rule', () => this.db.transaction(() => {
      if (rule.flag === DISPATCH_FLAG) {
        // Preserve bucket positions on enabled watches. A disabled watch sent every conversation to T3.
        this.db.query("UPDATE flag_shares SET variant = 'custom' WHERE flag = ? AND variant = 'harness'").run(rule.flag);
        if (this.sql.one.all(rule.flag)[0]?.enabled === 0) {
          this.db.query('UPDATE flag_shares SET percent = CASE WHEN variant = ? THEN 100 ELSE 0 END WHERE flag = ?').run(T3_VARIANT, rule.flag);
          this.sql.turn.run(1, this.now(), rule.flag);
        }
      }
      const fresh = this.sql.one.all(rule.flag).length === 0;
      this.sql.addRule.run(rule.flag, Number(rule.on), this.now());
      // A variant added to a kept rule starts at 0%, so the shares it was given still add up to 100.
      for (const { variant, percent } of rule.split) this.sql.addShare.run(rule.flag, variant, fresh ? percent : 0);
    }).immediate());
  }

  *change(change: FlagChange): Effect.fn.Return<FlagRule, FlagChangeRefused | FlagRulesError> {
    const outcome = yield* this.attempt('change a flag rule', () => this.db.transaction((): FlagRule | string => {
      const kept = this.sql.one.all(change.flag);
      if (kept.length === 0) return `there is no flag ${change.flag}`;
      if (change.kind === 'turn') {
        if (change.flag === DISPATCH_FLAG) return dispatchAlwaysOn;
        this.sql.turn.run(Number(change.on), this.now(), change.flag);
      } else {
        const variants = kept.map((row) => row.variant);
        const refused = refusalOf({ flag: change.flag, variants, shares: change.split });
        if (refused !== null) return refused;
        // A variant the change leaves out gets no share.
        for (const variant of variants) this.sql.share.run(change.split.find((share) => share.variant === variant)?.percent ?? 0, change.flag, variant);
        this.sql.touch.run(this.now(), change.flag);
      }
      return ruleOf(this.sql.one.all(change.flag));
    }).immediate());
    if (typeof outcome === 'string') return yield* Effect.fail(new FlagChangeRefused({ reason: outcome }));
    return outcome;
  }

  private attempt<A>(what: string, f: () => A): Effect.Effect<A, FlagRulesError> {
    return Effect.try({ try: f, catch: (e) => new FlagRulesError({ reason: `could not ${what}: ${e instanceof Error ? e.message : String(e)}` }) });
  }
}
