import { Option, Schema } from 'effect';
import { replyRefusal } from '../../protocol';
import { reportInstructions } from './approval';

/** Only fields exposed to the delegating thread by task_status and t3_thread_read. */
const Id = Schema.NonEmptyString.check(Schema.isPattern(/^[^\s]+$/));
const Status = Schema.Literals(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted']);
const Report = Schema.fromJsonString(Schema.Struct({
  attempt: Schema.Finite,
  task: Schema.Struct({
    taskId: Id, childNodeId: Id, childThreadId: Id, childRunId: Id, providerInstanceId: Id, status: Status,
    hasPendingQuestion: Schema.Boolean, pendingApproval: Schema.NullOr(Schema.Struct({ requestId: Id })),
    hasPendingChildRuns: Schema.Boolean, workState: Schema.Literals(['working', 'waiting_for_children', 'result_available']),
    latestTerminalRunId: Schema.NullOr(Id),
  }),
  thread: Schema.Struct({
    threadId: Id, parentThreadId: Id, relationshipToParent: Schema.Literal('subagent'), projectId: Id, providerInstanceId: Id, activeRunId: Schema.NullOr(Id),
    latestRunId: Id, pendingRequestCount: Schema.Finite, status: Status, archived: Schema.Boolean, settled: Schema.Boolean,
  }),
  verified: Schema.optionalKey(Schema.String),
  threadTitle: Schema.optionalKey(Schema.Unknown),
}));

export interface Worker {
  readonly attempt: number;
  readonly owner: string;
  readonly task: string;
  readonly node: string;
  readonly provider: string;
  readonly thread: string;
  readonly run: string;
  readonly state: 'queued' | 'running' | 'waiting' | 'failed' | 'cancelled' | 'interrupted' | 'completed';
}
export interface WorkerReport {
  readonly worker: Worker;
  readonly threadTitle?: string;
  readonly verified?: { readonly words: string; readonly commit: string; readonly evidence: string };
}

const decode = Schema.decodeUnknownOption(Report);
// Keep the result in a single Discord message, including the bot prefix and timing footer.
const MAX_COMPLETION_LENGTH = 1700;
const completion = /^- Done in (https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[a-f\d]{40})\. [^\n]+\r?\n- The \[[^\]\n]+\]\((https:\/\/[^\s)]+)\) passed\.$/i;

/** A running task may be in a long CI wait. Only a terminal failure with no live or blocked work permits a retry. */
export const workerReport = (input: { readonly text: string; readonly project: string }): WorkerReport | { readonly refused: string } => {
  const decoded = decode(input.text);
  if (Option.isNone(decoded)) return { refused: 'send the attempt, task_status and t3_thread_read.thread as JSON for this Discord approval' };
  const { attempt, task, thread, verified } = decoded.value;
  const terminal = ['failed', 'cancelled', 'completed', 'interrupted'].includes(task.status);
  if (thread.projectId !== input.project || thread.threadId !== task.childThreadId || thread.providerInstanceId !== task.providerInstanceId ||
      thread.latestRunId !== task.childRunId || thread.status !== task.status ||
      (terminal ? thread.activeRunId !== null || (task.latestTerminalRunId !== null && task.latestTerminalRunId !== task.childRunId)
        : thread.activeRunId !== task.childRunId)) return { refused: 'the task and current T3 worker run do not match' };
  const waiting = task.hasPendingQuestion || task.pendingApproval !== null || thread.pendingRequestCount !== 0 ||
    task.hasPendingChildRuns || task.workState === 'waiting_for_children' || thread.archived || thread.settled ||
    (terminal && task.workState !== 'result_available');
  const worker: Worker = {
    attempt, owner: thread.parentThreadId, task: task.taskId, node: task.childNodeId, provider: task.providerInstanceId,
    thread: task.childThreadId, run: task.childRunId,
    state: task.status === 'cancelled' || task.status === 'interrupted' ? task.status : waiting ? 'waiting' : task.status,
  };
  if (verified === undefined) {
    const { threadTitle } = decoded.value;
    return worker.state === 'running' && typeof threadTitle === 'string' ? { worker, threadTitle } : { worker };
  }
  const words = verified.trim();
  const match = completion.exec(words);
  if (worker.state !== 'completed' || match === null || URL.parse(match[2]!) === null || URL.parse(match[2]!)?.pathname === '/' || match[2]!.startsWith(match[1]!) || words.length > MAX_COMPLETION_LENGTH) {
    return { refused: 'verified completion requires a finished task, a full commit link and a separate passing check formatted as "- The [checks](https://…) passed."' };
  }
  const why = replyRefusal(words);
  if (why !== null) return { refused: why };
  return { worker, verified: { words, commit: match[1]!, evidence: match[2]! } };
};

export const recoveryMessage = (input: { readonly key: string; readonly url: string; readonly worker: Worker; readonly delivery: string }) => {
  const { key, url, worker, delivery } = input;
  return [
    `Forward this recovery to the owning topical thread ${worker.owner} using t3_thread_send mode queue with clientRequestId ${delivery}-owner. Only that parent may inspect task_status for ${worker.task}.`,
    `Resume only the approved work at ${url}. Check task_status and t3_thread_read on ${worker.thread} first. Run ${worker.run} must still be the latest failed run, with no active run, pending request, queued work, cancellation or later attempt. Never interrupt live work. If uncertain, stop.`,
    `Use t3_thread_send on that same child thread in queue mode with clientRequestId ${delivery}. Reconcile partial changes and CI before continuing. Reuse the returned taskId on retries. Do not repeat the start message.`,
    reportInstructions(worker.attempt + 1),
    `Report with skill-sync reply ${key} <file>.`,
  ].join('\n');
};
