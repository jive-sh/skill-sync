/** WHAT THE WATCH IS WATCHING, AS `skill-sync watching` GIVES IT: each place by its own kind (`source/kinds.ts`). All pure. */
import { Array as EffectArray, Option } from 'effect';
import { KINDS } from './source/kinds';
import { plainText, stateWords, type KeptPlace, type WatchedPlace, type Watching } from './watching';

/** A kept place as the command gives it. */
export const watchedPlace = (p: KeptPlace): WatchedPlace =>
  Option.match(EffectArray.findFirst(KINDS, (k) => k.kind === p.kind), {
    onNone: () => { throw new Error(`a place of a kind this version does not know: ${p.kind}`); },
    onSome: (kind) => kind.watched(p),
  });

/** What `skill-sync watching` prints, a line each: the name, when it was read, the link. */
export const watchingLines = (watching: Watching, at: (time: string) => string): ReadonlyArray<string> => {
  if (watching.state === 'nothing set up') return ['nothing is set up to watch'];
  if (watching.state === 'not watching') return [`nothing is watched: ${plainText(watching.reason)}`];
  const line = ({ depth, name, state }: { readonly depth: number; readonly name: string; readonly state: Parameters<typeof stateWords>[0] & { readonly link: string } }) =>
    `${'  '.repeat(depth)}${plainText(name)}  ${plainText(stateWords(state, at))}  ${state.link}`;
  return watching.places.flatMap((place) => KINDS.flatMap((kind) => kind.lines({ place, line })));
};
