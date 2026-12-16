/**
 * THE GENERATIVE MODEL, for the steps that must write text: drafting a skill edit and writing a reply under a skill
 * version. Each call is a fresh, small request with only the text the step gives it: no tools, no settings, no history.
 */
import type { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Context, Data, type Effect } from 'effect';

/** What one call spent, as the model's API reported it, and its list price. */
export interface WriterSpend {
  readonly tool?: string;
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
  readonly earlierAttempts?: ReadonlyArray<WriterSpend>;
}

/** The JSON object in a writer's reply, from its first `{` to its last `}`: a model may wrap it in a code fence or a sentence. Pure. */
export const jsonIn = (text: string): string => text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);

export class WriterError extends Data.TaggedError('WriterError')<{ readonly reason: string }> {}

export interface IWriter {
  /**
   * `system` is the rules the text is written under (a skill version); `prompt` the one request. Fails with
   * `OutsideServiceUnavailable` where Claude could not do the work (a usage or rate limit, an overload, a CLI that
   * could not be started), which the workflow platform counts as no try; with `WriterError` for any other failure.
   */
  readonly write: (input: { readonly system: string; readonly prompt: string }) => Effect.fn.Return<Written, WriterError | OutsideServiceUnavailable>;
}

export class Writer extends Context.Service<Writer, IWriter>()('Writer') {}

export type WriterInput = Parameters<IWriter['write']>[0];

export type WriterAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: string; readonly retryAt?: number };

export interface WriterBackend extends IWriter {
  readonly tool: string;
  readonly model: string;
  available(): Promise<WriterAvailability>;
}
