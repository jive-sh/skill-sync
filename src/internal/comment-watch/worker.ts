import { imageDraft, type ImagePlacement } from './images';
import { Array as EffectArray, Option, Schema } from 'effect';
import { blockedRefusal, MAX_PROGRESS_SENTENCES, PROGRESS_REPORT_WITHIN_SECONDS, progressRefusal } from './progress';
import { MODEL_LINE, replyRefusal, withStatedModel } from './protocol';

export type WorkerSource = 'discord' | 'slack';
export const isWorkerSource = (source: string): source is WorkerSource => source === 'discord' || source === 'slack';

/** The owner copies delegate_task or task_status alongside the child from t3_thread_read. */
const Id = Schema.NonEmptyString.check(Schema.isPattern(/^[^\s]+$/));
export const WorkerState = Schema.Literals(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted']);
const Report = Schema.fromJsonString(Schema.Struct({
  attempt: Schema.Finite,
  task: Schema.Struct({
    taskId: Id, childNodeId: Id, childThreadId: Id, childRunId: Id, providerInstanceId: Id,
    status: Schema.Union([WorkerState, Schema.Literal('starting')]),
    hasPendingQuestion: Schema.Boolean, pendingApproval: Schema.NullOr(Schema.Struct({ requestId: Id })),
    hasPendingChildRuns: Schema.Boolean, workState: Schema.Literals(['working', 'waiting_for_children', 'result_available']),
    latestTerminalRunId: Schema.NullOr(Id), latestTerminalStatus: Schema.optionalKey(Schema.NullOr(WorkerState)),
  }),
  thread: Schema.Struct({
    threadId: Id, parentThreadId: Id, relationshipToParent: Schema.Literal('subagent'), projectId: Id, providerInstanceId: Id, activeRunId: Schema.NullOr(Id),
    latestRunId: Id, pendingRequestCount: Schema.Finite, status: WorkerState, archived: Schema.Boolean, settled: Schema.Boolean,
  }),
  verified: Schema.optionalKey(Schema.Unknown),
  progress: Schema.optionalKey(Schema.String),
  blocked: Schema.optionalKey(Schema.String),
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
  readonly state: typeof WorkerState.Type;
}
/**
 * The states of a worker whose turn runs, waiting on one of its own requests included: its plan gets a check-in each hour
 * (`progress.ts`), and any other state ends them.
 */
export const AT_WORK: readonly [Worker['state'], ...ReadonlyArray<Worker['state']>] = ['running', 'waiting'];

export interface WorkerReport {
  readonly worker: Worker;
  /** The run the task started in its child thread. Any other run in `worker.run` is a later one there, going on or ended. */
  readonly firstRun: string;
  readonly threadTitle?: string;
  readonly verified?: { readonly words: string; readonly images?: ReadonlyArray<ImagePlacement>; readonly commit: string; readonly evidence: string };
  /** The bullets of the hour's check-in, which the watch asked for (`progress.ts`): what was finished and what remains. */
  readonly progress?: string;
  /** The bullets of a Blocked post (`progress.ts`): the worker's turn ended on a decision only the person can make. */
  readonly blocked?: string;
  /** With words to post (`verified`, `progress` or `blocked`): the model their last line names, or none where it names none. */
  readonly statedModel?: Option.Option<string>;
}

const decode = Schema.decodeUnknownOption(Report);
/** The statuses of a task or run that has ended. */
const ENDED: ReadonlyArray<typeof WorkerState.Type> = ['failed', 'cancelled', 'completed', 'interrupted'];
// Keep a reported post, a result or a check-in, in a single Discord message, including the bot prefix and timing footer.
const MAX_REPORTED_POST_LENGTH = 1700;
const completion = /^- Done in (https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[a-f\d]{40})\. [^\n]+\r?\n- The \[[^\]\n]+\]\((https:\/\/[^\s)]+)\) passed\.$/i;

const requestId = (source: WorkerSource, key: string) => `${source}-${key}-1`;

const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr);

