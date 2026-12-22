import { HttpApi } from '../http-api';
import { ORIGIN, SERVICE } from '../github-graphql';
import { ticketKind } from '../ticket-watch';
import { GitHubProjectsSource } from './impl';
import { gitHubProjectsWatch } from './settings';

export const gitHubProjectsKind = ticketKind({
  kind: 'github-projects', Settings: gitHubProjectsWatch.Settings,
  source: ({ watch, tag, deps }) => new GitHubProjectsSource({ watch, tag, api: new HttpApi({
    client: deps.client, service: SERVICE, origin: ORIGIN, headers: { Accept: 'application/vnd.github+json' },
    scheme: 'Bearer', signIn: deps.signIn({ service: SERVICE, command: ['gh', 'auth', 'token'] }), privateContent: true,
  }) }),
});
