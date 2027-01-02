import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { refinement, runManagedTurn } from 'jive-agentic-workflow-skill-refinement';
import { skillRefinement } from 'jive-agentic-workflow-skill-refinement/workflows';
import { dependencies } from './package.json';
import * as runtime from 'skill-sync-managed-runtime';

test('SQLite and the managed worker load the same published workflow release', () => {
  expect(Option.getOrThrow(skillRefinement.package)).toMatchObject({
    name: 'jive-agentic-workflow-skill-refinement',
    version: dependencies['jive-agentic-workflow-skill-refinement'],
  });
  expect(runtime.refinementVersion).toBe(dependencies['jive-agentic-workflow-skill-refinement']);
  expect(runtime.runManagedTurn).toBe(runManagedTurn);
  expect(runtime.refinement).toBe(refinement);
  expect(skillRefinement.graph.title).toBe(refinement.WORKFLOW);
  expect(runtime.skillRefinement).toBe(skillRefinement);
  expect(skillRefinement.graph.modelGroups).toEqual(refinement.modelGroups);
  for (const [key, local] of Object.entries(refinement.steps)) {
    if (!('modelGroup' in local)) continue;
    const maybeStep = Option.fromUndefinedOr(skillRefinement.graph.steps.find(candidate => candidate.id === key.toLowerCase()));
    expect(Option.map(maybeStep, (step) => step.modelGroup)).toEqual(Option.some(local.modelGroup));
    for (const choice of refinement.modelGroups[local.modelGroup].choices) {
      expect(Option.getOrElse(Option.flatMap(maybeStep, (step) => Option.map(Option.fromUndefinedOr(step.access), (access) => access.resources)), () => [])).toContain(choice.resource);
    }
  }
  const shared = Object.keys(refinement.steps).filter((key) => key !== 'PICK').map((key) => key.toLowerCase());
  expect(Object.keys(skillRefinement.runnableSteps).sort()).toEqual([...shared, 'requeueDue'].sort());
});

test('the managed diagram and SQLite route every feedback step the same way', () => {
  const ids = new Map<string, string>(Object.entries(refinement.steps).map(([id, step]) => [step.name, id.toLowerCase()]));
  // SQLite picks from the local queue. Jive starts with an assigned item and schedules retries separately.
  const graph = refinement.graph({ compiled: skillRefinement.graph, RUN_STARTS: 'start', RUN_ENDS: 'end', A_STEP_FAILS: 'failure' });
  const local = graph.flatMap(({ from, to, when }) => {
    if (from === 'start' || from === 'failure' || (from === refinement.steps.PICK.name && to === 'end')) return [];
    return [[from === refinement.steps.PICK.name ? 'item' : ids.get(from), to === 'end' ? 'end' : ids.get(to), when]];
  });
  const managed = skillRefinement.graph.lines.flatMap(({ from, to, guard }) => {
    if ('event' in from && from.event !== 'task') return [];
    if ('step' in from && (from.step === 'requeueDue' || from.endState === 'failed')) return [];
    return [[
      'step' in from ? from.step : 'item', 'step' in to ? to.step : 'end',
      'step' in from ? Option.getOrElse(Option.fromNullishOr(guard), () => from.endState) : 'an item picked',
    ]];
  });
  // Distinct outcomes may leave the same step for the same destination. Keep each named queue.
  expect(local).toEqual(managed);
});
