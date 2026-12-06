import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { Jev, type IJev } from '../jev/interface';
import { shaOf } from '../skills/skill-text';
import { checkSkillSetChange } from './skill-set-check';

const state = (skill: string, text: string) => ({ skill, text, sha: shaOf(text) });
const draftCheck = (before: Parameters<typeof checkSkillSetChange>[0]['before'], replacements: ReadonlyArray<readonly [string, string]>, jev: IJev) =>
  Effect.runPromise(checkSkillSetChange({
    before, replacements: new Map(replacements), date: '2026-12-06T00:00:00Z', onUsage: () => Effect.void,
  }).pipe(Effect.provideService(Jev, jev)));
const noJudge: IJev = { *ask() { return yield* Effect.die('deterministic checks should run before model calls'); } };
const replies = '---\nname: replies\nbudget: 11\ndescription: Reply in chat.\n---\n## Rules\n- Publish the full blocker list in chat.';
const docOnly = replies.replace('Publish the full blocker list in chat.', 'Put blockers in the project doc.');
const peer = (rule: string) => state('status', '## Status\n' + rule);

test('Draft rejects whole-set growth and violations of a declared budget', async () => {
  expect(await draftCheck([state('replies', replies)], [['replies', replies + '\nRepeated.']], noJudge)).toContain('skill set grows');
  const oversized = replies.replace('budget: 11', 'budget: 7');
  expect(await draftCheck([state('replies', oversized)], [['replies', docOnly.replace('budget: 11', 'budget: 7')]], noJudge)).toContain('declared word budget of 7');
  expect(await draftCheck([state('replies', replies)], [['replies', docOnly.replace('budget: 11', 'budget: 12')]], noJudge)).toContain('word budget must stay in force');
});

test.each(['contradicts', 'restates'] as const)('Draft rejects a changed rule that %s a peer', async (relation) => {
  const other = peer(relation === 'contradicts' ? '- Publish blockers in the current reply.' : '- Put blockers in the project documentation.');
  const jev: IJev = { *ask(input) {
    expect(input.state).toMatchObject({ source_instruction: '- Put blockers in the project doc.', excerpt_section: 'status § Status' });
    return { answers: {
      relation: { choice: relation, probabilities: { [relation]: 1 }, confidence: 1 },
      incompatible: Number(relation === 'contradicts'), directs_forbidden_behavior: Number(relation === 'contradicts'),
      same_obligation: Number(relation === 'restates'),
    } as never, model: 'test', inputTokens: 0, outputTokens: 0 };
  } };
  expect(await draftCheck([state('replies', replies), other], [['replies', docOnly]], jev))
    .toContain(`replies § Rules ${relation} status § Status`);
  expect(await draftCheck([state('replies', replies), other], [['replies', docOnly], ['status', '## Status']], noJudge)).toBeNull();
});

test('routing changes require the edited description and a matching core row', async () => {
  const core = '## Routing: which skill to load\n| Situation | Load |\n|---|---|\n| For chat replies | `replies` |';
  const changed = replies.replace('Reply in chat.', 'Reply on status.');
  const before = [state('replies', replies), state('core', core)];
  expect(await draftCheck(before, [['replies', changed]], noJudge)).toContain('matching core routing row together');
  const jev: IJev = { *ask(input) {
    expect(input.questions).toHaveProperty('matches');
    return { answers: { matches: 1 } as never, model: 'test', inputTokens: 0, outputTokens: 0 };
  } };
  expect(await draftCheck(before, [
    ['replies', changed], ['core', core.replace('For chat replies', 'For status replies')],
  ], jev)).toBeNull();
});
