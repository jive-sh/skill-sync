import { Array as EffectArray, Effect, Option, Result } from 'effect';
import { refinement, skillRefinement, type runManagedTurn } from 'skill-sync-managed-runtime';
import {
  activityModelGroups, activityOfGraph, jev, MODEL_BINDING_DEFAULTS, selectModel,
  type ActivityModelBinding, type ModelChoice, type SelectedModel,
} from 'skill-sync-managed-runtime/activity';
import { basename, resolve as absolute } from 'node:path';
import type { InferenceSubscription, UsageObservation } from '../writer/interface';
import { liveSubscription } from '../writer/live';
import { selectWriter, type WriterSelection } from '../writer/selection';
import { accountFolderOf, isConnectorLabel, publicPlan, type InferenceSubscriptionSetting } from '../writer/subscriptions';
import type { ServiceConfig } from './service';

const { graph } = skillRefinement;
type Groups = Readonly<Record<string, { readonly kind: string; readonly choices: readonly ModelChoice[] }>>;
const pair = ({ resource, model }: ModelChoice) => JSON.stringify([resource, model]);
const uniqueChoices = (groups: Groups) => [...new Map(Object.values(groups).flatMap(group =>
  group.choices.map(choice => [pair(choice), choice] as const))).values()];
const agentGroups = (groups: Groups) => Object.fromEntries(Object.entries(groups).filter(([, group]) => group.kind === 'agent'));
const declared = uniqueChoices(refinement.modelGroups);
const declaredWriters = new Set(uniqueChoices(agentGroups(refinement.modelGroups)).map(pair));
const checking = refinement.modelGroups[refinement.steps.CLASSIFY.modelGroup];
export const classifierConnector = 'TypeSafe';

type Config = Pick<ServiceConfig, 'jevModel' | 'typesafeApiKey'>;
type Offers = NonNullable<Parameters<typeof runManagedTurn>[0]['modelOffers']>;
type Subscription = Pick<ActivityModelBinding, 'available' | 'maybePlan' | 'maybeWindows'>;

// Keep the public binding separate from private CLI instances, including class-based adapters.
const bindings = new WeakMap<InferenceSubscription, SelectedModel>();
const providerOf = (model: string): Option.Option<'claude' | 'codex'> =>
  model.startsWith('claude-') ? Option.some('claude') : model.startsWith('gpt-') ? Option.some('codex') : Option.none();

