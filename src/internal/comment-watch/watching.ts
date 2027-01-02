/**
 * WHAT THE WATCH IS WATCHING, AS ITS OWN READS FOUND IT, for `skill-sync watching`: each place and each settings entry in it by
 * the name its service gives it, with when it was last read and, while that fails, since when and why. Every entry the
 * settings name is listed, one that matches nothing included, and so is every entry the last read found one of them covers.
 */
import { Array as EffectArray, Option, Schema } from 'effect';
import type { ReadState } from '../read-state';
import type { SourceSettings } from './settings';
import type { TicketKind } from './source/ticket-watch';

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
  /** For an entry watched because an entry the settings list covers it (a Doc tab nested under a listed tab): that entry's id. */
  readonly coveredBy: string | null;
}
export interface NamedPlace {
  readonly id: string;
  readonly kind: SourceSettings['kind'];
  readonly name: string | null;
  readonly link: string;
  /** Why none of it could be read, in plain words, where the rest of its source was; none where it was read. */
  readonly missing: string | null;
  readonly entries: ReadonlyArray<NamedEntry>;
}

const FailureRecord = Schema.Struct({ since: Schema.Finite, reason: Schema.String });
type FailureRecord = typeof FailureRecord.Type;
const Failing = Schema.NullOr(FailureRecord);
const Pulls = Schema.NullOr(Schema.Array(Schema.Struct({ title: Schema.String, number: Schema.Finite, link: Schema.String })));
const KeptEntry = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String), link: Schema.String, pulls: Pulls, readAt: Schema.NullOr(Schema.Finite), missing: Failing,
  // Absent in what a version before 0.16.0 kept, which listed only entries the settings name.
  coveredBy: Schema.optionalKey(Schema.NullOr(Schema.String)) });
/**
 * A place as the store keeps it between reads. `failing` is the place's own: one read covers all of it. `missing` is an
 * entry's, kept apart, so a sign-in that expires later is not dated from when the entry stopped matching. Unix seconds.
 */
export const KeptPlace = Schema.Struct({
  id: Schema.String, kind: Schema.String, name: Schema.NullOr(Schema.String), link: Schema.String,
  entries: Schema.Array(KeptEntry), readAt: Schema.NullOr(Schema.Finite), failing: Failing,
});
export type KeptPlace = typeof KeptPlace.Type;

const was = (kept: Option.Option<KeptPlace>, id: string): Option.Option<KeptPlace['entries'][number]> =>
  Option.flatMap(kept, (place) => EffectArray.findFirst(place.entries, (e) => e.id === id));
const since = (before: Option.Option<FailureRecord>, now: { readonly at: number; readonly reason: string }): FailureRecord => ({
  since: Option.getOrElse(Option.map(before, (f) => f.since), () => now.at),
  reason: now.reason,
});

/** A place that could not be read: everything in it as it was last read. Pure. */
export const afterFailure = (input: { readonly kept: KeptPlace | null; readonly settings: NamedPlace; readonly at: number; readonly reason: string }): KeptPlace => {
  const priorFailing = Option.flatMap(Option.fromNullOr(input.kept), (k) => Option.fromNullOr(k.failing));
  return { ...asSet(input), failing: since(priorFailing, input) };
};

/** A place after a good read. An entry that matched nothing keeps the name it last had, and since when. Pure. */
export const afterRead = (input: { readonly kept: KeptPlace | null; readonly read: NamedPlace; readonly at: number }): KeptPlace => {
  const maybeKept = Option.fromNullOr(input.kept);
  return Option.match(Option.fromNullOr(input.read.missing), {
    onSome: (reason) => afterFailure({ kept: input.kept, settings: input.read, at: input.at, reason }),
    onNone: () => ({
      id: input.read.id,
      kind: input.read.kind,
      name: input.read.name,
      link: input.read.link,
      readAt: input.at,
      failing: Option.getOrNull(Option.none<FailureRecord>()),
      entries: input.read.entries.map((e) => {
        const before = was(maybeKept, e.id);
        return Option.match(Option.fromNullOr(e.missing), {
          onNone: () => ({ ...e, readAt: input.at, missing: Option.getOrNull(Option.none<FailureRecord>()) }),
          onSome: (reason) => ({
            ...e,
            name: Option.getOrNull(Option.orElse(Option.flatMap(before, (b) => Option.fromNullOr(b.name)), () => Option.fromNullOr(e.name))),
            pulls: Option.getOrNull(Option.map(Option.fromNullOr(e.pulls), () => [])),
            readAt: Option.getOrNull(Option.flatMap(before, (b) => Option.fromNullOr(b.readAt))),
            missing: since(Option.flatMap(before, (b) => Option.fromNullOr(b.missing)), { at: input.at, reason }),
          }),
        });
      }),
    }),
  });
};

/**
 * A place as the settings name it now, with what its reads have found: an entry no read has come to yet has none, and each
 * is followed by the entries the last read found it covers. Pure.
 */
