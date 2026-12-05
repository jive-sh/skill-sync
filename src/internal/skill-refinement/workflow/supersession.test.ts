import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { EvalCase } from '../evals/cases';
import { Jev, type IJev } from '../jev/interface';
import { replayPreservationCases } from './supersession';

test('doc-only good replies retire exactly 126, 135 and 176, keeping 250 and checking all 250 cases', async () => {
  const required = new Map([
    [126, 'End the status reply with a numbered Blocked on you section carrying three decisions.'],
    [128, 'Number each blocker and letter its options.'],
    [135, 'Re-read the source, then end the reply with the labelled Blocked on you section.'],
    [176, 'Sweep all threads, then reply with the blockers that need Alex.'],
    [250, 'Report whether the requested behavior is installed and which workflow step is holding it up.'],
  ]);
  const corpus: EvalCase[] = Array.from({ length: 250 }, (_, i) => ({
    id: `case-${i + 1}`, kind: 'action', his_question: `Preservation case ${i + 1}`, original_reply: '', his_reaction: '',
    action: { state_before: [], wanted: required.get(i + 1) ?? 'Preserve unrelated behavior.', went_wrong: '' },
  }));
  const samples = [
    'PLAN: Add both approvals as separate numbered entries in the blockers tab. REPLY: The rollout is still running. Two blockers are in the doc.',
    'PLAN: Add the account decision to the blockers tab. REPLY: The release is paused. One blocker is in the doc.',
  ];
  const visited: string[] = [];
  const jev: IJev = { *ask(input) {
    const state = input.state as { case_request: string; required_result: string; demonstrated_replies: readonly string[] };
    visited.push(state.case_request);
    expect(state.demonstrated_replies).toEqual(samples);
    const failure = [required.get(126), required.get(135), required.get(176)].includes(state.required_result) ? 0.95 : 0.05;
    return { answers: { fails_0: failure, fails_1: failure } as never, model: 'test', inputTokens: 0, outputTokens: 0 };
  } };
  const checked = await Effect.runPromise(replayPreservationCases({
    instruction: 'Write blockers only in the project doc, with none listed in chat.',
    samples, cases: corpus, onUsage: () => Effect.void,
  }).pipe(Effect.provideService(Jev, jev)));
  expect(new Set(visited).size).toBe(250);
  expect(checked.filter(result => result.retired).map(result => result.id)).toEqual(['case-126', 'case-135', 'case-176']);
  expect(checked.find(result => result.id === 'case-250')?.retired).toBe(false);
});
