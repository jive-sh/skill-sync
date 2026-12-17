import { claudeWriter } from './claude';
import { codexWriter } from './codex';
import type { InferenceSubscription } from './interface';
import { selectWriter } from './selection';
import { accountFolderOf, subscriptionName, type InferenceSubscriptionSetting } from './subscriptions';

/** What a provider needs to run one configured subscription on this machine. */
interface ProviderContext {
  readonly setting: InferenceSubscriptionSetting;
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
}

/** Each provider the settings can name, as its subscription on this machine; none where its CLI is not installed. */
const PROVIDERS: Readonly<Record<InferenceSubscriptionSetting['provider'], (context: ProviderContext) => InferenceSubscription | undefined>> = {
  claude: ({ setting, home, scratch, claudeCommand }) => claudeCommand === undefined ? undefined
    : claudeWriter({ claudeCommand, claudeConfigDir: accountFolderOf({ setting, home }), model: setting.model, scratch, tool: subscriptionName(setting) }),
  codex: ({ setting, home, scratch }) => codexWriter({ home, scratch, account: accountFolderOf({ setting, home }), model: setting.model, tool: subscriptionName(setting) }),
};

/**
 * The configured inference subscriptions, in their order, as one writer (`selectWriter`): every agent step of the comment
 * watch and of skill refinement calls a model through it. A subscription whose CLI is not installed is left out; none at all
 * where no subscription can run here.
 */
export function liveWriters(input: {
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
  readonly subscriptions: ReadonlyArray<InferenceSubscriptionSetting>;
}) {
  const backends = input.subscriptions.flatMap((setting) => {
    const backend = PROVIDERS[setting.provider]({ setting, home: input.home, scratch: input.scratch, claudeCommand: input.claudeCommand });
    return backend === undefined ? [] : [backend];
  });
  return backends.length === 0 ? undefined : selectWriter(backends);
}
