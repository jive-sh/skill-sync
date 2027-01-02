import { describeFailure } from '@jive-sh/workflow-platform';
import { Option, Predicate } from 'effect';
import type { FeedbackToSend } from './feedback/outbox';
import type { FinishedTurn } from './managed-wait';

type SendFeedback = (item: FeedbackToSend) => Promise<{ readonly task: string }>;

interface ManagedConnection {
  readonly sendFeedback: SendFeedback;
  /** True when the platform took a step, even if the step failed and was reported. */
  workOnce(): Promise<boolean>;
}

export type ManagedOperation = 'connection' | 'feedback' | 'work';

const MAX_REFUSAL_CHARACTERS = 500;

/**
 * The organization's own refusal a Convex error carries (`{ tag, message }`): a production deployment answers every
 * error with only "[Request ID: …] Server Error", and the reason travels in the error's `data`, which `describeFailure`
 * leaves out. Any other data is left out too, since it could hold anything.
 */
const refusalOf = (error: object): string => {
  if (!('data' in error) || !Predicate.isObject(error['data'])) return '';
  const data = error['data'];
  if (!('tag' in data) || !('message' in data)) return '';
  if (typeof data['tag'] !== 'string' || typeof data['message'] !== 'string') return '';
  return ` (${`${data['tag']}: ${data['message']}`.slice(0, MAX_REFUSAL_CHARACTERS)})`;
};

/**
 * A failure as one line, with each cause it wraps: `describeFailure` leaves out a `cause` kept off an error's fields,
 * as Effect's tagged errors keep it, and printed the platform's failed call as only `PlatformCallFailed: call=take`.
 */
export const describeManagedFailure = (error: unknown): string => {
  let text = describeFailure(error) + (Predicate.isObject(error) ? refusalOf(error) : '');
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (!Predicate.isObject(current) || !('cause' in current)
      || Object.prototype.propertyIsEnumerable.call(current, 'cause')) break;
    const maybeCause = Option.fromUndefinedOr(current['cause']);
    if (Option.isNone(maybeCause)) break;
    current = maybeCause.value;
    text += `; cause: ${describeFailure(current)}`;
    if (Predicate.isObject(current)) text += refusalOf(current);
  }
  return text;
};

export const runManagedWorker = async (input: {
  readonly signal: AbortSignal;
  /**
   * Waits for the next turn, after one that delivered nothing: `turn` says whether a call failed and whether it took a
   * step, since a live wait sees whether another task waits once a step ends.
   */
  readonly wait: (signal: AbortSignal, turn: FinishedTurn) => Promise<void>;
  readonly connect: () => Promise<ManagedConnection>;
  readonly deliverNext: (send: SendFeedback) => Promise<boolean>;
  readonly onUnavailable: (operation: ManagedOperation) => void;
  /** Called on an operation's first failure and again only when its reason changes, so a failure repeated every turn reaches the log once. */
  readonly onFailing: (failure: { readonly operation: ManagedOperation; readonly cause: string }) => void;
  /** Called on an operation's first success after failures, with the last failure's reason. */
  readonly onRecovered: (recovery: { readonly operation: ManagedOperation; readonly lastFailure: string }) => void;
}): Promise<void> => {
  const lastFailure: Record<ManagedOperation, Option.Option<string>> = { connection: Option.none(), feedback: Option.none(), work: Option.none() };
  const failed = (operation: ManagedOperation, error: unknown) => {
    const cause = describeManagedFailure(error);
    // Convex names each failed call by its own request ID, so the same refusal read as a new reason every turn: the take
    // refused for an uninstalled workflow reached the log 555 times on 2026-12-14. The reason is the text without it.
    const reason = cause.replace(/\[Request ID: [^\]]*\] /g, '');
    if (!Option.contains(lastFailure[operation], reason)) input.onFailing({ operation, cause });
    lastFailure[operation] = Option.some(reason);
    input.onUnavailable(operation);
  };
  const succeeded = (operation: ManagedOperation) => {
    const maybeFailure = lastFailure[operation];
    if (Option.isSome(maybeFailure)) input.onRecovered({ operation, lastFailure: maybeFailure.value });
    lastFailure[operation] = Option.none();
  };

  while (!input.signal.aborted) {
    let connection: ManagedConnection;
    try {
      connection = await input.connect();
    } catch (error) {
      failed('connection', error);
      if (!input.signal.aborted) await input.wait(input.signal, { failed: true, worked: false });
      continue;
    }
    succeeded('connection');
    if (input.signal.aborted) return;

    // Give queued managed work a turn even when an intake item is still waiting for its receipt.
    let sent = false;
    let turnFailed = false;
    try {
      sent = await input.deliverNext(connection.sendFeedback);
      succeeded('feedback');
    } catch (error) {
      failed('feedback', error);
      turnFailed = true;
    }
    if (input.signal.aborted) return;

    let worked = false;
    try {
      worked = await connection.workOnce();
      succeeded('work');
    } catch (error) {
      failed('work', error);
      turnFailed = true;
    }
    if (!input.signal.aborted && !sent) await input.wait(input.signal, { failed: turnFailed, worked });
  }
};