// T3 encodes the MCP command in both IDs. Its command scope is opaque and differs from the parent thread ID.
const matchesAssignment = (source: WorkerSource, key: string, task: Pick<typeof Report.Type['task'], 'taskId' | 'childNodeId' | 'childThreadId'>) =>
  Option.exists(
    Option.fromNullOr(/^node:(delegated-task:command%3Amcp%3A[^%:]+%3Adelegate-task%3A(.+))$/.exec(task.taskId)),
    (match) => Option.contains(captureAt(match, 2), requestId(source, key)) &&
      task.childNodeId === task.taskId &&
      Option.exists(captureAt(match, 1), (suffix) => task.childThreadId === 'thread:' + suffix),
  );

/** Only runs whose IDs encode this child have a comparable ordinal. */
export const runOrdinalOption = (thread: string, run: string): Option.Option<number> => {
  const prefix = `run:thread:${encodeURIComponent(thread)}:ordinal:`;
  if (!run.startsWith(prefix)) return Option.none();
  const suffix = run.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(suffix)) return Option.none();
  const ordinal = Number(suffix);
  return Number.isSafeInteger(ordinal) ? Option.some(ordinal) : Option.none();
};

/** Only runs whose IDs encode this child have a comparable ordinal. */
export const runOrdinal = (thread: string, run: string): number =>
  Option.getOrElse(runOrdinalOption(thread, run), () => NaN);

/**
 * A task can finish before the parent reports its Claim. Accept that result only for the exact delegation this approval
 * requested, with both runs in that child. This never turns a completed worker into a running one or invents a start time.
 */
export const confirmsAssignment = ({ source, key, report, recovery }: {
  readonly source: WorkerSource; readonly key: string; readonly report: WorkerReport; readonly recovery?: string | null;
}) => {
  const { worker, firstRun } = report;
  const inOrder = Option.exists(
    Option.zipWith(runOrdinalOption(worker.thread, worker.run), runOrdinalOption(worker.thread, firstRun), (current, first) => current >= first),
    Boolean,
  );
  if (worker.state !== 'completed' || !inOrder) return false;
  if (worker.attempt === 1) {
    return matchesAssignment(source, key, { taskId: worker.task, childNodeId: worker.node, childThreadId: worker.thread });
  }
  // A recovery targets the existing child. The store checks the previous attempt's failure, owner and thread. Its
  // thread-send operation must match exactly, even for a later correction of that attempt's result.
  const maybeRecovery = Option.filter(Option.fromNullishOr(recovery), (value) => value !== '');
  const maybeCommand = Option.flatMap(
    Option.fromNullOr(/^node:delegated-task:command%3Amcp%3A[^%:]+%3Athread-send%3A(.+)$/.exec(worker.task)),
    (match) => captureAt(match, 1),
  );
  return Option.isSome(maybeRecovery) && Option.contains(maybeCommand, maybeRecovery.value) &&
    (worker.node === worker.task || worker.node === worker.thread.replace(/^thread:/, 'node:'));
};

