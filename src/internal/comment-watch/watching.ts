/**
 * WHAT THE WATCH IS WATCHING, AS ITS OWN READS FOUND IT, for `skill-sync watching`: each place and each settings entry in it by
 * the name its service gives it, with when it was last read and, while that fails, since when and why. Every entry the
 * settings name is listed, one that matches nothing included.
 */
import { Schema } from 'effect';

/** An entry as a read found it. `id` is the settings' own name for it, which nothing shows. */
export interface NamedEntry {
  readonly id: string;
  /** None where no read has named it. */
  readonly name: string | null;
  readonly link: string;
  /** Why it matches nothing, in plain words; none where it was read. */
  readonly missing: string | null;
  /** For an author: their pull requests open now. None for an entry that is no author. */
  readonly pulls: ReadonlyArray<{ readonly title: string; readonly number: number; readonly link: string }> | null;
}
export interface NamedPlace {
  readonly id: string;
  readonly kind: 'google-doc' | 'github-pull-requests';
  readonly name: string | null;
  readonly link: string;
  /** Why none of it could be read, in plain words, where the rest of its source was; none where it was read. */
  readonly missing: string | null;
  readonly entries: ReadonlyArray<NamedEntry>;
}

const Failing = Schema.NullOr(Schema.Struct({ since: Schema.Finite, reason: Schema.String }));
const Pulls = Schema.NullOr(Schema.Array(Schema.Struct({ title: Schema.String, number: Schema.Finite, link: Schema.String })));
const KeptEntry = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String), link: Schema.String, pulls: Pulls, readAt: Schema.NullOr(Schema.Finite), missing: Failing });
/**
 * A place as the store keeps it between reads. `failing` is the place's own: one read covers all of it. `missing` is an
 * entry's, kept apart, so a sign-in that expires later is not dated from when the entry stopped matching. Unix seconds.
 */
export const KeptPlace = Schema.Struct({
  id: Schema.String, kind: Schema.Literals(['google-doc', 'github-pull-requests']), name: Schema.NullOr(Schema.String), link: Schema.String,
  entries: Schema.Array(KeptEntry), readAt: Schema.NullOr(Schema.Finite), failing: Failing,
});
export type KeptPlace = typeof KeptPlace.Type;

const was = (kept: KeptPlace | null, id: string) => kept?.entries.find((e) => e.id === id);
const since = (before: typeof Failing.Type | undefined, now: { readonly at: number; readonly reason: string }) => ({ since: before?.since ?? now.at, reason: now.reason });

/** A place that could not be read: everything in it as it was last read. Pure. */
export const afterFailure = (input: { readonly kept: KeptPlace | null; readonly settings: NamedPlace; readonly at: number; readonly reason: string }): KeptPlace =>
  ({ ...asSet(input), failing: since(input.kept?.failing, input) });

/** A place after a good read. An entry that matched nothing keeps the name it last had, and since when. Pure. */
export const afterRead = (input: { readonly kept: KeptPlace | null; readonly read: NamedPlace; readonly at: number }): KeptPlace => (input.read.missing !== null ? afterFailure({ ...input, settings: input.read, reason: input.read.missing }) : {
  id: input.read.id, kind: input.read.kind, name: input.read.name, link: input.read.link, readAt: input.at, failing: null,
  entries: input.read.entries.map((e) => {
    const before = was(input.kept, e.id);
    return e.missing === null
      ? { ...e, readAt: input.at, missing: null }
      : { ...e, name: before?.name ?? e.name, pulls: e.pulls === null ? null : [], readAt: before?.readAt ?? null, missing: since(before?.missing, { at: input.at, reason: e.missing }) };
  }),
});

/** A place as the settings name it now, with what its reads have found: an entry no read has come to yet has none. Pure. */
export const asSet = ({ kept, settings }: { readonly kept: KeptPlace | null; readonly settings: NamedPlace }): KeptPlace => ({
  id: settings.id, kind: settings.kind, name: kept?.name ?? settings.name, link: kept?.link ?? settings.link, readAt: kept?.readAt ?? null, failing: kept?.failing ?? null,
  entries: settings.entries.map((e) => was(kept, e.id) ?? { ...e, readAt: null, missing: null }),
});

