/** The Slack fixture with comment watch's source reading it. */
import { Effect } from 'effect';
import { SlackApi } from '../../../slack/api';
import { saveSlackTokens } from '../../../slack/credentials';
import { CHANNEL, FakeSlack as SlackFixture, tokens } from '../../../slack/fake-slack.test';
import { SlackChannelSource } from './impl';
import type { SlackChannelSettings } from './settings';

export { CHANNEL, MENTION, tokens } from '../../../slack/fake-slack.test';

export class FakeSlack extends SlackFixture {
  source(tokenFile: string, project = 'project', channels: ReadonlyArray<SlackChannelSettings> = [{ kind: 'slack-channel', channel: CHANNEL, project }]) {
    Effect.runSync(saveSlackTokens({ file: tokenFile, tokens }));
    return new SlackChannelSource({
      channels, tag: 'clanker',
      api: new SlackApi({ client: this.client(), tokenFile, now: () => this.later() }),
    });
  }
}