/** A running task may be in a long CI wait. Only a terminal failure with no live or blocked work permits a retry. */
export const workerReport = (input: { readonly text: string; readonly project: string; readonly source: WorkerSource; readonly key: string }): WorkerReport | { readonly refused: string } => {
  const decoded = decode(input.text);
  if (Option.isNone(decoded)) return { refused: `send the attempt, structured task and t3_thread_read.thread as JSON for this ${input.source === 'discord' ? 'Discord' : 'Slack'} approval` };
  const { attempt, task, thread, verified, progress, blocked } = decoded.value;
  if (input.source === 'slack' && attempt === 1 && !matchesAssignment(input.source, input.key, task)) {
    return { refused: 'the T3 task does not match this Slack approval’s clientRequestId' };
  }
  const maybePendingApproval = Option.fromNullOr(task.pendingApproval);
  const maybeLatestTerminalRunId = Option.fromNullOr(task.latestTerminalRunId);
  const maybeLatestTerminalStatus = Option.fromNullishOr(task.latestTerminalStatus);
  const hasExplicitNullTerminalStatus = Option.exists(
    Option.fromUndefinedOr(task.latestTerminalStatus),
    (terminalStatus) => Option.isNone(Option.fromNullOr(terminalStatus)),
  );
  const maybeActiveRunId = Option.fromNullOr(thread.activeRunId);
  // A launch receipt describes the instant before work began. Only the fresh thread can establish a running Claim.
  const switched = thread.providerInstanceId !== task.providerInstanceId;
  if ((task.status === 'starting' || switched) && (input.source !== 'discord' || attempt !== 1 ||
      !matchesAssignment(input.source, input.key, task) || !Option.contains(runOrdinalOption(thread.threadId, task.childRunId), 1) ||
      thread.parentThreadId === thread.threadId || task.hasPendingQuestion || Option.isSome(maybePendingApproval) || thread.archived)) {
    return { refused: 'the task does not confirm this Discord assignment' };
  }
  if (task.status === 'starting' && (task.workState !== 'working' || task.hasPendingChildRuns ||
      Option.isSome(maybeLatestTerminalRunId) || !hasExplicitNullTerminalStatus || thread.settled ||
      thread.pendingRequestCount !== 0 || thread.status !== 'running' || switched)) {
    return { refused: 'the launch receipt needs its active running child before a Claim' };
  }
  const taskStatus = task.status === 'starting' ? 'running' : task.status;
  const terminal = ENDED.includes(taskStatus);
  // T3 never reopens a task. A follow-up sent into the same child, such as the person's answer to a Blocked post, runs later
  // in its thread: while it runs it is the thread's active and latest run, a pending child run of a task that still shows its
  // first run's end, and once it ends it is the task's latest terminal run. Before any of these, a report is of the first
  // run, the one its Claim names.
  const maybeFollowUp = Option.filter(
    maybeActiveRunId,
    (activeRunId) => terminal && task.hasPendingChildRuns && activeRunId === thread.latestRunId && activeRunId !== task.childRunId,
  );
  const run = Option.getOrElse(
    Option.orElse(maybeFollowUp, () => (terminal ? maybeLatestTerminalRunId : Option.none())),
    () => task.childRunId,
  );
  // The reported run's own status, which for a later run is not the task's.
  const status = Option.match(maybeFollowUp, {
    onSome: () => thread.status,
    onNone: () => (run !== task.childRunId ? Option.getOrElse(maybeLatestTerminalStatus, () => taskStatus) : taskStatus),
  });
  const ended = ENDED.includes(status);
  // What task_status confirms of that run: an ended run is its latest terminal run, with that status, and a run going on is
  // either the task's own still working, or a later one.
  const confirmed = Option.isSome(maybeFollowUp) || (terminal
    ? Option.isSome(maybeLatestTerminalRunId) && Option.contains(maybeLatestTerminalStatus, status)
    : task.workState !== 'result_available');
  const maybeVerified = Option.fromUndefinedOr(verified);
  const maybeProgress = Option.fromUndefinedOr(progress);
  const maybeBlocked = Option.fromUndefinedOr(blocked);
  if (!confirmed && (input.source === 'slack' || thread.settled || Option.isSome(maybeVerified) || Option.isSome(maybeBlocked))) {
    return { refused: 'the task does not confirm this worker run' };
  }
  const activeRunMatches = ended ? Option.isNone(maybeActiveRunId) : Option.contains(maybeActiveRunId, run);
  if (thread.projectId !== input.project || thread.threadId !== task.childThreadId ||
      thread.latestRunId !== run || thread.status !== status || !activeRunMatches) {
    return { refused: 'the task and current T3 worker run do not match' };
  }
  // A resumed child can change providers. The original task keeps its provider and must corroborate the newer run.
  if (switched) {
    const maybeCurrent = runOrdinalOption(thread.threadId, run);
    const maybeLast = Option.flatMap(maybeLatestTerminalRunId, (id) => runOrdinalOption(thread.threadId, id));
    const corroborated = Option.isSome(maybeFollowUp)
      ? AT_WORK.includes(status) && !thread.settled &&
        Option.exists(Option.zipWith(maybeLast, maybeCurrent, (last, current) => last < current && (last !== 1 || Option.contains(maybeLatestTerminalStatus, task.status))), Boolean)
      : ended && !task.hasPendingChildRuns &&
        Option.exists(Option.zipWith(maybeLast, maybeCurrent, (last, current) => last === current), Boolean);
    if (task.status !== 'completed' || task.workState !== 'result_available' || !confirmed || !Option.exists(maybeCurrent, (current) => current > 1) ||
        !Option.exists(maybeLatestTerminalStatus, (terminalStatus) => ENDED.includes(terminalStatus)) || !corroborated) {
      return { refused: 'the original task does not confirm a later run in this child' };
    }
  }
  // Settling a T3 thread hides it in the UI. Only the task's own confirmed terminal result can establish completion.
  // A pending request, another run, or archival still prevents a Blocked or verified report.
  const settledWithoutResult = thread.settled && !(terminal && confirmed && status === 'completed');
  // A later run is itself the task's pending child run, and the task, ended, shows no question or approval of the child's.
  const waiting = Option.isSome(maybeFollowUp) ? thread.pendingRequestCount !== 0 || thread.archived || thread.settled
    : task.hasPendingQuestion || Option.isSome(maybePendingApproval) || thread.pendingRequestCount !== 0 ||
      task.hasPendingChildRuns || task.workState === 'waiting_for_children' || thread.archived || settledWithoutResult ||
      (terminal && task.workState !== 'result_available');
  const worker: Worker = {
    attempt, owner: thread.parentThreadId, task: task.taskId, node: task.childNodeId, provider: task.providerInstanceId,
    thread: task.childThreadId, run,
    state: status === 'cancelled' || status === 'interrupted' ? status : waiting ? 'waiting' : status,
  };
  const firstRun = task.childRunId;
  if ([maybeProgress, maybeBlocked, maybeVerified].filter(Option.isSome).length > 1) {
    return { refused: 'a report gives one of "progress", "blocked" and "verified" at most' };
  }
  if (Option.isSome(maybeBlocked)) {
    // A Blocked report ends the worker's turn: it comes once the child's run has ended, and is no Done.
    if (worker.state !== 'completed') return { refused: `the worker is ${worker.state}: a Blocked report ends its turn, so send it with the task's state once that turn has ended` };
    const { words, maybeModel } = withStatedModel(maybeBlocked.value.trim());
    const maybeWhy = Option.fromNullOr(blockedRefusal(words));
    if (Option.isSome(maybeWhy)) return { refused: maybeWhy.value };
    if (words.length > MAX_REPORTED_POST_LENGTH) return { refused: `a Blocked report holds at most ${MAX_REPORTED_POST_LENGTH} characters, and this one holds ${words.length}` };
    return { worker, firstRun, blocked: words, statedModel: maybeModel };
  }
  if (Option.isSome(maybeProgress)) {
    if (!AT_WORK.includes(worker.state)) return { refused: `the worker is ${worker.state}: report that without "progress"` };
    const { words, maybeModel } = withStatedModel(maybeProgress.value.trim());
    const maybeWhy = Option.fromNullOr(progressRefusal(words));
    if (Option.isSome(maybeWhy)) return { refused: maybeWhy.value };
    if (words.length > MAX_REPORTED_POST_LENGTH) return { refused: `a check-in holds at most ${MAX_REPORTED_POST_LENGTH} characters, and this one holds ${words.length}` };
    return { worker, firstRun, progress: words, statedModel: maybeModel };
  }
  if (Option.isNone(maybeVerified)) {
    const { threadTitle } = decoded.value;
    return worker.state === 'running' && typeof threadTitle === 'string' ? { worker, firstRun, threadTitle } : { worker, firstRun };
  }
  const verifiedValue = maybeVerified.value;
  const maybeDraft = typeof verifiedValue === 'string' ? Option.none() : Option.some(imageDraft(verifiedValue));
  if (Option.isSome(maybeDraft)) {
    if ('refused' in maybeDraft.value) return { refused: maybeDraft.value.refused };
    if (Option.isSome(Option.fromUndefinedOr(maybeDraft.value.threadTitle))) return { refused: 'Only a running Claim can suggest a thread title.' };
  }
  const rawWords = Option.match(maybeDraft, {
    onNone: () => (typeof verifiedValue === 'string' ? verifiedValue.trim() : ''),
    onSome: (draft) => ('refused' in draft ? '' : draft.text),
  });
  const { words, maybeModel } = withStatedModel(rawWords);
  const maybeCompletion = Option.flatMap(
    Option.fromNullOr(completion.exec(words)),
    (match) => Option.zipWith(captureAt(match, 1), captureAt(match, 2), (commit, evidence) => ({ commit, evidence })),
  );
  const validCompletion = Option.filter(
    maybeCompletion,
    ({ commit, evidence }) => Option.exists(Option.fromNullOr(URL.parse(evidence)), (parsed) => parsed.pathname !== '/') && !evidence.startsWith(commit),
  );
  if (worker.state !== 'completed' || Option.isNone(validCompletion) || words.length > MAX_REPORTED_POST_LENGTH) {
    return { refused: 'verified completion requires a finished task, a full commit link and a separate passing check formatted as "- The [checks](https://…) passed."' };
  }
  const maybeWhy = Option.fromNullOr(replyRefusal(words));
  if (Option.isSome(maybeWhy)) return { refused: maybeWhy.value };
  const maybeImages = Option.flatMap(maybeDraft, (draft) => ('refused' in draft ? Option.none() : Option.some(draft.images)));
  return {
    worker, firstRun,
    verified: {
      words,
      ...Option.match(maybeImages, { onNone: () => ({}), onSome: (images) => ({ images }) }),
      commit: validCompletion.value.commit,
      evidence: validCompletion.value.evidence,
    },
    statedModel: maybeModel,
  };
};

