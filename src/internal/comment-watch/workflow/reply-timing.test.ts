/** The parts of a reply's time: Read, Waiting, Agentic and posting add up to Total, and the footer shows them. */
import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { compactDuration, replyDurations, threeLinesOf, timingFooter, type ReplyTimeline } from './reply-timing';

const timeline = (input: Partial<ReplyTimeline>): ReplyTimeline => ({ startedAt: 0, maybeReadEnd: Option.some(3), requests: [5], drafts: [20], sendingAt: 23, ...input });

test.each<{ readonly name: string; readonly timeline: ReplyTimeline; readonly parts: { read: Option.Option<number>; waiting: number; agentic: number; posting: number; total: number } }>([
  { name: 'one request and its draft', timeline: timeline({}), parts: { read: Option.some(3), waiting: 2, agentic: 15, posting: 3, total: 23 } },
  {
    name: 'a draft sent back: the time up to each request waits, the time up to each draft is the agent’s',
    timeline: timeline({ requests: [5, 12], drafts: [8, 20] }), parts: { read: Option.some(3), waiting: 6, agentic: 11, posting: 3, total: 23 },
  },
  {
    name: 'a redraft handed over before its request goes: the agent was working all along',
    timeline: timeline({ requests: [5], drafts: [8, 20] }), parts: { read: Option.some(3), waiting: 2, agentic: 15, posting: 3, total: 23 },
  },
  {
    name: 'an approval read at 10 s and requested at 14 s',
    timeline: { startedAt: 10, maybeReadEnd: Option.some(14), requests: [14], drafts: [30], sendingAt: 31 }, parts: { read: Option.some(4), waiting: 0, agentic: 16, posting: 1, total: 21 },
  },
  {
    name: 'no 👀 time: Read is unknown and the rest still adds up',
    timeline: timeline({ startedAt: 2, maybeReadEnd: Option.none() }), parts: { read: Option.none(), waiting: 3, agentic: 15, posting: 3, total: 21 },
  },
  {
    name: 'a request before 👀: what is out of order counts from the time before it, never below nothing',
    timeline: timeline({ maybeReadEnd: Option.some(7), requests: [5] }), parts: { read: Option.some(7), waiting: 0, agentic: 13, posting: 3, total: 23 },
  },
  {
    name: 'a clock that went back: every part is nothing',
    timeline: { startedAt: 50, maybeReadEnd: Option.some(40), requests: [41], drafts: [42], sendingAt: 43 }, parts: { read: Option.some(0), waiting: 0, agentic: 0, posting: 0, total: 0 },
  },
])('$name', ({ timeline, parts }) => {
  const durations = replyDurations(timeline);
  expect({ read: durations.maybeRead, waiting: durations.waiting, agentic: durations.agentic, posting: durations.posting, total: durations.total }).toEqual(parts);
  expect(Option.getOrElse(durations.maybeRead, () => 0) + durations.waiting + durations.agentic + durations.posting).toBe(durations.total);
});

test.each([
  [0, '0s'], [0.49, '0s'], [0.5, '1s'], [59.49, '59s'], [59.5, '1m'], [61, '1m 1s'],
  [3599.5, '1h'], [3601, '1h 1s'], [86399.5, '1d'], [86460, '1d 1m'], [93784, '1d 2h 3m 4s'],
] as const)('%s seconds displays as %s', (value, expected) => {
  expect(compactDuration(value)).toBe(expected);
});

test('the raw dispatch assignment precedes compact times, including a wait of more than thirteen hours', () => {
  const durations = { maybeRead: Option.some(6), waiting: 47528, agentic: 511, posting: 2, total: 48047 };
  expect(timingFooter({ maybeAssignment: Option.some('custom'), maybeModel: Option.none(), durations }))
    .toBe('**Harness:** custom\n**Read**: 6s\n**Waiting**: 13h 12m 8s\n**Agentic**: 8m 31s\n**Total**: 13h 20m 47s');
  expect(timingFooter({ maybeAssignment: Option.none(), maybeModel: Option.none(), durations }))
    .toBe('**Read**: 6s\n**Waiting**: 47528s\n**Agentic**: 511s\n**Total**: 48047s');
});

test('the footer shows Read, Waiting, Agentic and Total, rounded to whole seconds, and Read unknown where it is', () => {
  expect(timingFooter({ maybeAssignment: Option.some('t3'), maybeModel: Option.none(), durations: { maybeRead: Option.some(2.6), waiting: 0.4, agentic: 12.5, posting: 1, total: 16.5 } }))
    .toBe('**Harness:** t3\n**Read**: 3s\n**Waiting**: 0s\n**Agentic**: 13s\n**Total**: 17s');
  expect(timingFooter({ maybeAssignment: Option.some('t3'), maybeModel: Option.none(), durations: { maybeRead: Option.none(), waiting: 1, agentic: 2, posting: 0, total: 3 } }))
    .toBe('**Harness:** t3\n**Read**: unknown\n**Waiting**: 1s\n**Agentic**: 2s\n**Total**: 3s');
});

test('the model the agent named goes under the Harness line, exactly as it named it', () => {
  const timing = { maybeAssignment: Option.some('t3' as const), maybeModel: Option.some('gpt-6.3-astra'), durations: { maybeRead: Option.some(2), waiting: 0, agentic: 179, posting: 3, total: 184 } };
  expect(timingFooter(timing, 'plain')).toBe('Harness: t3\nModel: gpt-6.3-astra\nRead: 2s\nWaiting: 0s\nAgentic: 2m 59s\nTotal: 3m 4s');
  expect(timingFooter(timing)).toBe('**Harness:** t3\n**Model:** gpt-6.3-astra\n**Read**: 2s\n**Waiting**: 0s\n**Agentic**: 2m 59s\n**Total**: 3m 4s');
});

test('a reply first tried before 0.31.10 keeps the three lines that version worked out', () => {
  const lines = threeLinesOf({ maybeRead: Option.some({ key: 'k', messageAt: 0, eyesAt: 3 }), dispatchedAt: 7, repliedAt: 19, receivedAt: 3, sendingAt: 21 });
  expect(timingFooter(lines)).toBe('**Read**: 3s\n**Agentic**: 12s\n**Total**: 18s');
  expect(timingFooter(threeLinesOf({ maybeRead: Option.none(), dispatchedAt: 7, repliedAt: 5, receivedAt: 3, sendingAt: 21 }))).toBe('**Read**: unknown\n**Agentic**: unknown\n**Total**: 18s');
});