// ------------------------------------------------------------------------------------------- as the command gives it

/** Times are ISO 8601. */
export interface ReadState {
  readonly lastRead: string | null;
  readonly failing: { readonly since: string; readonly reason: string } | null;
}
export interface WatchedPull extends ReadState { readonly title: string; readonly number: number; readonly link: string }
export interface WatchedGoogleDoc extends ReadState {
  readonly kind: 'google-doc';
  readonly title: string | null;
  readonly link: string;
  /** Each watched subtab, by the titles of the tabs it is under and its own. */
  readonly subtabs: ReadonlyArray<ReadState & { readonly path: string | null; readonly link: string }>;
}
export interface WatchedRepository extends ReadState {
  readonly kind: 'github-pull-requests';
  readonly repository: string | null;
  readonly link: string;
  readonly authors: ReadonlyArray<ReadState & { readonly author: string | null; readonly link: string; readonly openPullRequests: ReadonlyArray<WatchedPull> }>;
}
/** What the running daemon watches, or why it watches nothing. */
export type Watching =
  | { readonly state: 'watching'; readonly places: ReadonlyArray<WatchedGoogleDoc | WatchedRepository> }
  | { readonly state: 'nothing set up' }
  | { readonly state: 'not watching'; readonly reason: string };

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const readState = (r: Pick<KeptPlace, 'readAt' | 'failing'>): ReadState => ({ lastRead: r.readAt === null ? null : iso(r.readAt), failing: r.failing === null ? null : { since: iso(r.failing.since), reason: r.failing.reason } });

/** An entry's: the place's failure while it has one, else its own. */
const entryState = (p: KeptPlace, e: KeptPlace['entries'][number]) => readState({ readAt: e.readAt, failing: p.failing ?? e.missing });

export const watchedPlace = (p: KeptPlace): WatchedGoogleDoc | WatchedRepository => (p.kind === 'google-doc'
  ? { kind: p.kind, title: p.name, link: p.link, ...readState(p), subtabs: p.entries.map((e) => ({ path: e.name, link: e.link, ...entryState(p, e) })) }
  : { kind: p.kind, repository: p.name, link: p.link, ...readState(p), authors: p.entries.map((e) => ({ author: e.name, link: e.link, ...entryState(p, e), openPullRequests: (e.pulls ?? []).map((pull) => ({ ...pull, ...entryState(p, e) })) })) });

/** Control characters as spaces: a title is whatever its author typed, and a terminal obeys some of them. */
const plainText = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

const stateWords = (r: ReadState, at: (time: string) => string): string => {
  if (r.failing !== null) return `failing since ${at(r.failing.since)}: ${r.failing.reason}; ${r.lastRead === null ? 'never read' : `last read ${at(r.lastRead)}`}`;
  return r.lastRead === null ? 'not read yet' : `read ${at(r.lastRead)}`;
};

/** What `skill-sync watching` prints, a line each: the name, when it was read, the link. Pure. */
export const watchingLines = (watching: Watching, at: (time: string) => string): ReadonlyArray<string> => {
  if (watching.state === 'nothing set up') return ['nothing is set up to watch'];
  if (watching.state === 'not watching') return [`nothing is watched: ${plainText(watching.reason)}`];
  const line = (depth: number, name: string, r: ReadState & { readonly link: string }) => `${'  '.repeat(depth)}${plainText(name)}  ${plainText(stateWords(r, at))}  ${r.link}`;
  return watching.places.flatMap((p) => (p.kind === 'google-doc'
    ? [line(0, p.title ?? 'a Google Doc', p), ...p.subtabs.map((t) => line(1, t.path ?? 'a subtab', t))]
    : [line(0, p.repository ?? 'a repository', p), ...p.authors.flatMap((a) => [
      line(1, `${a.author ?? 'an author'}${a.failing === null && a.lastRead !== null && a.openPullRequests.length === 0 ? ' (no open pull requests)' : ''}`, a),
      ...a.openPullRequests.map((pull) => line(2, `${pull.title} #${pull.number}`, pull)),
    ])]));
};
