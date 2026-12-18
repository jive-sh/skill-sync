import { Option, Schema } from 'effect';
import type { SourceSettings } from '../../settings';

/** Only provider-owned HTTPS origins and project paths. Discard filters, view numbers and display names. */
export const projectLink = (input: string): Option.Option<string> => {
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return Option.none();
  const { origin, hostname, pathname } = url;
  if (hostname === 'github.com') {
    const match = /^\/(orgs|users)\/([a-z0-9-]+)\/projects\/([1-9]\d*)(?:\/views\/\d+)?\/?$/i.exec(pathname);
    if (match && Number(match[3]) <= 2147483647) return Option.some(`${origin}/${match[1]}/${match[2]}/projects/${match[3]}`.toLowerCase());
  }
  if (hostname === 'linear.app') {
    const match = /^\/([\w-]+)\/project\/(?:[^/]+-)?([a-z0-9]{12})(?:\/(?:overview|issues|updates|milestones))?\/?$/i.exec(pathname);
    if (match) return Option.some(`${origin}/${match[1]}/project/${match[2]}`.toLowerCase());
  }
  if (/^[a-z0-9][a-z0-9-]*\.(?:atlassian\.net|jira\.com)$/.test(hostname)) {
    const key = /^\/(?:jira\/(?:software\/(?:c\/)?|core\/|servicedesk\/)?|servicedesk\/)?projects\/([a-z][a-z0-9_]*)(?:\/.*)?$/i.exec(pathname)?.[1]
      ?? /^\/browse\/([a-z][a-z0-9_]*)\/?$/i.exec(pathname)?.[1];
    if (key) return Option.some(`${origin}/projects/${key.toUpperCase()}`);
  }
  return Option.none();
};

const Link = Schema.String.check(Schema.makeFilter((link) => Option.getOrNull(projectLink(link)) === link || 'expected a canonical Jira Cloud, Linear or GitHub Projects link'));
export const ProjectSettings = Schema.Struct({
  kind: Schema.Literal('project'), link: Link, project: Schema.NonEmptyString,
  watchId: Schema.NonEmptyString, generation: Schema.NonEmptyString,
});
export type ProjectSettings = typeof ProjectSettings.Type;
export const isProject = (s: SourceSettings): s is ProjectSettings => s.kind === 'project';
export const ProjectWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('project'), link: Link, project: Schema.NonEmptyString }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('project'), link: Link }),
]);
