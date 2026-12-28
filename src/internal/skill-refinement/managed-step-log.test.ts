import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { describeManagedStep, type ManagedTurn } from './managed-step-log';

type TurnStep = Option.Option.Value<ManagedTurn['maybeStep']>;
const step = (input: Pick<TurnStep, 'maybeItem' | 'end'>): TurnStep => ({ workflow: 'skillRefinement', step: 'draft', run: 'run-1', ...input });

test.each([
  {
    name: 'a completed step with its feedback item',
    step: step({ maybeItem: Option.some('item-1'), end: { _tag: 'Completed', endState: 'drafted' } }),
    maybeInstalledTask: Option.none(), writerFailures: [],
    line: '[skill refinement] the managed worker took step draft of skillRefinement run run-1 for feedback item item-1: it ended drafted',
  },
  {
    name: "a completed step of the timer's turn, which holds no item",
    step: step({ maybeItem: Option.none(), end: { _tag: 'Completed', endState: 'requeued' } }),
    maybeInstalledTask: Option.none(), writerFailures: [],
    line: '[skill refinement] the managed worker took step draft of skillRefinement run run-1: it ended requeued',
  },
  {
    name: 'a step that installed',
    step: step({ maybeItem: Option.some('item-1'), end: { _tag: 'Completed', endState: 'installed' } }),
    maybeInstalledTask: Option.some('task-1'), writerFailures: [],
    line: '[skill refinement] the managed worker took step draft of skillRefinement run run-1 for feedback item item-1: it ended installed; it installed task task-1',
  },
  {
    name: 'a failed step, its reason an error and its cause on several lines',
    step: step({ maybeItem: Option.some('item-1'), end: { _tag: 'Failed', reason: 'AgentRunFailed: the writer failed\n    at run (worker.ts:1) {\n  [cause]: WriterError: the writer failed to write\n}' } }),
    maybeInstalledTask: Option.none(), writerFailures: [],
    line: '[skill refinement] the managed worker took step draft of skillRefinement run run-1 for feedback item item-1: it failed: AgentRunFailed: the writer failed at run (worker.ts:1) { [cause]: WriterError: the writer failed to write }',
  },
  {
    name: 'a failed step without an item',
    step: step({ maybeItem: Option.none(), end: { _tag: 'Failed', reason: 'the organization and worker do not agree on a bound inference resource for this step' } }),
    maybeInstalledTask: Option.none(), writerFailures: [],
    line: '[skill refinement] the managed worker took step draft of skillRefinement run run-1: it failed: the organization and worker do not agree on a bound inference resource for this step',
  },
  {
    name: "a step whose writer failed, with the writer's own words",
    step: step({ maybeItem: Option.some('item-1'), end: { _tag: 'Failed', reason: 'WriterError: the writer failed to write' } }),
    maybeInstalledTask: Option.none(), writerFailures: ['claude failed: no access to\n/home/fixture/.claude-work'],
    line: "[skill refinement] the managed worker took step draft of skillRefinement run run-1 for feedback item item-1: it failed: WriterError: the writer failed to write; the writer failed, in its own words, which only this machine's log keeps: claude failed: no access to /home/fixture/.claude-work",
  },
  {
    name: 'an unreported step with its item',
    step: step({ maybeItem: Option.some('item-1'), end: { _tag: 'Unreported' } }),
    maybeInstalledTask: Option.none(), writerFailures: [],
    line: "[skill refinement] the managed worker took step draft of skillRefinement run run-1 for feedback item item-1: neither its end nor its failure reached the organization, which gives the step out again once the run's lease ends",
  },
  {
    name: 'an unreported step without an item',
    step: step({ maybeItem: Option.none(), end: { _tag: 'Unreported' } }),
    maybeInstalledTask: Option.none(), writerFailures: [],
    line: "[skill refinement] the managed worker took step draft of skillRefinement run run-1: neither its end nor its failure reached the organization, which gives the step out again once the run's lease ends",
  },
])('$name is one line naming the step, run, item and end', ({ step, maybeInstalledTask, writerFailures, line }) => {
  expect(describeManagedStep({ step, maybeInstalledTask, writerFailures })).toBe(line);
});
