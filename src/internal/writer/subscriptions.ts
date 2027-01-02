import { parseSettings, updateSettings } from '../machine-jsonc';
/**
 * THE INFERENCE SUBSCRIPTIONS EVERY AGENT STEP RUNS ON, IN ORDER: `inferenceSubscriptions` in `~/.jive/skill-sync.jsonc`, the
 * machine owner's configuration. Each names the provider whose CLI runs it, the account it runs as and the model it asks for.
 * The comment watch uses this order directly. Skill refinement binds the entries to its declared writer resources.
 */
import { Array as EffectArray, Effect, Option, Predicate, Schema, SchemaIssue, String as EffectString } from 'effect';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The key in the settings file. */
export const SUBSCRIPTIONS_KEY = 'inferenceSubscriptions';

/** Public connector labels are opt-in. Never derive them from a login or local path. */
export const isConnectorLabel = (value: string) =>
  value === EffectString.trim(value) && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/.test(value) && !/^(?:writer[0-9]+|jev|typesafe)$/i.test(value);

export const InferenceSubscriptionSetting = Schema.Struct({
  provider: Schema.Literals(['claude', 'codex']),
  /** The account's folder: its name in the home folder, as the dashboard names accounts (`.claude-alex`, `.codex`), or an absolute path. */
  account: Schema.String.check(Schema.makeFilter((account) => path.isAbsolute(account) || /^\.[^/\\]+$/.test(account) || 'a folder name in the home folder, such as .claude-alex, or an absolute path')),
  model: Schema.NonEmptyString,
  /** Optional logical slot in Skill refinement, independent of the comment watch order. */
  connector: Schema.optionalKey(Schema.String.check(Schema.makeFilter((value) =>
    isConnectorLabel(value) || 'a public connector name of up to 48 letters, digits, spaces, underscores or hyphens'))),
  resource: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^writer[1-9]\d*$/))),
});
export type InferenceSubscriptionSetting = typeof InferenceSubscriptionSetting.Type;

// CLI plan codes can contain arbitrary account text. Only publish labels from the provider's own list.
const PUBLIC_PLANS: Record<InferenceSubscriptionSetting['provider'], Readonly<Record<string, string>>> = {
  claude: { max: 'Claude Max', pro: 'Claude Pro', team: 'Claude Team', enterprise: 'Claude Enterprise' },
  // Codex status uses distinct names for the Pro tiers and calls the "team" plan Business.
  codex: {
    free: 'ChatGPT Free', go: 'ChatGPT Go', plus: 'ChatGPT Plus',
    prolite: 'ChatGPT Pro 100', pro: 'ChatGPT Pro 200', promax: 'ChatGPT Pro 500',
    team: 'ChatGPT Business', self_serve_business_usage_based: 'ChatGPT Business',
    self_serve_business_prolite: 'ChatGPT Business Premium', business: 'ChatGPT Enterprise',
    enterprise: 'ChatGPT Enterprise', ent26: 'ChatGPT Enterprise', hc_consumption: 'ChatGPT Enterprise',
    law: 'ChatGPT Enterprise', finserv: 'ChatGPT Enterprise', enterprise_cbp_usage_based: 'ChatGPT Enterprise',
    enterprise_cbp_automation: 'ChatGPT Enterprise (Automation)',
    edu: 'ChatGPT Edu', edu_plus: 'ChatGPT Edu Plus', edu_pro: 'ChatGPT Edu Pro',
    sci: 'ChatGPT Academic Researchers', sci_plus: 'ChatGPT Academic Researchers Plus',
  },
};

export function publicPlanOption({ provider, code }: {
  readonly provider: InferenceSubscriptionSetting['provider'];
  readonly code: string | undefined;
}): Option.Option<string> {
  const plans = PUBLIC_PLANS[provider];
  return Option.flatMap(Option.fromUndefinedOr(code), (key) =>
    Object.hasOwn(plans, key) ? Option.fromUndefinedOr(plans[key]) : Option.none(),
  );
}

export function publicPlan(input: {
  readonly provider: InferenceSubscriptionSetting['provider'];
  readonly code: string | undefined;
}): string | undefined {
  return Option.getOrUndefined(publicPlanOption(input));
}

