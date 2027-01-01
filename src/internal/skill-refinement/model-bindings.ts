import { Effect, Option } from 'effect';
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
/**
 * The choices this machine offers the organization's managed steps: its writers only. The managed worker's Jev
 * (`jive-agentic-workflow-skill-refinement`'s `jev`) asks TypeSafe with a key of the machine's own, which no machine
 * holds now, so the organization is offered no classifier and gives this machine no step that asks one.
 */
const declaredWriterChoices = uniqueChoices(agentGroups(refinement.modelGroups));
const declaredWriters = new Set(declaredWriterChoices.map(pair));
const checking = refinement.modelGroups[refinement.steps.CLASSIFY.modelGroup];
export const classifierConnector = 'TypeSafe';

type Config = Pick<ServiceConfig, 'jevModel'>;
type Offers = NonNullable<Parameters<typeof runManagedTurn>[0]['modelOffers']>;
type Subscription = Pick<ActivityModelBinding, 'available' | 'maybePlan' | 'maybeWindows'>;

// Keep the public binding separate from private CLI instances, including class-based adapters.
const bindings = new WeakMap<InferenceSubscription, SelectedModel>();
const providerOf = (model: string) => model.startsWith('claude-') ? 'claude' : model.startsWith('gpt-') ? 'codex' : undefined;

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
  const matches = (resource: string, setting: InferenceSubscriptionSetting) => providerOf(setting.model) === setting.provider &&
    slots.some(slot => slot.resource === resource && slot.model === setting.model);
  // An invalid explicit entry leaves its own slot empty without displacing a valid entry for the same account.
  const reserved = new Set(entries.filter(setting =>
    setting.resource !== undefined && matches(setting.resource, setting)).map(accountId));
  const unassigned = entries.filter(setting => setting.resource === undefined && !reserved.has(accountId(setting)));
  // The first reason an entry was left out is the one its owner needs to fix.
  const leftOut = new Map<InferenceSubscriptionSetting, string>();
  const leaveOut = (setting: InferenceSubscriptionSetting, reason: string) => { if (!leftOut.has(setting)) leftOut.set(setting, reason); };
  const offered = (setting: InferenceSubscriptionSetting) => resources.some(resource => matches(resource, setting));
  const accounts = new Set<string>();
  const assignments = resources.flatMap(resource => {
    const explicit = entries.filter(setting => setting.resource === resource);
    if (explicit.length > 1) for (const setting of explicit) leaveOut(setting, `another entry also names ${resource}`);
    const index = unassigned.findIndex(candidate => matches(resource, candidate));
    const setting = explicit.length ? (explicit.length === 1 ? explicit[0] : undefined)
      : index < 0 ? undefined : unassigned.splice(index, 1)[0];
    if (!setting) return [];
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
    const tool = setting.connector ?? (setting.provider === 'claude' ? 'Claude-' : 'Codex-') + slotNumber(resource);
    if (isConnectorLabel(tool)) return [{ resource, setting, tool }];
    leaveOut(setting, 'connector name not allowed');
    return [];
  });
  const backends = assignments.flatMap(({ setting, resource, tool }) => {
    if (assignments.filter(a => a.tool.toLowerCase() === tool.toLowerCase()).length !== 1) {
      leaveOut(setting, 'connector name not allowed: another entry uses it');
      return [];
    }
    const backend = (input.open ?? liveSubscription)({
      setting, tool, home: input.home, scratch: input.scratch, claudeCommand: input.claudeCommand,
    });
    if (!backend) {
      leaveOut(setting, 'CLI not installed');
      return [];
    }
    if (backend.provider !== setting.provider || backend.model !== setting.model || backend.tool !== tool) {
      leaveOut(setting, 'its CLI did not start as configured');
      return [];
    }
    bindings.set(backend, { resource, model: setting.model, connector: tool });
    return [backend];
  });
  const bound = new Set(backends.map(backend => bindings.get(backend)?.resource));
  for (const setting of entries) {
    if (assignments.some(a => a.setting === setting && bound.has(a.resource))) continue;
    if (setting.resource !== undefined && !resources.includes(setting.resource)) leaveOut(setting, `no step declares ${setting.resource}`);
    else if (!offered(setting)) leaveOut(setting, 'model not offered by any step');
    else if (reserved.has(accountId(setting))) leaveOut(setting, "duplicate of another entry's account");
    else leaveOut(setting, 'every writer slot for its model is already bound');
  }
  const ordered = new Map(Object.entries(agents).map(([id, group]) => [id, group.choices.flatMap(choice =>
    backends.filter(backend => bindings.get(backend)?.resource === choice.resource && backend.model === choice.model))] as const));
  return {
    ...selectWriter(backends, undefined, { groups: ordered, defaultGroup: refinement.steps.DRAFT.modelGroup }),
    unbound: entries.flatMap(setting => {
      const reason = leftOut.get(setting);
      return reason === undefined ? [] : [{ entry: describeEntry(setting), reason }];
    }),
  };
}

/** Only the folder's own name: an absolute account path stays on the machine. */
const describeEntry = ({ provider, account, model }: InferenceSubscriptionSetting) => `${provider} ${basename(account)} ${model}`;

