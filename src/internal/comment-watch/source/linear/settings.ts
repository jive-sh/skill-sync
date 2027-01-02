import { Array as EffectArray, Option } from 'effect';
import { ticketWatch } from '../ticket-watch';

const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  EffectArray.get(match, index).pipe(Option.flatMap(Option.fromUndefinedOr));

/** A Linear project's link, without its name or view. */
export const linearLink = (input: string): Option.Option<string> =>
  Option.fromNullOr(URL.parse(input)).pipe(
    Option.filter((url) => url.origin === 'https://linear.app' && !url.username && !url.password),
    Option.flatMap((url) =>
      Option.fromNullOr(/^\/([\w-]+)\/project\/(?:[^/]+-)?([a-z0-9]{12})(?:\/(?:overview|issues|updates|milestones))?\/?$/i.exec(url.pathname)).pipe(
        Option.flatMap((match) =>
          Option.all({ workspace: captureAt(match, 1), id: captureAt(match, 2) }).pipe(
            Option.map(({ workspace, id }) => `${url.origin}/${workspace}/project/${id}`.toLowerCase()),
          ),
        ),
      ),
    ),
  );

export const linearWatch = ticketWatch({ kind: 'linear', linkOf: linearLink, expected: 'a Linear project link, such as https://linear.app/workspace/project/abcdef123456' });