export const recoveryMessage = (input: { readonly key: string; readonly url: string; readonly worker: Worker; readonly delivery: string; readonly reminder?: string }) => {
  const { key, url, worker, delivery } = input;
  const request = Option.getOrElse(Option.fromUndefinedOr(input.reminder), () => delivery);
  return [
    `Forward this recovery to the owning topical thread ${worker.owner} using t3_thread_send mode auto with clientRequestId ${request}-owner. Only that parent may inspect task_status for ${worker.task}.`,
    `Resume only the approved work at ${url}. Check task_status and t3_thread_read on ${worker.thread} first. Run ${worker.run} must still be the latest failed run, with no active run, pending request, queued work, cancellation or later attempt. Never interrupt live work. If uncertain, stop.`,
    `Use t3_thread_send on that same child thread in queue mode with clientRequestId ${delivery}. Reconcile partial changes and CI before continuing. Reuse the returned taskId on retries. Do not repeat the start message.`,
    reportInstructions(worker.attempt + 1),
    `Report with skill-sync reply ${key} <file>.`,
  ].join('\n');
};

/**
 * What the owning parent is asked each hour its worker runs (`progress.ts`): a worker report of the worker's state now, with
 * the bullets of the hour's check-in written from that state.
 */
export const progressRequestMessage = (input: { readonly key: string; readonly url: string; readonly worker: Pick<Worker, 'attempt' | 'owner' | 'task' | 'thread'>; readonly delivery: string }) => {
  const { key, url, worker, delivery } = input;
  return [
    `Forward this progress request to the owning topical thread ${worker.owner} using t3_thread_send mode auto with clientRequestId ${delivery}-owner. Only that parent may inspect task_status for ${worker.task}.`,
    `The watch posts a check-in each hour in the conversation of the plan approved at ${url} while its worker turn runs. Use t3_thread_read on ${worker.thread} now to see what the worker has finished and what it is doing. Never message, interrupt or restart it. Do not poll task_status on a running task.`,
    `If it still runs or waits, report with skill-sync reply ${key} <file> using JSON {"attempt":${worker.attempt},"task":<structured task result>,"thread":<t3_thread_read.thread>,"progress":"<the check-in's bullets>"}. For the same running first run of a Discord delegation, reuse the unchanged delegate_task result with the fresh thread. For a later run use the original ended task's task_status. Never infer state from messages.`,
    `Write "progress" from that state as two bullets, in complete sentences in plain English: "- Done: " what was finished, and "- Remaining: " what remains, in at most ${MAX_PROGRESS_SENTENCES} sentences in all, and fewer where they say it. The watch posts them under the line "<N> hour check-in:". ${MODEL_IN_REPORT}`,
    `If the work needs the person's decision, end the worker's turn and report "blocked" instead, as your assignment says. If it has ended, report its end as usual, without "progress". Report within ${PROGRESS_REPORT_WITHIN_SECONDS / 60} minutes of this request: after that the check-in says you gave no update, and a later report is refused.`,
  ].join('\n');
};

