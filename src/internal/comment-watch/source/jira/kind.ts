import path from 'node:path';
import { ChromeTab } from '../confluence-page/chrome-tab';
import { ChromeSiteSession } from '../confluence-page/session';
import { HttpApi } from '../http-api';
import type { SourceDeps } from '../kind';
import { FileSignIn } from '../sign-in';
import { ticketKind } from '../ticket-watch';
import { JiraSource } from './impl';
import { atlassian, JiraOAuth } from './jira-oauth';
import { jiraWatch } from './settings';

/** The signed-in Chrome on macOS, and a local OAuth token elsewhere. */
const sessionFor = ({ origin, deps }: { readonly origin: string; readonly deps: SourceDeps }) => {
  const { client, home } = deps;
  if (process.platform === 'darwin') return new ChromeSiteSession({ service: 'Jira', tab: new ChromeTab({ origin, service: 'Jira', home }) });
  return new JiraOAuth(origin, new HttpApi({
    client, service: 'Jira', origin: atlassian, headers: {}, scheme: 'Bearer', privateContent: true,
    signIn: new FileSignIn({ service: 'Jira', requirePrivate: true, file: path.join(home, '.jive', 'comment-watch-jira-token'), missing: 'Jira needs a private local OAuth access token' }),
  }));
};

export const jiraKind = ticketKind({
  kind: 'jira', Settings: jiraWatch.Settings,
  source: ({ watch, tag, deps }) => new JiraSource({ watch, tag, session: sessionFor({ origin: new URL(watch.link).origin, deps }) }),
});
