import { claudeWriter } from './claude';
import { codexWriter } from './codex';
import type { InferenceSubscription } from './interface';
import { selectWriter } from './selection';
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
const PROVIDERS: Readonly<Record<InferenceSubscriptionSetting['provider'], (context: ProviderContext) => InferenceSubscription | undefined>> = {
  claude: ({ setting, tool, home, scratch, claudeCommand }) => claudeCommand === undefined ? undefined
    : claudeWriter({ claudeCommand, claudeConfigDir: accountFolderOf({ setting, home }), model: setting.model, scratch, tool }),
  codex: ({ setting, tool, home, scratch }) => codexWriter({ home, scratch, account: accountFolderOf({ setting, home }), model: setting.model, tool }),
};

export const liveSubscription = (context: ProviderContext) => PROVIDERS[context.setting.provider](context);

/** The comment watch uses the configured order, skipping subscriptions whose CLI is missing. */
export function liveWriters(input: {
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
  readonly subscriptions: ReadonlyArray<InferenceSubscriptionSetting>;
}) {
  const backends = input.subscriptions.flatMap((setting) => {
    const backend = liveSubscription({ ...input, setting, tool: subscriptionName(setting) });
    return backend === undefined ? [] : [backend];
  });
  return backends.length === 0 ? undefined : selectWriter(backends);
}