/** Why local drafting cannot run, for the dashboard; undefined while at least one account is bound. */
export function draftingNotRunning(writers: ReturnType<typeof refinementWriters>) {
  if (writers.backends.length > 0) return undefined;
  if (writers.unbound.length === 0) return 'no account is configured in inferenceSubscriptions';
  return 'no configured account is bound to a writer: ' + writers.unbound.map(({ entry, reason }) => `${entry} (${reason})`).join('; ');
}

export function boundWriter(writers: WriterSelection, choice: SelectedModel) {
  return writers.backends.find(backend => {
    const bound = bindings.get(backend);
    return bound?.resource === choice.resource && bound.model === choice.model && bound.connector === choice.connector &&
      backend.provider === providerOf(choice.model) && backend.tool === choice.connector && backend.model === choice.model;
  });
}

/**
 * The local runner's classifier: Jev, asked through the organization's TypeSafe connector, bound whenever the
 * configured model is the one the checking group declares. A missing classifier cannot be replaced with an unrelated writer.
 */
export function classifierBinding(config: Config) {
  return Option.getOrUndefined(selectModel({
    group: checking,
    resolve: ({ resource, model }) => resource === 'jev' && model === config.jevModel
      ? Option.some({ ...MODEL_BINDING_DEFAULTS, icon: jev.icon, connector: classifierConnector, available: true, maybeWindows: Option.some([]) })
      : Option.none(),
  }));
}

export function refinementModels(config: Config, writers?: WriterSelection) {
  const bound = (writers?.backends ?? []).flatMap(backend => {
    const choice = bindings.get(backend);
    return choice && declaredWriters.has(pair(choice)) ? [{ choice, backend }] : [];
  });
  const byChoice = new Map(bound.map(binding => [pair(binding.choice), binding] as const));
  /** Read only this declared writer. Keep an exhausted subscription visible, but omit a revoked or changed binding. */
  const findSubscription = async (requested: ModelChoice, observation?: UsageObservation): Promise<Option.Option<Subscription>> => {
    const binding = byChoice.get(pair(requested));
    if (!writers || !binding) return Option.none();
    const { choice, backend } = binding;
    if (boundWriter(writers, choice) !== backend) return Option.none();
    const status = await writers.status(backend, observation);
    if (observation && (observation.signal.aborted || status.observedAt !== observation.observedAt)) return Option.none();
    if ((!status.available && status.unauthorized) || boundWriter(writers, choice) !== backend) return Option.none();
    return Option.some({
      available: status.available,
      maybePlan: Option.fromUndefinedOr(publicPlan({ provider: backend.provider, code: status.planCode })),
      maybeWindows: Option.map(Option.fromNullishOr(status.windows), windows => windows.map(({ window, remainingPercent, resetsAt }) => ({
        window, remainingPercent, ...(resetsAt === undefined ? {} : { resetsAt }),
      }))),
    });
  };
  const snapshot = async (observation?: UsageObservation) => {
    const entries = new Map<string, ActivityModelBinding>();
    const classifier = classifierBinding(config);
    if (classifier) entries.set(pair(classifier), {
      ...MODEL_BINDING_DEFAULTS, connector: classifier.connector, icon: jev.icon, available: true, maybeWindows: Option.some([]),
    });
    await Promise.all(bound.map(async ({ choice, backend }) => {
      const subscription = await findSubscription(choice, observation);
      if (Option.isNone(subscription)) return;
      entries.set(pair(choice), {
        ...MODEL_BINDING_DEFAULTS, ...subscription.value, connector: choice.connector, icon: backend.provider === 'claude' ? 'anthropic' : 'openai',
      });
    }));
    return (choice: ModelChoice) => {
      const binding = byChoice.get(pair(choice));
      if (observation && binding && writers && boundWriter(writers, binding.choice) !== binding.backend) return Option.none();
      return Option.fromUndefinedOr(entries.get(pair(choice)));
    };
  };
  const offersFrom = (resolve: Awaited<ReturnType<typeof snapshot>>) =>
    declaredWriterChoices.flatMap(choice => {
      const binding = Option.getOrUndefined(resolve(choice));
      if (!binding) return [];
      const { connector, available, maybeWindows } = binding;
      const plan = Option.getOrUndefined(binding.maybePlan);
      return [{
        resource: choice.resource, model: choice.model, connector, available, windows: Option.getOrNull(maybeWindows),
        ...(plan === undefined ? {} : { plan }),
      }];
    });
  const modelOffers: Offers = function* (workflow) {
    if (workflow.name !== skillRefinement.name) return [];
    return offersFrom(yield* Effect.promise(() => snapshot()));
  };
  const observeOffers = function* (observation: UsageObservation, selected: SelectedModel) {
    if (!writers || !boundWriter(writers, selected) || observation.signal.aborted) return [];
    const offers = offersFrom(yield* Effect.promise(() => snapshot(observation)));
    // Require this run's own writer to have answered, even when other subscriptions were readable.
    return offers.some(choice => pair(choice) === pair(selected) && choice.connector === selected.connector) ? offers : [];
  };
  return {
    jev: config.jevModel,
    writer: bound.map(({ backend: { tool, model } }) => `${tool} (${model})`).join(', ') || 'no bound writer',
    groups: activityOfGraph(graph).modelGroups ?? {},
    findSubscription,
    report: async () => activityModelGroups({ graph, resolve: await snapshot() }),
    modelOffers,
    observeOffers,
  };
}
