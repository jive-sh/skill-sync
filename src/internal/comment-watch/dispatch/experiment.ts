/**
 * THE DISPATCH EXPERIMENT: each new conversation is given one route, by percentage, under the `skill-sync-dispatch-v1`
 * flag rule (`flags/`), and keeps it (`store/dispatch.ts`). The rule starts off, so every conversation is answered by the
 * route outside the experiment until the rule is turned on with `skill-sync flag on skill-sync-dispatch-v1`.
 */
import { Effect } from 'effect';
import type { FlagRule, IFeatureFlags } from '../flags/interface';

export const DISPATCH_FLAG = 'skill-sync-dispatch-v1';
/** The assignment of a conversation outside the experiment, and what the flag gives while its rule is off. */
export const OUTSIDE = 'off';

/** The rule the experiment starts with: off, with `variants` sharing new conversations as evenly as whole percents allow. Pure. */
export const startingRule = (variants: ReadonlyArray<string>): Omit<FlagRule, 'changedAt'> => ({
  flag: DISPATCH_FLAG,
  on: false,
  split: variants.map((variant, i) => ({ variant, percent: Math.floor(100 / variants.length) + (i < 100 % variants.length ? 1 : 0) })),
});

/** Which route a new conversation is given. */
export interface IDispatchExperiment {
  /** The variant the flag gives `conversation`, where that variant can run on this machine; else `off`. */
  assignmentOf(conversation: string): Effect.fn.Return<string>;
  /** Every assignment a run can carry here, `off` first: each gets its own metrics, zero included. */
  readonly assignments: ReadonlyArray<string>;
}

export class DispatchExperiment implements IDispatchExperiment {
  readonly assignments: ReadonlyArray<string>;

  constructor(private readonly input: { readonly flags: IFeatureFlags; readonly variants: ReadonlySet<string> }) {
    this.assignments = [OUTSIDE, ...input.variants];
  }

  *assignmentOf(conversation: string): Effect.fn.Return<string> {
    const variant = yield* this.input.flags.variant({ flag: DISPATCH_FLAG, subject: conversation, fallback: OUTSIDE });
    return this.input.variants.has(variant) ? variant : OUTSIDE;
  }
}
