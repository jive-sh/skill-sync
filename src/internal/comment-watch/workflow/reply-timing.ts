import { Option } from 'effect';
import type { ReplyTiming } from '../store/interface';

const elapsed = (seconds: number) => Number.isFinite(seconds) && seconds >= 0 ? `${Math.round(seconds)}s` : 'unknown';

/** Only the words sent to Discord and compared on readback include these lines. */
export const timingFooter = (timing: ReplyTiming): string => {
  const read = Option.match(timing.maybeRead, {
    onNone: () => 'unknown',
    onSome: ({ messageAt, eyesAt }) => elapsed(eyesAt - messageAt),
  });
  return [
    `**Read**: ${read}`,
    `**Agentic**: ${elapsed(timing.repliedAt - timing.dispatchedAt)}`,
    `**Total**: ${elapsed(timing.sendingAt - timing.receivedAt)}`,
  ].join('\n');
};
