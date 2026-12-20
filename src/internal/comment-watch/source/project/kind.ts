import { Effect, Schema, SchemaIssue } from 'effect';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readState } from '../../watching';
import { ChromeTab } from '../confluence-page/chrome-tab';
import { ChromeSiteSession } from '../confluence-page/session';
import { HttpApi } from '../http-api';
import type { ISourceKind, SourceDeps } from '../kind';
import { FileSignIn } from '../sign-in';
import { GitHubProject } from './github';
import { ProjectSource } from './impl';
import { atlassian, JiraOAuth } from './jira-oauth';
import { JiraProject } from './jira';
import { LinearProject } from './linear';
import { isProject, ProjectSettings } from './settings';

const decode = Schema.decodeUnknownEffect(ProjectSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

const provider = (link: string, deps: SourceDeps) => {
  const url = new URL(link);
  const { client, home } = deps;
  if (url.hostname === 'github.com') return new GitHubProject(url, new HttpApi({
    client, service: 'GitHub', origin: 'https://api.github.com', headers: { Accept: 'application/vnd.github+json' },
    scheme: 'Bearer', signIn: deps.signIn({ service: 'GitHub', command: ['gh', 'auth', 'token'] }), privateContent: true,
  }));
  if (url.hostname === 'linear.app') {
    const signIn = new FileSignIn({ service: 'Linear', requirePrivate: true, file: path.join(home, '.jive', 'comment-watch-linear-token'), missing: 'Linear needs a local OAuth access token' });
    const api = (origin: string) => new HttpApi({ client, service: 'Linear', origin, headers: {}, scheme: 'Bearer', privateContent: true, signIn });
    return new LinearProject(url, api('https://api.linear.app'), api('https://uploads.linear.app'));
  }
  if (process.platform !== 'darwin') return new JiraProject(url, new JiraOAuth(url.origin, new HttpApi({
    client, service: 'Jira', origin: atlassian, headers: {}, scheme: 'Bearer', privateContent: true,
    signIn: new FileSignIn({ service: 'Jira', requirePrivate: true, file: path.join(home, '.jive', 'comment-watch-jira-token'), missing: 'Jira needs a private local OAuth access token' }),
  })));
  return new JiraProject(url, new ChromeSiteSession({
    service: 'Jira', tab: new ChromeTab({ origin: url.origin, service: 'Jira', home }),
  }));
};

export const projectKind: ISourceKind = {
  kind: 'project',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  places: (sources) => sources.filter(isProject).map((s) => s.link),
  sources: ({ settings, deps }) => settings.sources.filter(isProject).map((s) =>
    new ProjectSource(s, settings.tag, provider(s.link, deps))),
  change: ({ settings, change }) => {
    if (change.kind !== 'project') return settings;
    const { sources } = settings;
    const current = sources.filter(isProject).find((s) => s.link === change.link);
    if (change.action === 'unwatch') return current ? { ...settings, sources: sources.filter((s) => s !== current) } : settings;
    if (current?.project === change.project) return settings;
    const next: ProjectSettings = {
      kind: 'project', link: change.link, project: change.project, watchId: current?.watchId ?? randomUUID(), generation: randomUUID(),
    };
    return { ...settings, sources: current ? sources.map((s) => s === current ? next : s) : [...sources, next] };
  },
  watched: (p) => ({ kind: 'project', name: p.name, link: p.link, project: p.entries[0]!.id, ...readState(p) }),
  lines: ({ place, line }) => place.kind === 'project'
    ? [line({ depth: 0, name: `${place.name ?? 'Project'} → T3 ${place.project}`, state: place })] : [],
};