/** Bind accounts once by resource. Each group then orders the same bindings independently. */
export function refinementWriters(input: {
  readonly subscriptions: readonly InferenceSubscriptionSetting[];
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
  readonly open?: typeof liveSubscription;
}, groups: Groups = refinement.modelGroups) {
  const agents = agentGroups(groups);
  // One copy per configured entry, so an entry repeated in the settings is still reported on its own.
  const entries = input.subscriptions.map(setting => ({ ...setting }));
  const slots = uniqueChoices(agents).filter(c => /^writer[1-9]\d*$/.test(c.resource));
  const slotNumber = (resource: string) => Number(resource.slice('writer'.length));
  const resources = [...new Set(slots.map(choice => choice.resource))].sort((a, b) => slotNumber(a) - slotNumber(b));
  const accountId = (setting: InferenceSubscriptionSetting) =>
    JSON.stringify([setting.provider, absolute(accountFolderOf({ setting, home: input.home }))]);
  const matches = (resource: string, setting: InferenceSubscriptionSetting) =>
    Option.contains(providerOf(setting.model), setting.provider) &&
    slots.some(slot => slot.resource === resource && slot.model === setting.model);
  // An invalid explicit entry leaves its own slot empty without displacing a valid entry for the same account.
  const reserved = new Set(entries.filter(setting =>
    Option.exists(Option.fromUndefinedOr(setting.resource), resource => matches(resource, setting))).map(accountId));
  const unassigned = entries.filter(setting => Option.isNone(Option.fromUndefinedOr(setting.resource)) && !reserved.has(accountId(setting)));
  // The first reason an entry was left out is the one its owner needs to fix.
  const leftOut = new Map<InferenceSubscriptionSetting, string>();
  const leaveOut = (setting: InferenceSubscriptionSetting, reason: string) => { if (!leftOut.has(setting)) leftOut.set(setting, reason); };
  const offered = (setting: InferenceSubscriptionSetting) => resources.some(resource => matches(resource, setting));
  const accounts = new Set<string>();
  const assignments = resources.flatMap(resource => {
    const explicit = entries.filter(setting => setting.resource === resource);
    if (explicit.length > 1) for (const setting of explicit) leaveOut(setting, `another entry also names ${resource}`);
    const maybeSetting = explicit.length > 0
      ? (explicit.length === 1 ? EffectArray.head(explicit) : Option.none<InferenceSubscriptionSetting>())
      : Option.flatMap(
        Option.filter(Option.some(unassigned.findIndex(candidate => matches(resource, candidate))), index => index >= 0),
        index => EffectArray.head(unassigned.splice(index, 1)),
      );
    if (Option.isNone(maybeSetting)) return [];
    const setting = maybeSetting.value;
    if (!matches(resource, setting)) {
      leaveOut(setting, offered(setting) ? `${resource} takes another model` : 'model not offered by any step');
      return [];
    }
    // A duplicate path must not bypass the same subscription's reset under a second name.
    const account = accountId(setting);
    if (accounts.has(account)) {
      leaveOut(setting, "duplicate of another entry's account");
      return [];
    }
    accounts.add(account);
    const tool = Option.getOrElse(
      Option.fromUndefinedOr(setting.connector),
      () => (setting.provider === 'claude' ? 'Claude-' : 'Codex-') + slotNumber(resource),
    );
    if (isConnectorLabel(tool)) return [{ resource, setting, tool }];
    leaveOut(setting, 'connector name not allowed');
    return [];
  });
  const open = Option.getOrElse(Option.fromUndefinedOr(input.open), () => liveSubscription);
  const backends = assignments.flatMap(({ setting, resource, tool }) => {
    if (assignments.filter(a => a.tool.toLowerCase() === tool.toLowerCase()).length !== 1) {
      leaveOut(setting, 'connector name not allowed: another entry uses it');
      return [];
    }
    const maybeBackend = Option.fromUndefinedOr(open({
      setting, tool, home: input.home, scratch: input.scratch, claudeCommand: input.claudeCommand,
    }));
    if (Option.isNone(maybeBackend)) {
      leaveOut(setting, 'CLI not installed');
      return [];
    }
    const backend = maybeBackend.value;
    if (backend.provider !== setting.provider || backend.model !== setting.model || backend.tool !== tool) {
      leaveOut(setting, 'its CLI did not start as configured');
      return [];
    }
    bindings.set(backend, { resource, model: setting.model, connector: tool });
    return [backend];
  });
  const bound = new Set(backends.flatMap(backend =>
    Option.toArray(Option.map(Option.fromUndefinedOr(bindings.get(backend)), b => b.resource))));
  for (const setting of entries) {
    if (assignments.some(a => a.setting === setting && bound.has(a.resource))) continue;
    const maybeResource = Option.fromUndefinedOr(setting.resource);
    if (Option.isSome(maybeResource) && !resources.includes(maybeResource.value)) leaveOut(setting, `no step declares ${maybeResource.value}`);
    else if (!offered(setting)) leaveOut(setting, 'model not offered by any step');
    else if (reserved.has(accountId(setting))) leaveOut(setting, "duplicate of another entry's account");
    else leaveOut(setting, 'every writer slot for its model is already bound');
  }
  const ordered = new Map(Object.entries(agents).map(([id, group]) => [id, group.choices.flatMap(choice =>
    backends.filter(backend =>
      Option.exists(Option.fromUndefinedOr(bindings.get(backend)), b => b.resource === choice.resource) && backend.model === choice.model))] as const));
  return {
    ...selectWriter(backends, () => Date.now() / 1000, { groups: ordered, defaultGroup: refinement.steps.DRAFT.modelGroup }),
    unbound: entries.flatMap(setting =>
      Option.toArray(Option.map(Option.fromUndefinedOr(leftOut.get(setting)), reason => ({ entry: describeEntry(setting), reason })))),
  };
}