/** How a worker report's words name the model that wrote them, as every reply's do. */
const MODEL_IN_REPORT = `End the words of "progress", "blocked" or "verified" with one last line, "${MODEL_LINE}" and the exact ID of the model writing them, such as "${MODEL_LINE}claude-opus-5-5". The watch moves that line into the footer.`;

/** The topical parent alone has access to task_status. T3's webhook just wakes the router. */
export const reportInstructions = (attempt: number, source?: string) => [
  `The delegating topical thread must use skill-sync reply with a JSON file {"attempt":${attempt},"task":<structured task result>,"thread":<t3_thread_read.thread>}. Copy the child's fresh thread object. Check that you are its parent. Never infer state from messages.`,
  ...(source === 'discord' && attempt === 1 ? [
    'For the first Claim, save the unchanged delegate_task result as "task", including status "starting". Read the child immediately. Report as soon as that exact run is running, active and latest, with no pending request. A launch alone proves no start. If still starting, keep the receipt for the next notification or reminder.',
  ] : []),
  'Do not poll task_status on a running task. Report a running Claim or pending request when supported by structured evidence. On completion notification use the original task_status and a fresh thread. For a later run in the same child, even after a provider switch, keep the original ended task and its provider. Report its pending child run or matching latest terminal run.',
  `When the work needs the person's decision, end the worker's turn and report "blocked": three bullets in order, "- Done: " what has shipped so far, with versions or commit links. "- Remaining: " what is left and why it can't go on without them. Finish with the question, with each option a bullet of its own under it and the one you recommend ending "(recommended)". It is posted at once, with a last bullet the watch adds: only a reply that tags the agent reaches it. That answer comes to you as a comment like any other: send it into the same child with t3_thread_send to start its next turn, and report that turn when it runs. Retry a refused or lost report with fresh state. Keep the task ID. Only after checking successful work and its evidence, include "verified" (Verified completion) with two Markdown bullets: "- Done in https://github.com/OWNER/REPO/commit/FULL_SHA. What changed." and "- The [checks](https://…/specific-result) passed." Never claim success for a handoff, timeout, cancellation or blocked task.`,
  MODEL_IN_REPORT,
].join('\n');

export const assignment = ({ key, source }: { key: string; source: WorkerSource }) => [
  `Forward only this item to its owning topical thread using t3_thread_send mode auto with clientRequestId ${source}-${key}-owner. Never restart it. That thread owns the work and reporting. Use delegate_task once with clientRequestId ${requestId(source, key)}, one dedicated child for this plan${source === 'discord' ? ' and all its linked updates in order' : ''}. Retain the worker for its T3 completion notification. Do not start a second copy.`,
  reportInstructions(1, source),
].join('\n');
