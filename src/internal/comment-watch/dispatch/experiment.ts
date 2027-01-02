/** OpenFeature assigns each new conversation once. The watch keeps that assignment across changes to the split. */
import { Array as EffectArray, Option, Schema, type Effect } from 'effect';
import type { FlagRule, IFeatureFlags } from '../flags/interface';

export const DISPATCH_FLAG = 'skill-sync-dispatch-v1';
export const dispatchAlwaysOn = `${DISPATCH_FLAG} is always on. Use skill-sync flag split ${DISPATCH_FLAG} t3=100 to send all new conversations to T3.`;
export const T3_VARIANT = 't3';
export const DISPATCH_VARIANTS = [T3_VARIANT, 'native', 'custom'] as const;
export const Assignment = Schema.Union([Schema.Literals(DISPATCH_VARIANTS), Schema.TemplateLiteral(['slack:', Schema.String])]);
export type Assignment = typeof Assignment.Type;

export const startingRule = {
  flag: DISPATCH_FLAG,
  on: true,
  split: DISPATCH_VARIANTS.map((variant) => ({ variant, percent: variant === T3_VARIANT ? 100 : 0 })),
} satisfies Omit<FlagRule, 'changedAt'>;

export interface IDispatchExperiment {
  assignmentOf(conversation: string): Effect.fn.Return<Assignment>;
}

export class DispatchExperiment implements IDispatchExperiment {
  constructor(private readonly input: {
    readonly flags: IFeatureFlags;
    readonly variants: ReadonlySet<string>;
    /** What every new conversation is assigned where the workflow's harness is not T3; none leaves it to the flag split. */
    readonly named?: Assignment | undefined;
  }) {}

  *assignmentOf(conversation: string): Effect.fn.Return<Assignment> {
    const maybeNamed = Option.fromUndefinedOr(this.input.named);
    if (Option.isSome(maybeNamed)) return maybeNamed.value;
    const choice = yield* this.input.flags.variant({ flag: DISPATCH_FLAG, subject: conversation, fallback: T3_VARIANT });
    return Option.getOrElse(
      EffectArray.findFirst(DISPATCH_VARIANTS, (variant) => variant === choice && this.input.variants.has(variant)),
      () => T3_VARIANT,
    );
  }
}