/** Only the folder's own name: an absolute account path stays on the machine. */
const describeEntry = ({ provider, account, model }: InferenceSubscriptionSetting) => `${provider} ${basename(account)} ${model}`;

/** Why local drafting cannot run, for the dashboard; none while at least one account is bound. */
export function draftingNotRunningOption(writers: ReturnType<typeof refinementWriters>): Option.Option<string> {
  if (writers.backends.length > 0) return Option.none();
  if (writers.unbound.length === 0) return Option.some('no account is configured in inferenceSubscriptions');
  return Option.some('no configured account is bound to a writer: ' + writers.unbound.map(({ entry, reason }) => `${entry} (${reason})`).join('; '));
}

/** Why local drafting cannot run, for the dashboard; undefined while at least one account is bound. */
export function draftingNotRunning(writers: ReturnType<typeof refinementWriters>) {
  return Option.getOrUndefined(draftingNotRunningOption(writers));
}

export function boundWriterOption(writers: WriterSelection, choice: SelectedModel): Option.Option<InferenceSubscription> {
  return EffectArray.findFirst(writers.backends, backend =>
    Option.exists(
      Option.fromUndefinedOr(bindings.get(backend)),
      bound => bound.resource === choice.resource && bound.model === choice.model && bound.connector === choice.connector &&
        Option.contains(providerOf(choice.model), backend.provider) && backend.tool === choice.connector && backend.model === choice.model,
    ));
}

export function boundWriter(writers: WriterSelection, choice: SelectedModel) {
  return Option.getOrUndefined(boundWriterOption(writers, choice));
}

/** Check the key at the point of use. A missing classifier cannot be replaced with an unrelated writer. */
export function classifierBindingOption(config: Config) {
  const key = Result.getOrElse(Result.try(() => config.typesafeApiKey().trim()), () => '');
  const maybeSelected = selectModel({
    group: checking,
    resolve: ({ resource, model }) => resource === 'jev' && model === config.jevModel && key.length > 0
      ? Option.some({ ...MODEL_BINDING_DEFAULTS, icon: jev.icon, connector: classifierConnector, available: true, maybeWindows: Option.some([]) })
      : Option.none(),
  });
  return Option.map(maybeSelected, (selected) => ({ selected, key }));
}

export function classifierBinding(config: Config) {
  return Option.getOrUndefined(classifierBindingOption(config));
}

