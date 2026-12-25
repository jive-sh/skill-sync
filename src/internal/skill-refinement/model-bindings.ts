import { Effect, Result } from 'effect';
import { refinement, skillRefinement, type runManagedTurn } from 'skill-sync-managed-runtime';
import {
  activityModelGroups, activityOfGraph, firstAvailableModel, jev,
  type ActivityModelBinding, type ModelChoice, type SelectedModel,
} from 'skill-sync-managed-runtime/activity';
import { resolve as absolute } from 'node:path';
import type { InferenceSubscription } from '../writer/interface';
import { liveSubscription } from '../writer/live';
import { selectWriter, type WriterSelection } from '../writer/selection';
import { accountFolderOf, isConnectorLabel, publicPlan, type InferenceSubscriptionSetting } from '../writer/subscriptions';
import type { ServiceConfig } from './service';

const { graph } = skillRefinement;
type Groups = Readonly<Record<string, { readonly kind: string; readonly choices: readonly ModelChoice[] }>>;
const pair = ({ resource, model }: ModelChoice) => JSON.stringify([resource, model]);
const uniqueChoices = (groups: Groups) => [...new Map(Object.values(groups).flatMap(group =>
  group.choices.map(choice => [pair(choice), choice] as const))).values()];
const declared = uniqueChoices(refinement.modelGroups);
const checking = refinement.modelGroups[refinement.steps.CLASSIFY.modelGroup];
export const classifierConnector = 'TypeSafe';

type Config = Pick<ServiceConfig, 'jevModel' | 'typesafeApiKey'>;
type Offers = NonNullable<Parameters<typeof runManagedTurn>[0]['modelOffers']>;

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
  const agents = Object.fromEntries(Object.entries(groups).filter(([, group]) => group.kind === 'agent'));
  const slots = uniqueChoices(agents).filter(c => /^writer[1-9]\d*$/.test(c.resource));
  const slotNumber = (resource: string) => Number(resource.slice('writer'.length));
  const resources = [...new Set(slots.map(choice => choice.resource))].sort((a, b) => slotNumber(a) - slotNumber(b));
  const accountId = (setting: InferenceSubscriptionSetting) =>
    JSON.stringify([setting.provider, absolute(accountFolderOf({ setting, home: input.home }))]);
  const matches = (resource: string, setting: InferenceSubscriptionSetting) => providerOf(setting.model) === setting.provider &&
    slots.some(slot => slot.resource === resource && slot.model === setting.model);
  // An invalid explicit entry leaves its own slot empty without displacing a valid entry for the same account.
  const reserved = new Set(input.subscriptions.filter(setting =>
    setting.resource !== undefined && matches(setting.resource, setting)).map(accountId));
  const unassigned = input.subscriptions.filter(setting => setting.resource === undefined && !reserved.has(accountId(setting)));
  const accounts = new Set<string>();
  const assignments = resources.flatMap(resource => {
    const explicit = input.subscriptions.filter(setting => setting.resource === resource);
    const index = unassigned.findIndex(candidate => matches(resource, candidate));
    const setting = explicit.length ? (explicit.length === 1 ? explicit[0] : undefined)
      : index < 0 ? undefined : unassigned.splice(index, 1)[0];
    if (!setting || !matches(resource, setting)) return [];
    // A duplicate path must not bypass the same subscription's reset under a second name.
    const account = accountId(setting);
    if (accounts.has(account)) return [];
    accounts.add(account);
    const tool = setting.connector ?? (setting.provider === 'claude' ? 'Claude-' : 'Codex-') + slotNumber(resource);
    return isConnectorLabel(tool) ? [{ resource, setting, tool }] : [];
  });
  const backends = assignments.flatMap(({ setting, resource, tool }) => {
    if (assignments.filter(a => a.tool.toLowerCase() === tool.toLowerCase()).length !== 1) return [];
    const backend = (input.open ?? liveSubscription)({
      setting, tool, home: input.home, scratch: input.scratch, claudeCommand: input.claudeCommand,
    });
    if (!backend || backend.provider !== setting.provider || backend.model !== setting.model || backend.tool !== tool) return [];
    bindings.set(backend, { resource, model: setting.model, connector: tool });
    return [backend];
  });
  const ordered = new Map(Object.entries(agents).map(([id, group]) => [id, group.choices.flatMap(choice =>
    backends.filter(backend => bindings.get(backend)?.resource === choice.resource && backend.model === choice.model))] as const));
  return selectWriter(backends, undefined, { groups: ordered, defaultGroup: refinement.steps.DRAFT.modelGroup });
}

export function boundWriter(writers: WriterSelection, choice: SelectedModel) {
  return writers.backends.find(backend => {
    const bound = bindings.get(backend);
    return bound?.resource === choice.resource && bound.model === choice.model && bound.connector === choice.connector &&
      backend.provider === providerOf(choice.model) && backend.tool === choice.connector && backend.model === choice.model;
  });
}

/** Check the key at the point of use. A missing classifier cannot be replaced with an unrelated writer. */
export function classifierBinding(config: Config) {
  const key = Result.getOrElse(Result.try(() => config.typesafeApiKey().trim()), () => '');
  const selected = firstAvailableModel({
    group: checking,
    resolve: ({ resource, model }) => resource === 'jev' && model === config.jevModel && key.length > 0
      ? { icon: jev.icon, connector: classifierConnector, available: true, windows: [] } : undefined,
  });
  return selected === null ? undefined : { selected, key };
}

export function refinementModels(config: Config, writers?: WriterSelection) {
  const bound = (writers?.backends ?? []).flatMap(backend => {
    const choice = bindings.get(backend);
    return choice ? [{ choice, backend }] : [];
  });
  const snapshot = async () => {
    const entries = new Map<string, ActivityModelBinding>();
    const classifier = classifierBinding(config);
    if (classifier) entries.set(pair(classifier.selected), {
      connector: classifier.selected.connector, icon: jev.icon, available: true, windows: [],
    });
    if (writers) await Promise.all(bound.map(async ({ choice, backend }) => {
      const status = await writers.status(backend);
      if ((!status.available && status.unauthorized) || boundWriter(writers, choice) !== backend) return;
      const plan = publicPlan({ provider: backend.provider, code: status.planCode });
      entries.set(pair(choice), {
        connector: backend.tool, icon: backend.provider === 'claude' ? 'anthropic' : 'openai',
        available: status.available, windows: status.windows ?? null,
        ...(plan === undefined ? {} : { plan }),
      });
    }));
    return (choice: ModelChoice) => entries.get(pair(choice));
  };
  const modelOffers: Offers = function* (workflow) {
    if (workflow.name !== skillRefinement.name) return [];
    const resolve = yield* Effect.promise(snapshot);
    return declared.flatMap(choice => {
      const binding = resolve(choice);
      if (!binding) return [];
      const { connector, available, windows, plan } = binding;
      return [{
        resource: choice.resource, model: choice.model, connector, available, windows: windows ?? null,
        ...(plan === undefined ? {} : { plan }),
      }];
    });
  };
  return {
    jev: config.jevModel,
    writer: bound.map(({ backend: { tool, model } }) => `${tool} (${model})`).join(', ') || 'no bound writer',
    groups: activityOfGraph(graph).modelGroups ?? {},
    report: async () => activityModelGroups({ graph, resolve: await snapshot() }),
    modelOffers,
  };
}
