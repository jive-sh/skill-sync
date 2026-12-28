import { Data, Option } from 'effect';
import type { runManagedTurn } from 'skill-sync-managed-runtime';

/** What one turn of the managed worker did: the step it took and how that step ended, and the task it installed. */
export type ManagedTurn = Awaited<ReturnType<typeof runManagedTurn>>;
type TurnStep = Option.Option.Value<ManagedTurn['maybeStep']>;
type StepEnd = TurnStep['end'];
const StepEnd = Data.taggedEnum<StepEnd>();

/**
 * The daemon's one log line for a managed step. A reason the runtime gives can span lines (an error and its causes), and
 * the writer's own words (`managedWriter`'s `onWithheldFailure`) name accounts and folders of this machine: they go in
 * this machine's log only, never to the organization. Pure.
 */
export const describeManagedStep = (input: {
  readonly step: TurnStep;
  readonly maybeInstalledTask: Option.Option<string>;
  readonly writerFailures: ReadonlyArray<string>;
}): string => {
  const { step } = input;
  const item = Option.match(step.maybeItem, { onNone: () => '', onSome: (item) => ` for feedback item ${item}` });
  const end = StepEnd.$match(step.end, {
    Completed: ({ endState }) => `it ended ${endState}`,
    Failed: ({ reason }) => `it failed: ${reason}`,
    Unreported: () => "neither its end nor its failure reached the organization, which gives the step out again once the run's lease ends",
  });
  const installed = Option.match(input.maybeInstalledTask, { onNone: () => '', onSome: (task) => `; it installed task ${task}` });
  const writer = input.writerFailures.map((reason) => `; the writer failed, in its own words, which only this machine's log keeps: ${reason}`).join('');
  return `[skill refinement] the managed worker took step ${step.step} of ${step.workflow} run ${step.run}${item}: ${end}${installed}${writer}`
    .replace(/\s*[\r\n]+\s*/g, ' ');
};
