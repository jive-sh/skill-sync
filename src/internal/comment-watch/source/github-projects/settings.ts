import { Array as EffectArray, Option } from 'effect';
import { ticketWatch } from '../ticket-watch';

const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  EffectArray.get(match, index).pipe(Option.flatMap(Option.fromUndefinedOr));

/** A GitHub project's link, without its view. */
export const gitHubProjectLink = (input: string): Option.Option<string> =>
  Option.fromNullOr(URL.parse(input)).pipe(
    Option.filter((url) => url.origin === 'https://github.com' && !url.username && !url.password),
    Option.flatMap((url) =>
      Option.fromNullOr(/^\/(orgs|users)\/([a-z0-9-]+)\/projects\/([1-9]\d*)(?:\/views\/\d+)?\/?$/i.exec(url.pathname)).pipe(
        Option.flatMap((match) =>
          Option.all({ owner: captureAt(match, 1), login: captureAt(match, 2), number: captureAt(match, 3) }).pipe(
            // GitHub's GraphQL takes the number as a 32-bit integer.
            Option.filter(({ number }) => Number(number) <= 2147483647),
            Option.map(({ owner, login, number }) => `${url.origin}/${owner}/${login}/projects/${number}`.toLowerCase()),
          ),
        ),
      ),
    ),
  );

export const gitHubProjectsWatch = ticketWatch({ kind: 'github-projects', linkOf: gitHubProjectLink, expected: 'a GitHub project link, such as https://github.com/orgs/company/projects/1' });
