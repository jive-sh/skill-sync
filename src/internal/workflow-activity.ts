import {
  A_STEP_FAILS, inOrder, RUN_ENDS, RUN_STARTS, type StepDeclaration, type WorkflowDeclaration,
} from '@jive-sh/workflow-platform';
import { Array as EffectArray, Option, String as EffectString } from 'effect';
import {
  activityInputTitle, type ActivityClassifier, type ActivityEffect, type ActivityInput, type ActivityModel,
  type ActivityRuntime, type ActivityStep, type ActivityWorkflow,
} from 'skill-sync-managed-runtime/activity';
import type { InferenceSubscriptionSetting } from './writer/subscriptions';

export interface ModelActivity {
  readonly groups: NonNullable<ActivityWorkflow['modelGroups']>;
  readonly report: () => Promise<NonNullable<ActivityRuntime['modelGroups']>>;
}

interface StepActivity {
  readonly routing?: ModelActivity;
  readonly modelGroup?: string;
  readonly title?: string;
  readonly inputs?: readonly ActivityInput[];
  readonly effects?: readonly ActivityEffect[];
  readonly question?: string;
  readonly classifiers?: readonly ActivityClassifier[];
  readonly models?: readonly ActivityModel[];
}

/** Keep the public metadata on the steps that the engine runs and checks for undeclared transitions. */
export const activity = ({ step, ...display }: StepActivity & { readonly step: StepDeclaration }) => ({ ...step, display });

export const onEvent = (resource: string, ...eventTypes: string[]): ActivityInput => ({
  id: 'event', name: 'event', resource, eventTypes,
});
export const timer = (schedule: string): ActivityInput => ({ id: 'timer', name: 'timer', schedule });
export const enqueued: ActivityInput = { id: 'enqueue', name: 'enqueue' };
export const action = (resource: string, name: string): ActivityEffect => ({ op: 'action', resource, name });
export const emit = (resource: string, name: string): ActivityEffect => ({ op: 'event', resource, name });
export const enqueue = (target: string): ActivityEffect => ({ op: 'enqueue', target });

/** An account can be an absolute path. Never derive a public name from a step's private model string. */
export function writerModels(settings: readonly InferenceSubscriptionSetting[]): readonly ActivityModel[] {
  return settings.flatMap(({ provider, model }) => {
    const openai = provider === 'codex';
    const publicName = openai ? /^gpt-[0-9]+(?:\.[0-9]+)?(?:-(?:sol|astra|codex|mini|nano|pro))*$/i
      : /^claude-(?:opus|sonnet|haiku|fable)(?:-[0-9]+)+(?:-latest)?$/i;
    return publicName.test(model) ? [{ icon: openai ? 'openai' : 'anthropic', name: model }] : [];
  });
}

type LocalStep = StepDeclaration & { readonly display?: StepActivity };

const routingOfStep = (step: LocalStep): Option.Option<ModelActivity> =>
  Option.flatMap(Option.fromUndefinedOr(step.display), (display) => Option.fromUndefinedOr(display.routing));

export function workflowModelsOption(declaration: WorkflowDeclaration): Option.Option<ModelActivity> {
  const steps: readonly LocalStep[] = declaration.steps();
  return Option.flatMap(
    EffectArray.findFirst(steps, (step) => Option.isSome(routingOfStep(step))),
    routingOfStep,
  );
}

export function workflowModels(declaration: WorkflowDeclaration): ModelActivity | undefined {
  return Option.getOrUndefined(workflowModelsOption(declaration));
}

