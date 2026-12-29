/** EVERY KIND OF PLACE THE WATCH KNOWS: the one list of them. */
import { confluencePageKind } from './confluence-page/kind';
import { discordChannelKind } from './discord-channel/kind';
import { figmaFileKind } from './figma-file/kind';
import { gitHubPullRequestsKind } from './github-pull-requests/kind';
import { googleDocKind } from './google-doc/kind';
import { slackChannelKind } from './slack-channel/kind';
import { gitHubProjectsKind } from './github-projects/kind';
import { jiraKind } from './jira/kind';
import { linearKind } from './linear/kind';
import type { ISourceKind } from './kind';

export const KINDS: ReadonlyArray<ISourceKind> = [googleDocKind, gitHubPullRequestsKind, confluencePageKind, discordChannelKind, slackChannelKind, jiraKind, linearKind, gitHubProjectsKind, figmaFileKind];
