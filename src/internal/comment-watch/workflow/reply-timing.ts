import { Option } from 'effect';
import type { ReplyTiming } from '../store/interface';

const duration = (seconds: number) => Number.isFinite(seconds) && seconds >= 0 ? Option.some(seconds) : Option.none<number>();

/** Discord and the metrics exporter use the same frozen intervals. Only display rounds to whole seconds. */
export const replyDurations = (timing: ReplyTiming) => ({
  read: Option.flatMap(timing.maybeRead, ({ messageAt, eyesAt }) => duration(eyesAt - messageAt)),
  agentic: duration(timing.repliedAt - timing.dispatchedAt),
  total: duration(timing.sendingAt - timing.receivedAt),
});

const elapsed = (seconds: Option.Option<number>) => Option.match(seconds, {
  onNone: () => 'unknown',
  onSome: (value) => `${Math.round(value)}s`,
});

export const timingFooter = (timing: ReplyTiming): string => {
  const { read, agentic, total } = replyDurations(timing);
  return [
    `**Read**: ${elapsed(read)}`,
    `**Agentic**: ${elapsed(agentic)}`,
    `**Total**: ${elapsed(total)}`,
  ].join('\n');
};
