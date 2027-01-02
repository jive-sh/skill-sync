import { Array as EffectArray, Option } from 'effect';
import { claudeWriter } from './claude';
import { codexWriter } from './codex';
import type { InferenceSubscription } from './interface';
import { selectWriter, type WriterSelection } from './selection';
import { accountFolderOf, subscriptionName, type InferenceSubscriptionSetting } from './subscriptions';

/** What a provider needs to run one configured subscription on this machine. */
interface ProviderContext {
  readonly setting: InferenceSubscriptionSetting;
  readonly tool: string;
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
}

/** Each provider the settings can name, as its subscription on this machine; none where its CLI is not installed. */
const PROVIDERS: Readonly<Record<InferenceSubscriptionSetting['provider'], (context: ProviderContext) => Option.Option<InferenceSubscription>>> = {
  claude: ({ setting, tool, home, scratch, claudeCommand }) =>
    Option.map(Option.fromUndefinedOr(claudeCommand), (command) =>
      claudeWriter({ claudeCommand: command, claudeConfigDir: accountFolderOf({ setting, home }), model: setting.model, scratch, tool })),
  codex: ({ setting, tool, home, scratch }) =>
    Option.fromUndefinedOr(codexWriter({ home, scratch, account: accountFolderOf({ setting, home }), model: setting.model, tool })),
};

export const liveSubscriptionOption = (context: ProviderContext): Option.Option<InferenceSubscription> =>
  PROVIDERS[context.setting.provider](context);

export const liveSubscription = (context: ProviderContext): InferenceSubscription | undefined =>
  Option.getOrUndefined(liveSubscriptionOption(context));

/** The comment watch uses the configured order, skipping subscriptions whose CLI is missing. */
export function liveWritersOption(input: {
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
  readonly subscriptions: ReadonlyArray<InferenceSubscriptionSetting>;
}): Option.Option<WriterSelection> {
  const backends = input.subscriptions.flatMap((setting) =>
    Option.toArray(liveSubscriptionOption({ ...input, setting, tool: subscriptionName(setting) })),
  );
  return Option.isNone(EffectArray.head(backends)) ? Option.none() : Option.some(selectWriter(backends));
}

/** The comment watch uses the configured order, skipping subscriptions whose CLI is missing. */
export function liveWriters(input: {
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
  readonly subscriptions: ReadonlyArray<InferenceSubscriptionSetting>;
}): WriterSelection | undefined {
  return Option.getOrUndefined(liveWritersOption(input));
}
