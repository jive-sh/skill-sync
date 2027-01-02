/** WHEN SOMETHING WATCHED WAS LAST READ, and since when and why it can't be, as `skill-sync watching` gives and prints it. */
import { Option } from 'effect';

/** Times are ISO 8601. */
export interface ReadState {
  readonly lastRead: string | null;
  readonly failing: { readonly since: string; readonly reason: string } | null;
}

/** Control characters as spaces: a title is whatever its author typed, and a terminal obeys some of them. */
export const plainText = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

export const stateWords = (r: ReadState, at: (time: string) => string): string => {
  const maybeLastRead = Option.fromNullOr(r.lastRead);
  return Option.match(Option.fromNullOr(r.failing), {
    onSome: (failing) => `failing since ${at(failing.since)}: ${failing.reason}; ${Option.match(maybeLastRead, {
      onNone: () => 'never read',
      onSome: (lastRead) => `last read ${at(lastRead)}`,
    })}`,
    onNone: () => Option.match(maybeLastRead, {
      onNone: () => 'not read yet',
      onSome: (lastRead) => `read ${at(lastRead)}`,
    }),
  });
};
