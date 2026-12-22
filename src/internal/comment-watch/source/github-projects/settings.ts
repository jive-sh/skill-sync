import { Option } from 'effect';
import { ticketWatch } from '../ticket-watch';

/** A GitHub project's link, without its view. */
export const gitHubProjectLink = (input: string): Option.Option<string> => {
  const url = URL.parse(input);
  if (!url || url.origin !== 'https://github.com' || url.username || url.password) return Option.none();
  const match = /^\/(orgs|users)\/([a-z0-9-]+)\/projects\/([1-9]\d*)(?:\/views\/\d+)?\/?$/i.exec(url.pathname);
  // GitHub's GraphQL takes the number as a 32-bit integer.
  if (match === null || Number(match[3]) > 2147483647) return Option.none();
  return Option.some(`${url.origin}/${match[1]}/${match[2]}/projects/${match[3]}`.toLowerCase());
};

export const gitHubProjectsWatch = ticketWatch({ kind: 'github-projects', linkOf: gitHubProjectLink, expected: 'a GitHub project link, such as https://github.com/orgs/company/projects/1' });
