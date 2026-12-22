import { Option } from 'effect';
import { ticketWatch } from '../ticket-watch';

/** A Linear project's link, without its name or view. */
export const linearLink = (input: string): Option.Option<string> => {
  const url = URL.parse(input);
  if (!url || url.origin !== 'https://linear.app' || url.username || url.password) return Option.none();
  const match = /^\/([\w-]+)\/project\/(?:[^/]+-)?([a-z0-9]{12})(?:\/(?:overview|issues|updates|milestones))?\/?$/i.exec(url.pathname);
  return match === null ? Option.none() : Option.some(`${url.origin}/${match[1]}/project/${match[2]}`.toLowerCase());
};

export const linearWatch = ticketWatch({ kind: 'linear', linkOf: linearLink, expected: 'a Linear project link, such as https://linear.app/workspace/project/abcdef123456' });
