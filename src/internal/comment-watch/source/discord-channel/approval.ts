import { afterOpening } from '../../protocol';

/** The author, not a guess about the topic of a message, identifies what a 👍 would approve. */
export const proposalPrefix = (url: string) => `- For [this plan](${url}), `;
export const proposalBody = (words: string) => afterOpening(words).replace(/^\*\*Plan\*\*\r?\n/, '');

/** The topical parent alone has access to task_status. T3's webhook just wakes the router. */
export const reportInstructions = (attempt: number) =>
  `The delegating topical thread must use skill-sync reply with a JSON file {"attempt":${attempt},"task":<task_status result>,"thread":<t3_thread_read.thread>}. Copy fresh structured results for this worker, never infer them from its messages. Report when running (Claim), on a pending request and on terminal notification. Retry a refused or lost report with fresh state. Keep the task ID. Only after checking successful work and its evidence, include "verified" (Verified completion) with two Markdown bullets: "- Done in https://github.com/OWNER/REPO/commit/FULL_SHA. What changed." and "- The [checks](https://…/specific-result) passed." Never claim success for a handoff, timeout, cancellation or blocked task.`;

export const assignment = (key: string) => [
  `Forward only this item to its owning topical thread, with clientRequestId discord-${key}-owner. That thread owns the work and reporting. Use delegate_task once with clientRequestId discord-${key}-1, one dedicated child for this plan and all its linked updates in order. Retain the worker and wait for its T3 completion notification. Do not start a second copy.`,
  reportInstructions(1),
].join('\n');
