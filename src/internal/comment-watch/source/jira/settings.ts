import { Option } from 'effect';
import { ticketWatch } from '../ticket-watch';

/** A Jira Cloud project's link, without its board, filters or view. */
export const jiraLink = (input: string): Option.Option<string> => {
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return Option.none();
  if (!/^[a-z0-9][a-z0-9-]*\.(?:atlassian\.net|jira\.com)$/.test(url.hostname)) return Option.none();
  const key = /^\/(?:jira\/(?:software\/(?:c\/)?|core\/|servicedesk\/)?|servicedesk\/)?projects\/([a-z][a-z0-9_]*)(?:\/.*)?$/i.exec(url.pathname)?.[1]
    ?? /^\/browse\/([a-z][a-z0-9_]*)\/?$/i.exec(url.pathname)?.[1];
  return key === undefined ? Option.none() : Option.some(`${url.origin}/projects/${key.toUpperCase()}`);
};

export const jiraWatch = ticketWatch({ kind: 'jira', linkOf: jiraLink, expected: 'a Jira Cloud project link, such as https://company.atlassian.net/projects/KEY' });
