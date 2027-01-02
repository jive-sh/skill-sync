import { ErrorCode, StandardResolutionReasons, type EvaluationContext, type JsonValue, type Provider, type ResolutionDetails } from '@openfeature/server-sdk';
import { Effect, Option } from 'effect';
import { createHash } from 'node:crypto';
import type { FlagRule, IFlagRules } from './interface';

/**
 * A subject's bucket for a flag, 0 to 99: the same flag and subject always land in the same bucket, and each flag's
 * buckets are independent of every other flag's. Pure.
 */
export const bucketOf = (input: { readonly flag: string; readonly subject: string }): number =>
  createHash('sha256').update(`${input.flag}\n${input.subject}`).digest().readUInt32BE(0) % 100;

/** The variant whose share covers `bucket`, the shares laid end to end in their order; none where they cover less. Pure. */
export const variantAt = (input: { readonly rule: FlagRule; readonly bucket: number }): Option.Option<string> => {
  let end = 0;
  for (const { variant, percent } of input.rule.split) {
    end += percent;
    if (input.bucket < end) return Option.some(variant);
  }
  return Option.none();
};

const mismatch = <T>(value: T): ResolutionDetails<T> =>
  ({ value, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TYPE_MISMATCH, errorMessage: 'every flag rule here gives a string variant' });

/**
 * OpenFeature's provider over the flag rules in the watch's database. A string flag whose rule is on gives the variant
 * of the evaluation's targeting key by percentage (OpenFeature's `SPLIT`); a rule that is off gives the default
 * (`DISABLED`). Each evaluation reads the rule as it is kept, so `skill-sync flag` takes effect without a restart.
 */
export class SqliteFlagProvider implements Provider {
  readonly metadata = { name: 'skill-sync flag rules' } as const;
  readonly runsOn = 'server' as const;

  constructor(private readonly rules: IFlagRules) {}

  async resolveStringEvaluation(flagKey: string, defaultValue: string, context: EvaluationContext): Promise<ResolutionDetails<string>> {
    const maybeRule = await Effect.runPromise(Effect.gen(() => this.rules.rule(flagKey)));
    if (Option.isNone(maybeRule)) return { value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.FLAG_NOT_FOUND, errorMessage: `no rule of ${flagKey} is kept` };
    const rule = maybeRule.value;
    if (!rule.on) return { value: defaultValue, reason: StandardResolutionReasons.DISABLED };
    const maybeSubject = Option.filter(Option.fromUndefinedOr(context.targetingKey), (value) => value !== '');
    if (Option.isNone(maybeSubject)) return { value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TARGETING_KEY_MISSING };
    const maybeVariant = variantAt({ rule, bucket: bucketOf({ flag: flagKey, subject: maybeSubject.value }) });
    if (Option.isNone(maybeVariant)) return { value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.PARSE_ERROR, errorMessage: `the shares of ${flagKey} do not add up to 100%` };
    return { value: maybeVariant.value, variant: maybeVariant.value, reason: StandardResolutionReasons.SPLIT };
  }

  async resolveBooleanEvaluation(_flagKey: string, defaultValue: boolean): Promise<ResolutionDetails<boolean>> { return mismatch(defaultValue); }
  async resolveNumberEvaluation(_flagKey: string, defaultValue: number): Promise<ResolutionDetails<number>> { return mismatch(defaultValue); }
  async resolveObjectEvaluation<T extends JsonValue>(_flagKey: string, defaultValue: T): Promise<ResolutionDetails<T>> { return mismatch(defaultValue); }
}