function publicStep(step: LocalStep): ActivityStep {
  const maybeDisplay = Option.fromUndefinedOr(step.display);
  const maybeEffects = Option.flatMap(maybeDisplay, (display) => Option.fromUndefinedOr(display.effects));
  const maybeModels = Option.flatMap(maybeDisplay, (display) => Option.fromUndefinedOr(display.models));
  const maybeQuestion = Option.filter(
    Option.flatMap(maybeDisplay, (display) => Option.fromUndefinedOr(display.question)),
    (question) => !EffectString.isEmpty(question),
  );
  const maybeClassifiers = Option.flatMap(maybeDisplay, (display) => Option.fromUndefinedOr(display.classifiers));
  const title = Option.getOrElse(
    Option.flatMap(maybeDisplay, (display) => Option.fromUndefinedOr(display.title)),
    () => step.name,
  );
  const base = {
    id: step.name,
    title,
    description: step.description,
    ...Option.match(maybeEffects, { onNone: () => ({}), onSome: (effects) => ({ effects }) }),
    ...Option.match(maybeQuestion, { onNone: () => ({}), onSome: (question) => ({ question }) }),
  };
  const maybeWorkflow = Option.fromUndefinedOr(step.workflow);
  if (Option.isSome(maybeWorkflow)) {
    if (step.runsOnItsOwnTrigger) return { ...base, kind: 'code', effects: [enqueue(maybeWorkflow.value)] };
    return { ...base, kind: 'subworkflow', workflow: maybeWorkflow.value };
  }
  const maybeRoutingAndGroup = Option.all({
    routing: Option.flatMap(maybeDisplay, (display) => Option.fromUndefinedOr(display.routing)),
    modelGroup: Option.filter(
      Option.flatMap(maybeDisplay, (display) => Option.fromUndefinedOr(display.modelGroup)),
      (group) => !EffectString.isEmpty(group),
    ),
  });
  if (Option.isSome(maybeRoutingAndGroup)) {
    const { routing, modelGroup } = maybeRoutingAndGroup.value;
    const maybeGroup = Option.fromUndefinedOr(routing.groups[modelGroup]);
    if (Option.isSome(maybeGroup)) {
      const group = maybeGroup.value;
      if (group.kind === 'agent') return { ...base, kind: 'agent', modelGroup, models: group.choices };
      if (group.kind === 'decision') return {
        ...base,
        kind: 'decision',
        modelGroup,
        models: group.choices.map(model => ({ ...model, kind: 'classification' as const })),
      };
    }
  }
  if (Option.isSome(maybeClassifiers) || step.runs === 'classification') {
    return { ...base, kind: 'decision', models: Option.getOrElse(maybeClassifiers, (): readonly ActivityClassifier[] => []) };
  }
  if (step.runs === 'agentic') {
    return {
      ...base,
      kind: 'agent',
      ...Option.match(maybeModels, { onNone: () => ({}), onSome: (models) => ({ models }) }),
    };
  }
  return { ...base, kind: 'code' };
}

/** Stable declaration names bind the activity nodes to SQLite step records, including repeated calls and loops. */
export function workflowActivity(declaration: WorkflowDeclaration): ActivityWorkflow {
  const steps: readonly LocalStep[] = declaration.steps();
  const maybeRouting = workflowModelsOption(declaration);
  const graph = Option.match(Option.fromUndefinedOr(declaration.graph), {
    onNone: () => inOrder(steps),
    onSome: (buildGraph) => buildGraph.call(declaration),
  });
  const inputs: ActivityInput[] = [];
  const edges: ActivityWorkflow['edges'][number][] = [];
  const connect = (from: string, to: string, when: string) => {
    edges.push({ id: 'edge-' + edges.length, from, to, guard: !EffectString.isEmpty(when) && when !== 'always' ? when : 'Completed' });
  };
  for (const edge of graph) {
    if (edge.from === RUN_STARTS || edge.from === A_STEP_FAILS) {
      const maybeStep = EffectArray.findFirst(steps, (s) => s.name === edge.to);
      const failure = edge.from === A_STEP_FAILS;
      const triggers = failure
        ? [onEvent('workflow.step', 'failed')]
        : Option.getOrElse(
          Option.flatMap(maybeStep, (step) =>
            Option.flatMap(Option.fromUndefinedOr(step.display), (display) => Option.fromUndefinedOr(display.inputs))),
          () => [onEvent('workflow.run', 'started')],
        );
      for (const trigger of triggers) {
        const id = trigger.id + '-' + inputs.length;
        inputs.push({ ...trigger, id });
        connect(id, edge.to, failure ? 'A step failed' : activityInputTitle(trigger));
      }
    } else {
      connect(edge.from, edge.to, edge.when);
    }
  }
  return {
    id: declaration.name, title: declaration.name, inputs, steps: steps.map(publicStep), edges,
    ...Option.match(maybeRouting, { onNone: () => ({}), onSome: (routing) => ({ modelGroups: routing.groups }) }),
    ...(edges.some(e => e.to === RUN_ENDS) ? { ends: [{ id: RUN_ENDS, title: 'End' }] } : {}),
  };
}