const Subscriptions = Schema.Array(InferenceSubscriptionSetting);
const decodeSubscriptions = Schema.decodeUnknownEffect(Subscriptions, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

/** The account folder a subscription runs as. Pure. */
export const accountFolderOf = (input: { readonly setting: InferenceSubscriptionSetting; readonly home: string }): string =>
  path.isAbsolute(input.setting.account) ? input.setting.account : path.join(input.home, input.setting.account);

/** The name a subscription's calls and refusals are recorded under, the same for the same provider and account. Pure. */
export const subscriptionName = (setting: InferenceSubscriptionSetting): string => `${setting.provider}:${setting.account}`;

/** The order as a step's record names its model: each subscription with its model, first choice first. Pure. */
export const describeSubscriptions = (settings: ReadonlyArray<InferenceSubscriptionSetting>): string =>
  Option.isNone(EffectArray.head(settings))
    ? 'no inference subscription'
    : settings.map((s) => `${subscriptionName(s)} (${s.model})`).join(', ');

const readFile = (file: string) => Effect.try({
  try: () => parseSettings(fs.readFileSync(file, 'utf8')) as unknown,
  catch: (cause) => `${file} could not be read: ${String(cause)}`,
});

/**
 * The configured order, or why it can't be used. None where the settings name none: a machine with no account to run on,
 * whose watch still finds, delivers and posts while every agent step waits for a subscription.
 */
export const readInferenceSubscriptions = (file: string): Effect.Effect<ReadonlyArray<InferenceSubscriptionSetting>, string> => Effect.gen(function* () {
  const raw = yield* readFile(file);
  const maybeListed = Predicate.isObject(raw) && SUBSCRIPTIONS_KEY in raw
    ? Option.fromUndefinedOr((raw as Record<string, unknown>)[SUBSCRIPTIONS_KEY])
    : Option.none<unknown>();
  if (Option.isNone(maybeListed)) return [];
  return yield* Effect.mapError(decodeSubscriptions(maybeListed.value), (e) => `${SUBSCRIPTIONS_KEY} in ${file}: ${formatIssue(e.issue)}`);
});

/**
 * The configured order, after writing `discovered` as the order where the settings name none yet: so a machine keeps the
 * order it ran in before the setting existed, and that order is configuration from then on, edited in the file. Writes
 * only that key, replacing the file atomically with its mode kept, and nothing where nothing was discovered, so a machine
 * that has an account later gets its order then.
 */
export const ensureInferenceSubscriptions = (input: { readonly file: string; readonly discovered: () => ReadonlyArray<InferenceSubscriptionSetting> }): Effect.Effect<{ readonly subscriptions: ReadonlyArray<InferenceSubscriptionSetting>; readonly written: boolean }, string> => Effect.gen(function* () {
  const raw = yield* readFile(input.file);
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return yield* Effect.fail(`${input.file} is not a JSON object`);
  if (SUBSCRIPTIONS_KEY in raw) return { subscriptions: yield* readInferenceSubscriptions(input.file), written: false };
  const subscriptions = input.discovered();
  if (Option.isNone(EffectArray.head(subscriptions))) return { subscriptions, written: false };
  yield* Effect.try({
    try: () => {
      const temporary = `${input.file}.${randomUUID()}`;
      try {
        fs.writeFileSync(temporary, updateSettings(fs.readFileSync(input.file, 'utf8'), SUBSCRIPTIONS_KEY, subscriptions), { flag: 'wx', mode: fs.statSync(input.file).mode & 0o777 });
        fs.renameSync(temporary, input.file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    catch: (cause) => `could not save ${input.file}: ${String(cause)}`,
  });
  return { subscriptions, written: true };
});

/** The models the order written for a machine asks for: those its writers asked for before the order was configuration. */
const MODEL_BEFORE_THE_SETTING = { claude: 'claude-opus-5-5', codex: 'gpt-6.2-sol' } as const;

/**
 * The order a machine ran in before the setting existed: Claude on the account skill refinement works from, then the
 * machine's other Claude accounts, then Codex where its CLI is installed. Pure.
 */
export const orderBeforeTheSetting = (input: {
  readonly home: string;
  readonly firstClaudeAccount: string | null;
  readonly claudeAccounts: ReadonlyArray<string>;
  readonly codexInstalled: boolean;
}): ReadonlyArray<InferenceSubscriptionSetting> => {
  const accountOf = (folder: string) => (path.dirname(folder) === input.home ? path.basename(folder) : folder);
  const claude = [...new Set([...Option.toArray(Option.fromNullOr(input.firstClaudeAccount)), ...input.claudeAccounts])];
  return [
    ...claude.map((folder) => ({ provider: 'claude' as const, account: accountOf(folder), model: MODEL_BEFORE_THE_SETTING.claude })),
    ...(input.codexInstalled ? [{ provider: 'codex' as const, account: '.codex', model: MODEL_BEFORE_THE_SETTING.codex }] : []),
  ];
};
