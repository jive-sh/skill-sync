/**
 * THE GENERATIVE MODEL, for the steps that must write text: drafting a skill edit and writing a reply under a skill
 * version. Each call is a fresh, small request with only the text the step gives it: no tools, no settings, no history.
 */
import type { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Context, Data, Option, type Effect } from 'effect';
import type { ActivityModelWindow } from 'skill-sync-managed-runtime/activity';
import type { InferenceSubscriptionSetting } from './subscriptions';

/** What one call spent, as the model's API reported it, and its list price. */
export interface WriterSpend {
  readonly tool: Option.Option<string>;
  readonly model: string;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

export interface Written {
  readonly text: string;
  readonly spend: WriterSpend;
  readonly earlierAttempts: ReadonlyArray<WriterSpend>;
}

/** The JSON object in a writer's reply, from its first `{` to its last `}`: a model may wrap it in a code fence or a sentence. Pure. */
export const jsonIn = (text: string): string => text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);

export class WriterError extends Data.TaggedError('WriterError')<{ readonly reason: string }> {}

export interface IWriter {
  /**
   * `system` is the rules the text is written under (a skill version); `prompt` the one request. Fails with
   * `OutsideServiceUnavailable` where no subscription could do the work (a usage or rate limit, an overload, a sign-in, a
   * CLI that could not be started), which the workflow platform counts as no try; with `WriterError` for any other failure.
   */
  readonly write: (input: { readonly system: string; readonly prompt: string }) => Effect.fn.Return<Written, WriterError | OutsideServiceUnavailable>;
}

export class Writer extends Context.Service<Writer, IWriter>()('Writer') {}

export type WriterInput = Parameters<IWriter['write']>[0];

/** Whether a subscription may be tried now; `retryAt` (unix seconds) is the reset its limit states, until which it is skipped. */
export type WriterAvailability = {
  /** Only the CLI's live quota response carries the time its provider read began, in Unix milliseconds. */
  readonly observedAt: Option.Option<number>;
  /** The next quota reset that invalidates this reading, in unix seconds. */
  readonly validUntil: Option.Option<number>;
  readonly windows: Option.Option<readonly ActivityModelWindow[]>;
  /** Private provider value. Only the corresponding public plan name may leave the writer. */
  readonly planCode: Option.Option<string>;
} & (
  | { readonly available: true }
  | { readonly available: false; readonly reason: string; readonly retryAt: Option.Option<number>; readonly unauthorized: boolean }
);

export const WRITER_AVAILABILITY_DEFAULTS = {
  observedAt: Option.none<number>(),
  validUntil: Option.none<number>(),
  windows: Option.none<readonly ActivityModelWindow[]>(),
  planCode: Option.none<string>(),
} as const;

/** How to start an agent as an Agent Client Protocol agent over stdio (https://agentclientprotocol.com/protocol/v1/transports). */
export interface AcpLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The agent's whole environment: the account it runs as, and nothing else of the daemon's. */
  readonly env: Readonly<Record<string, string>>;
}

export interface UsageObservation {
  readonly observedAt: number;
  readonly signal: AbortSignal;
}

/**
 * ONE INFERENCE SUBSCRIPTION: one provider's CLI on one account, asking for one model. Every agent step reaches a model only
 * through one of these, picked by code in the configured order (`selectWriter`), never by the step.
 */
export interface InferenceSubscription extends IWriter {
  /** The name its calls and refusals are recorded under (`subscriptionName`). */
  readonly tool: string;
  /** The provider whose CLI runs it, as the settings name it. */
  readonly provider: InferenceSubscriptionSetting['provider'];
  readonly model: string;
  /** Whether it may be tried now: signed in, and no limit its account reports used up. */
  available(observation: Option.Option<UsageObservation>): Promise<WriterAvailability>;
  /** The same account as an ACP agent, for the agent harness; none where its adapter cannot start here (`acpAdapterLaunch`). */
  acpAgent(): Option.Option<AcpLaunch>;
}