export const asSet = ({ kept, settings }: { readonly kept: KeptPlace | null; readonly settings: NamedPlace }): KeptPlace => {
  const maybeKept = Option.fromNullOr(kept);
  const keptEntries = Option.getOrElse(Option.map(maybeKept, (k) => k.entries), () => []);
  return {
    id: settings.id,
    kind: settings.kind,
    name: Option.getOrNull(Option.orElse(Option.flatMap(maybeKept, (k) => Option.fromNullOr(k.name)), () => Option.fromNullOr(settings.name))),
    link: Option.getOrElse(Option.map(maybeKept, (k) => k.link), () => settings.link),
    readAt: Option.getOrNull(Option.flatMap(maybeKept, (k) => Option.fromNullOr(k.readAt))),
    failing: Option.getOrNull(Option.flatMap(maybeKept, (k) => Option.fromNullOr(k.failing))),
    entries: settings.entries.flatMap((e) => [
      Option.getOrElse(was(maybeKept, e.id), () => ({
        ...e,
        readAt: Option.getOrNull(Option.none<number>()),
        missing: Option.getOrNull(Option.none<FailureRecord>()),
      })),
      ...keptEntries.filter((c) => Option.contains(Option.fromNullishOr(c.coveredBy), e.id) && !settings.entries.some((s) => s.id === c.id)),
    ]),
  };
};

// ------------------------------------------------------------------------------------------- as the command gives it

export { plainText, stateWords, type ReadState } from '../read-state';
export interface WatchedPull extends ReadState { readonly title: string; readonly number: number; readonly link: string }
export interface WatchedGoogleDoc extends ReadState {
  readonly kind: 'google-doc';
  readonly title: string | null;
  readonly link: string;
  /**
   * Each watched subtab, by the titles of the tabs it is under and its own. `coveredBy` is, for a tab watched because it is
   * nested under a listed tab, that listed tab's path; none for a listed tab.
   */
  readonly subtabs: ReadonlyArray<ReadState & { readonly path: string | null; readonly link: string; readonly coveredBy: string | null }>;
}
export interface WatchedRepository extends ReadState {
  readonly kind: 'github-pull-requests';
  readonly repository: string | null;
  readonly link: string;
  readonly authors: ReadonlyArray<ReadState & { readonly author: string | null; readonly link: string; readonly openPullRequests: ReadonlyArray<WatchedPull> }>;
}
export interface WatchedConfluenceSite extends ReadState {
  readonly kind: 'confluence';
  /** The site's origin. */
  readonly site: string;
  readonly link: string;
  /** Each watched page, by its title; a draft's link opens it in the editor. */
  readonly pages: ReadonlyArray<ReadState & { readonly title: string | null; readonly link: string }>;
}
export interface WatchedDiscordChannel extends ReadState {
  readonly kind: 'discord-channel';
  /** The channel's id. */
  readonly channel: string;
  /** `#<name>`, as the last read found it. */
  readonly name: string | null;
  readonly link: string;
  /** How the bot answers there: in threads, or, while it misses something it needs for that, why not (as `failing`); none before a read says. */
  readonly threads: ReadState | null;
}
export interface WatchedSlackChannel extends ReadState {
  readonly kind: 'slack-channel';
  readonly channel: string;
  readonly name: string | null;
  readonly link: string;
}
/** A project of tickets on Jira, Linear or GitHub. */
export interface WatchedTickets extends ReadState {
  readonly kind: TicketKind;
  readonly link: string;
  readonly name: string | null;
}
export interface WatchedFigmaFile extends ReadState {
  readonly kind: 'figma';
  /** The file's name, as the last read found it. */
  readonly name: string | null;
  readonly link: string;
}
export type WatchedPlace = WatchedTickets | WatchedGoogleDoc | WatchedRepository | WatchedConfluenceSite | WatchedDiscordChannel | WatchedSlackChannel | WatchedFigmaFile;

/** What the running daemon watches, or why it watches nothing. */
export type Watching =
  | { readonly state: 'watching'; readonly places: ReadonlyArray<WatchedPlace> }
  | { readonly state: 'nothing set up' }
  | { readonly state: 'not watching'; readonly reason: string };

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
export const readState = (r: Pick<KeptPlace, 'readAt' | 'failing'>): ReadState => ({
  lastRead: Option.getOrNull(Option.map(Option.fromNullOr(r.readAt), iso)),
  failing: Option.getOrNull(Option.map(Option.fromNullOr(r.failing), (f) => ({ since: iso(f.since), reason: f.reason }))),
});

/** An entry's: the place's failure while it has one, else its own. */
export const entryState = (p: KeptPlace, e: KeptPlace['entries'][number]) => readState({
  readAt: e.readAt,
  failing: Option.getOrNull(Option.orElse(Option.fromNullOr(p.failing), () => Option.fromNullOr(e.missing))),
});
