/** EVERY KIND OF PLACE THE WATCH KNOWS: the one list of them. */
import { confluencePageKind } from './confluence-page/kind';
import { discordChannelKind } from './discord-channel/kind';
import { gitHubPullRequestsKind } from './github-pull-requests/kind';
import { googleDocKind } from './google-doc/kind';
import type { ISourceKind } from './kind';

export const KINDS: ReadonlyArray<ISourceKind> = [googleDocKind, gitHubPullRequestsKind, confluencePageKind, discordChannelKind];
