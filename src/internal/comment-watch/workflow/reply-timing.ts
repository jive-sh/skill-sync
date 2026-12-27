import { Option } from 'effect';
import type { CommentRead, ReplyDurations, ReplyTiming } from '../store/interface';

/** What a reply's times are worked out from, in unix seconds, each from the watch's own records. */
export interface ReplyTimeline {
  /** The comment's timestamp when 👀 confirmed it, otherwise when the watch detected the event. */
  readonly startedAt: number;
  /** Read ends at 👀 on a comment or the first dispatch for a reaction or approval. */
  readonly maybeReadEnd: Option.Option<number>;
  /** Each request to an agent for the event, the requests to redraft included. */
  readonly requests: ReadonlyArray<number>;
  /** Each draft an agent handed over for the event, up to the reply's own. */
  readonly drafts: ReadonlyArray<number>;
  /** Just before the reply is sent. */
  readonly sendingAt: number;
}

/**
 * The parts of a reply's time, in order along it: Read; the time leading up to each request to an agent, when no agent was
 * working on it (Waiting); the time leading up to each draft (Agentic); and from the reply's own draft to sending it
 * (posting). A time out of order counts from the one before it, so no part is negative and the parts add up to Total.
 */
export const replyDurations = (timeline: ReplyTimeline): ReplyDurations => {
  const { startedAt, maybeReadEnd, requests, drafts, sendingAt } = timeline;
  let at = startedAt;
  const upTo = (time: number): number => {
    const from = at;
    at = Math.max(at, time);
    return at - from;
  };
  const maybeRead = Option.map(maybeReadEnd, upTo);
  const steps = [...requests.map((time) => ({ time, request: true })), ...drafts.map((time) => ({ time, request: false }))]
    .sort((a, b) => a.time - b.time || Number(b.request) - Number(a.request));
  let waiting = 0;
  let agentic = 0;
  for (const step of steps) {
    if (step.request) waiting += upTo(step.time);
    else agentic += upTo(step.time);
  }
  const posting = upTo(sendingAt);
  return { maybeRead, waiting, agentic, posting, total: at - startedAt };
};

const duration = (seconds: number) => Number.isFinite(seconds) && seconds >= 0 ? Option.some(seconds) : Option.none<number>();

/** The three lines a reply first tried before 0.31.10 showed, worked out as that version did. */
export const threeLinesOf = (input: {
  readonly maybeRead: Option.Option<CommentRead>; readonly dispatchedAt: number; readonly repliedAt: number; readonly receivedAt: number; readonly sendingAt: number;
}): ReplyTiming => ({ threeLines: {
  maybeRead: Option.flatMap(input.maybeRead, ({ messageAt, eyesAt }) => duration(eyesAt - messageAt)),
  maybeAgentic: duration(input.repliedAt - input.dispatchedAt),
  maybeTotal: duration(input.sendingAt - input.receivedAt),
} });

const seconds = (value: number): string => `${Math.round(value)}s`;

export const compactDuration = (value: number): string => {
  let remaining = Math.round(value);
  const parts: string[] = [];
  for (const [unit, size] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]] as const) {
    const count = Math.floor(remaining / size);
    if (count > 0) parts.push(`${count}${unit}`);
    remaining %= size;
  }
  return parts.length === 0 ? '0s' : parts.join(' ');
};

/** Only the display rounds. A retry must reproduce the original footer, down to Discord's message boundaries. */
export const timingFooter = (timing: ReplyTiming, style: 'plain' | 'markdown' = 'markdown'): string => {
  const bold = (label: string) => style === 'plain' ? label : `**${label}**`;
  const assignment = 'durations' in timing ? timing.maybeAssignment : Option.none();
  const format = Option.isSome(assignment) ? compactDuration : seconds;
  const elapsed = (maybe: Option.Option<number>) => Option.match(maybe, { onNone: () => 'unknown', onSome: format });
  return ('durations' in timing ? [
    ...(Option.isSome(assignment) ? [`${bold('Harness:')} ${assignment.value}`] : []),
    // The model exactly as the agent named it.
    ...Option.match(timing.maybeModel, { onNone: () => [], onSome: (model) => [`${bold('Model:')} ${model}`] }),
    `${bold('Read')}: ${elapsed(timing.durations.maybeRead)}`,
    `${bold('Waiting')}: ${format(timing.durations.waiting)}`,
    `${bold('Agentic')}: ${format(timing.durations.agentic)}`,
    `${bold('Total')}: ${format(timing.durations.total)}`,
  ] : [
    `${bold('Read')}: ${elapsed(timing.threeLines.maybeRead)}`,
    `${bold('Agentic')}: ${elapsed(timing.threeLines.maybeAgentic)}`,
    `${bold('Total')}: ${elapsed(timing.threeLines.maybeTotal)}`,
  ]).join('\n');
};