export function refinementModels(config: Config, writers?: WriterSelection) {
  const maybeWriters = Option.fromUndefinedOr(writers);
  const bound = Option.match(maybeWriters, {
    onNone: (): ReadonlyArray<{ readonly choice: SelectedModel; readonly backend: InferenceSubscription }> => [],
    onSome: (selection) => selection.backends.flatMap(backend =>
      Option.toArray(Option.map(
        Option.filter(Option.fromUndefinedOr(bindings.get(backend)), choice => declaredWriters.has(pair(choice))),
        choice => ({ choice, backend }),
      ))),
  });
  const byChoice = new Map(bound.map(binding => [pair(binding.choice), binding] as const));
  /** Read only this declared writer. Keep an exhausted subscription visible, but omit a revoked or changed binding. */
  const findSubscription = async (requested: ModelChoice, observation?: UsageObservation): Promise<Option.Option<Subscription>> => {
    const maybeBinding = Option.fromUndefinedOr(byChoice.get(pair(requested)));
    if (Option.isNone(maybeWriters) || Option.isNone(maybeBinding)) return Option.none();
    const selection = maybeWriters.value;
    const { choice, backend } = maybeBinding.value;
    if (!Option.exists(boundWriterOption(selection, choice), found => found === backend)) return Option.none();
    const status = await selection.status(backend, observation);
    const maybeObservation = Option.fromUndefinedOr(observation);
    if (Option.exists(maybeObservation, obs => obs.signal.aborted || status.observedAt !== obs.observedAt)) return Option.none();
    if ((!status.available && status.unauthorized) || !Option.exists(boundWriterOption(selection, choice), found => found === backend)) return Option.none();
    return Option.some({
      available: status.available,
      maybePlan: Option.fromUndefinedOr(publicPlan({ provider: backend.provider, code: status.planCode })),
      maybeWindows: Option.map(Option.fromNullishOr(status.windows), windows => windows.map(({ window, remainingPercent, resetsAt }) => {
        const maybeResetsAt = Option.fromUndefinedOr(resetsAt);
        return { window, remainingPercent, ...(Option.isSome(maybeResetsAt) ? { resetsAt: maybeResetsAt.value } : {}) };
      })),
    });
  };
  const snapshot = async (observation?: UsageObservation) => {
    const entries = new Map<string, ActivityModelBinding>();
    const maybeClassifier = classifierBindingOption(config);
    if (Option.isSome(maybeClassifier)) {
      const classifier = maybeClassifier.value;
      entries.set(pair(classifier.selected), {
        ...MODEL_BINDING_DEFAULTS, connector: classifier.selected.connector, icon: jev.icon, available: true, maybeWindows: Option.some([]),
      });
    }
    await Promise.all(bound.map(async ({ choice, backend }) => {
      const subscription = await findSubscription(choice, observation);
      if (Option.isNone(subscription)) return;
      entries.set(pair(choice), {
        ...MODEL_BINDING_DEFAULTS, ...subscription.value, connector: choice.connector, icon: backend.provider === 'claude' ? 'anthropic' : 'openai',
      });
    }));
    const maybeObservation = Option.fromUndefinedOr(observation);
    return (choice: ModelChoice) => {
      const maybeBinding = Option.fromUndefinedOr(byChoice.get(pair(choice)));
      if (Option.isSome(maybeObservation) && Option.isSome(maybeBinding) && Option.isSome(maybeWriters)
        && !Option.exists(boundWriterOption(maybeWriters.value, maybeBinding.value.choice), found => found === maybeBinding.value.backend)) {
        return Option.none();
      }
      return Option.fromUndefinedOr(entries.get(pair(choice)));
    };
  };
  const offersFrom = (resolve: Awaited<ReturnType<typeof snapshot>>) =>
    declared.flatMap(choice =>
      Option.toArray(Option.map(resolve(choice), ({ connector, available, maybeWindows, maybePlan }) => ({
        resource: choice.resource,
        model: choice.model,
        connector,
        available,
        windows: Option.getOrNull(maybeWindows),
        ...(Option.isSome(maybePlan) ? { plan: maybePlan.value } : {}),
      }))));
  const modelOffers: Offers = function* (workflow) {
    if (workflow.name !== skillRefinement.name) return [];
    return offersFrom(yield* Effect.promise(() => snapshot()));
  };
  const observeOffers = function* (observation: UsageObservation, selected: SelectedModel) {
    if (Option.isNone(maybeWriters) || Option.isNone(boundWriterOption(maybeWriters.value, selected)) || observation.signal.aborted) return [];
    const offers = offersFrom(yield* Effect.promise(() => snapshot(observation)));
    // Require this run's own writer to have answered, even when other subscriptions were readable.
    return offers.some(choice => pair(choice) === pair(selected) && choice.connector === selected.connector) ? offers : [];
  };
  return {
    jev: config.jevModel,
    writer: bound.map(({ backend: { tool, model } }) => `${tool} (${model})`).join(', ') || 'no bound writer',
    groups: Option.getOrElse(Option.fromUndefinedOr(activityOfGraph(graph).modelGroups), () => ({})),
    findSubscription,
    report: async () => activityModelGroups({ graph, resolve: await snapshot() }),
    modelOffers,
    observeOffers,
  };
}
