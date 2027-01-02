/** WHAT PR WATCH IS WATCHING, as its own scans found it, for `skill-sync watching`. All pure. */
import { Option, String as EffectString } from 'effect';
import { plainText, stateWords, type ReadState } from '../read-state';

export interface WatchedRule extends ReadState {
  readonly id: string;
  readonly organization: string;
  readonly inputs: readonly string[];
  readonly destination: string;
  readonly harness: string;
  readonly login: string | null;
  readonly matches: number | null;
}

/** Each rule PR Watch runs, or why it runs none. */
export type PrWatching =
  | { readonly state: 'watching'; readonly rules: readonly WatchedRule[] }
  | { readonly state: 'nothing set up' }
  | { readonly state: 'not watching'; readonly reason: string };

/** What `skill-sync watching` prints: a line for each rule, or for why none runs; nothing where none is set up. */
export const prWatchingLines = (watching: PrWatching, at: (time: string) => string): ReadonlyArray<string> => {
  if (watching.state === 'nothing set up') return [];
  if (watching.state === 'not watching') return [`PR Watch is not running: ${plainText(watching.reason)}`];
  return watching.rules.map((r) => {
    const maybeLogin = Option.fromNullOr(r.login).pipe(Option.filter((login) => !EffectString.isEmpty(login)));
    const maybeMatches = Option.fromNullOr(r.matches);
    return plainText([
      'PR Watch ' + r.id,
      r.organization,
      r.inputs.join(' + '),
      '→ ' + r.destination,
      'via ' + r.harness,
      ...Option.match(Option.all({ login: maybeLogin, matches: maybeMatches }), {
        onNone: () => [],
        onSome: ({ login, matches }) => [login, `${matches} matched`],
      }),
      stateWords(r, at),
    ].join('  '));
  });
};
