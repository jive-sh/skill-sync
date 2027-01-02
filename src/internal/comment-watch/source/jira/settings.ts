import { Array as EffectArray, Option } from 'effect';
import { ticketWatch } from '../ticket-watch';

const matchGroup = (pattern: RegExp, input: string): Option.Option<string> =>
  Option.fromNullOr(pattern.exec(input)).pipe(
    Option.flatMap((match) => EffectArray.get(match, 1)),
    Option.flatMap(Option.fromUndefinedOr),
  );

/** A Jira Cloud project's link, without its board, filters or view. */
export const jiraLink = (input: string): Option.Option<string> =>
  Option.fromNullOr(URL.parse(input)).pipe(
    Option.filter((url) =>
      url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      /^[a-z0-9][a-z0-9-]*\.(?:atlassian\.net|jira\.com)$/.test(url.hostname),
    ),
    Option.flatMap((url) =>
      Option.orElse(
        matchGroup(/^\/(?:jira\/(?:software\/(?:c\/)?|core\/|servicedesk\/)?|servicedesk\/)?projects\/([a-z][a-z0-9_]*)(?:\/.*)?$/i, url.pathname),
        () => matchGroup(/^\/browse\/([a-z][a-z0-9_]*)\/?$/i, url.pathname),
      ).pipe(Option.map((key) => `${url.origin}/projects/${key.toUpperCase()}`)),
    ),
  );

export const jiraWatch = ticketWatch({ kind: 'jira', linkOf: jiraLink, expected: 'a Jira Cloud project link, such as https://company.atlassian.net/projects/KEY' });
