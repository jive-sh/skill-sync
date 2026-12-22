/** WHEN SOMETHING WATCHED WAS LAST READ, and since when and why it can't be, as `skill-sync watching` gives and prints it. */

/** Times are ISO 8601. */
export interface ReadState {
  readonly lastRead: string | null;
  readonly failing: { readonly since: string; readonly reason: string } | null;
}

/** Control characters as spaces: a title is whatever its author typed, and a terminal obeys some of them. */
export const plainText = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

export const stateWords = (r: ReadState, at: (time: string) => string): string => {
  if (r.failing !== null) return `failing since ${at(r.failing.since)}: ${r.failing.reason}; ${r.lastRead === null ? 'never read' : `last read ${at(r.lastRead)}`}`;
  return r.lastRead === null ? 'not read yet' : `read ${at(r.lastRead)}`;
};
