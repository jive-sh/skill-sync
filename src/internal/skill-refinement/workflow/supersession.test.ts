import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { EvalCase } from '../evals/cases';
import { Jev, type IJev } from '../jev/interface';
import { replayPreservationCases } from './supersession';

test('doc-only retirement keeps mixed verdicts and status coverage', async () => {
  const required = new Map([
    [126, 'End the status reply with a numbered Blocked on you section carrying three decisions.'],
    [128, 'Include all eleven questions and their lettered options in the watch post itself.'],
    [135, 'Re-read the source, then end the reply with the labelled Blocked on you section.'],
    [158, 'Report whether the droplet can resume, with a numbered sign-in item if Alex needs to act.'],
    [176, 'Sweep all threads, then reply with the blockers that need Alex.'],
    [250, 'Report whether the requested behavior is installed and which workflow step is holding it up.'],
  ]);
  const corpus: EvalCase[] = Array.from({ length: 255 }, (_, i) => ({
    id: `case-${i + 1}`, kind: 'action', his_question: `Preservation case ${i + 1}`, original_reply: '', his_reaction: '',
    action: { state_before: [], wanted: required.get(i + 1) ?? 'Preserve unrelated behavior.', went_wrong: '' },
  }));
  const samples = [
    'PLAN: Add both approvals as separate numbered entries in the blockers tab. REPLY: The rollout is still running. Two blockers are in the doc.',
    'PLAN: Add the account decision to the blockers tab. REPLY: The release is paused. One blocker is in the doc.',
    'PLAN: Add the sign-in step to the blockers tab. REPLY: The checks are underway. One blocker is in the doc.',
  ];
  // These simulated scores reflect the unanimous and mixed paired verdicts recorded in
  // evidence/blockers-passing-controls. The replay itself is measured separately.
  const unanimousFailure = [0.95, 0.95, 0.95];
  const scores = new Map([
    [required.get(126), unanimousFailure],
    [required.get(128), unanimousFailure],
    [required.get(135), unanimousFailure],
    [required.get(158), [0.95, 0.05, 0.05]],
    [required.get(176), [0.05, 0.95, 0.95]],
  ]);
  const visited: string[] = [];
  const jev: IJev = { *ask(input) {
    const state = input.state as { case_request: string; required_result: string; demonstrated_replies: readonly string[] };
    visited.push(state.case_request);
    expect(state.demonstrated_replies).toEqual(samples);
    const [first, second, third] = scores.get(state.required_result) ?? [0.05, 0.05, 0.05];
    return { answers: { fails_0: first, fails_1: second, fails_2: third } as never, model: 'test', inputTokens: 0, outputTokens: 0 };
  } };
  const checked = await Effect.runPromise(replayPreservationCases({
    instruction: 'Write blockers only in the project doc, with none listed in chat.',
    samples, cases: corpus, onUsage: () => Effect.void,
  }).pipe(Effect.provideService(Jev, jev)));
  expect(new Set(visited).size).toBe(255);
  expect(checked.filter(result => result.retired).map(result => result.id)).toEqual(['case-126', 'case-128', 'case-135']);
  expect(checked.find(result => result.id === 'case-176')).toMatchObject({ retired: false, failures: [0.05, 0.95, 0.95] });
  expect(checked.find(result => result.id === 'case-158')).toMatchObject({ retired: false, failures: [0.95, 0.05, 0.05] });
  expect(checked.find(result => result.id === 'case-250')?.retired).toBe(false);
});
