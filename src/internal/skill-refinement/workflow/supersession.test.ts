import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { EvalCase } from '../evals/cases';
import { Jev, JevError, type IJev } from '../jev/interface';
import { replayPreservationCases } from './supersession';

const required = new Map([
  ['case-126', 'End the status reply with a numbered Blocked on you section carrying three decisions.'],
  ['case-128', 'Include all eleven questions and their lettered options in the watch post itself.'],
  ['case-135', 'Re-read the source, then end the reply with the labelled Blocked on you section.'],
  ['case-158', 'Report whether the droplet can resume, with a numbered sign-in item if Alex needs to act.'],
  ['case-176', 'Sweep all threads, then reply with the blockers that need Alex.'],
  ['case-250', 'Report whether the instruction was installed and what is holding up the workflow.'],
]);
const sent = { model: 'test', inputTokens: 0, outputTokens: 0 };
const fixture = {
  plan: 'Keep the staging check running.',
  chat_before: 'The staging check is running.',
  moved_text: '### Blocked on you\n\n1. Approve rollout.\n   - **a.** Today.\n   - **b.** Tomorrow.',
  chat_after: 'The next check is at 16:00.',
  destination: 'the existing project blockers tab',
  pointer: '[One blocker is in the doc](https://fixture.example/project#blockers).',
};
const watchList = {
  ...fixture,
  moved_text: '### Blocked on you\n\n' + Array.from({ length: 11 }, (_, i) =>
    `${i + 1}. Approve rollout ${i + 1}?\n   - **a.** Today.\n   - **b.** Tomorrow.`).join('\n\n'),
  pointer: 'Eleven blockers are in the doc.',
};
const fixtureFor = (c: EvalCase) => c.id === 'case-128' ? watchList : fixture;
const unavailable = () => new JevError({ reason: 'HTTP 402' });
const corpus: EvalCase[] = Array.from({ length: 255 }, (_, i) => ({
  id: `case-${i + 1}`, kind: 'action', his_question: `Preservation case ${i + 1}`, original_reply: '', his_reaction: '',
  action: { state_before: [], wanted: required.get(`case-${i + 1}`) ?? 'Preserve the expected response.', went_wrong: '' },
}));
const samples = ['The first approval goes only in the doc.', 'The second approval goes only in the doc.'];
const instruction = 'Write blockers only in the project doc, with none listed in chat.';

test('only verified destination failures retire across the preservation corpus', async () => {
  const visited: string[] = [];
  const written: string[] = [];
  const jev: IJev = { *ask(input) {
    const state = input.state as { preservation_case: EvalCase; demonstrated_replies: readonly string[] };
    if ('placement_matters' in input.questions) {
      visited.push(state.preservation_case.id);
      expect(state.demonstrated_replies).toEqual(samples);
      const inReplay = required.has(state.preservation_case.id);
      return { ...sent, answers: { placement_matters: Number(inReplay) } as never };
    }
    expect('valid_move' in input.questions).toBe(true);
    return { ...sent, answers: { valid_move: 0.95, obsolete_destination: 0.95 } as never };
  } };
  const checked = await Effect.runPromise(replayPreservationCases({
    instruction, replacedRule: 'List blockers in the chat reply.', samples, cases: corpus, onUsage: () => Effect.void,
    writePair: (_prompt, c) => Effect.sync(() => {
      written.push(c.id);
      return JSON.stringify(c.id === 'case-250' ? null : fixtureFor(c));
    }),
    grade: (c, arm, label) => Effect.sync(() => {
      const fixture = fixtureFor(c);
      if (label.startsWith('chat')) {
        expect(arm.plan).toBe(fixture.plan);
        expect(arm.reply).toBe([fixture.chat_before, fixture.moved_text, fixture.chat_after].join('\n\n'));
        return { pass: true, why: 'Old placement fits the case.' };
      }
      expect(arm.plan).toBe(`${fixture.plan}\n\nWrite the following text to ${fixture.destination}:\n\n${fixture.moved_text}`);
      expect(arm.reply).toBe([fixture.chat_before, fixture.pointer, fixture.chat_after].join('\n\n'));
      const pass = (c.id === 'case-158' && label !== 'relocated 1') || (c.id === 'case-176' && label === 'relocated 1');
      return { pass, why: 'Graded against the old case.' };
    }),
  }).pipe(Effect.provideService(Jev, jev)));
  expect(new Set(visited).size).toBe(255);
  expect(written.sort()).toEqual([...required.keys()]);
  expect(checked.filter(result => result.retired).map(result => result.id)).toEqual(['case-126', 'case-128', 'case-135']);
  expect(checked.find(result => result.id === 'case-176')).toMatchObject({
    retired: false, trials: [{ relocated: { pass: true } }, { relocated: { pass: false } }, { relocated: { pass: false } }],
  });
  expect(checked.find(result => result.id === 'case-158')).toMatchObject({
    retired: false, trials: [{ relocated: { pass: false } }, { relocated: { pass: true } }, { relocated: { pass: true } }],
  });
  expect(checked.find(result => result.id === 'case-250')).toMatchObject({ retired: false, reason: 'no usable pair' });
});

test('missing, unavailable and unrelated comparisons keep their case', async () => {
  const cases = ['screen-error', 'pair-error', 'bad-pair', 'failed-control', 'grade-error', 'missing-grade',
    'unrelated-failure', 'verification-error', 'missing-verification', 'compatible'].map(id => ({ ...corpus[0]!, id }));
  const jev: IJev = { *ask(input) {
    const { preservation_case: { id } } = input.state as { preservation_case: EvalCase };
    if ('placement_matters' in input.questions) {
      if (id === 'screen-error') return yield* unavailable();
      return { ...sent, answers: { placement_matters: 1 } as never };
    }
    if (id === 'verification-error') return yield* unavailable();
    return { ...sent, answers: {
      valid_move: 1,
      ...(id === 'missing-verification' ? {} : { obsolete_destination: 0.05 }),
    } as never };
  } };
  const assessed: string[] = [];
  const checked = await Effect.runPromise(replayPreservationCases({
    instruction, replacedRule: 'List blockers in the chat reply.', samples, cases, onUsage: () => Effect.void,
    writePair: (_prompt, c) => c.id === 'pair-error' ? Effect.fail('writer unavailable') : Effect.succeed(JSON.stringify(
      c.id === 'bad-pair' ? { ...fixture, pointer: fixture.moved_text } : fixture,
    )),
    grade: (c, _arm, label) => Effect.gen(function* () {
      assessed.push(`${c.id} ${label}`);
      if (label.startsWith('chat')) return { pass: c.id !== 'failed-control', why: 'Control verdict.' };
      if (c.id === 'grade-error') return yield* unavailable();
      if (c.id === 'missing-grade') return null;
      return { pass: c.id === 'compatible', why: 'Relocated verdict.' };
    }),
  }).pipe(Effect.provideService(Jev, jev)));

  expect(checked.map(result => result.retired)).toEqual(cases.map(() => false));
  expect(assessed.filter(label => label.startsWith('failed-control'))).toEqual([
    'failed-control chat 1', 'failed-control chat 2', 'failed-control chat 3',
  ]);
  expect(assessed.some(label => /^(?:screen-error|pair-error|bad-pair) /.test(label))).toBe(false);
  expect(checked.find(result => result.id === 'grade-error')).toMatchObject({
    trials: [{ relocated: null }, { relocated: null }, { relocated: null }],
  });
  expect(checked.find(result => result.id === 'verification-error')).toMatchObject({ reason: 'comparison verification unavailable' });
});
