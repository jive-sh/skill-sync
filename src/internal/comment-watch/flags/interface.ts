/**
 * FEATURE FLAGS: which variant a flag gives a subject (a conversation, for the dispatch experiment), evaluated through
 * OpenFeature (https://openfeature.dev) against rules kept in the watch's own database (`rules.ts`). Code that branches on
 * a flag depends only on `IFeatureFlags`; the rules are shown and changed with `skill-sync flag`.
 */
import { Context, Data, Schema, type Effect, type Option } from 'effect';

/** One variant's share of the subjects a flag splits, in whole percent. */
export interface VariantShare {
  readonly variant: string;
  readonly percent: number;
}

/** A flag's rule as it is kept: whether it splits new subjects now, and how. The shares add up to 100. */
export interface FlagRule {
  readonly flag: string;
  readonly on: boolean;
  readonly split: ReadonlyArray<VariantShare>;
  /** Unix seconds of the last change, or of the rule's creation. */
  readonly changedAt: number;
}

/** A rule as `skill-sync flag` shows it: with each of its variants this machine cannot run, and why. */
export interface ShownFlag extends FlagRule {
  readonly unavailable: ReadonlyArray<{ readonly variant: string; readonly reason: string }>;
}

/** A change `skill-sync flag` asks for: turning a rule on or off, or giving its variants new shares. Decoded where it reaches the daemon. */
export const FlagChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('turn'), flag: Schema.String, on: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal('split'), flag: Schema.String, split: Schema.Array(Schema.Struct({ variant: Schema.String, percent: Schema.Finite })) }),
]);
export type FlagChange = typeof FlagChange.Type;

/** A change that is not made, and why, in words for the person who asked for it. */
export class FlagChangeRefused extends Data.TaggedError('FlagChangeRefused')<{ readonly reason: string }> {}

/** The flag rules table could not be read or written. */
export class FlagRulesError extends Data.TaggedError('FlagRulesError')<{ readonly reason: string }> {}

/** The rules as they are kept, for the OpenFeature provider to read and `skill-sync flag` to show and change. */
export interface IFlagRules {
  rules(): Effect.fn.Return<ReadonlyArray<FlagRule>, FlagRulesError>;
  /** One flag's rule; none where no rule of it is kept. */
  rule(flag: string): Effect.fn.Return<Option.Option<FlagRule>, FlagRulesError>;
  /** Creates `rule` where no rule of its flag is kept yet; a kept rule stays as it is, apart from gaining any new variant at 0%. */
  define(rule: Omit<FlagRule, 'changedAt'>): Effect.fn.Return<void, FlagRulesError>;
  /** Makes `change`, or refuses it with why: an unknown flag, an unknown variant, or shares that are not whole percents adding up to 100. */
  change(change: FlagChange): Effect.fn.Return<FlagRule, FlagChangeRefused | FlagRulesError>;
}

export interface IFeatureFlags {
  /**
   * The variant `flag` gives `subject`, or `fallback` where the rule is off, missing or cannot be read. While a rule's
   * split stays the same, the same subject always gets the same variant.
   */
  variant(input: { readonly flag: string; readonly subject: string; readonly fallback: string }): Effect.fn.Return<string>;
}

export class FeatureFlags extends Context.Service<FeatureFlags, IFeatureFlags>()('FeatureFlags') {}
