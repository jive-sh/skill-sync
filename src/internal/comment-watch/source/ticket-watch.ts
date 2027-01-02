/**
 * A WATCHED PROJECT OF TICKETS, as the settings, the watch commands and `skill-sync watching` know it: a link to it, the same
 * for Jira, Linear and GitHub Projects. Each says which links are its own.
 */
import { Array as EffectArray, Effect, Option, Schema, SchemaIssue } from 'effect';
import { randomUUID } from 'node:crypto';
import type { SourceSettings } from '../settings';
import { readState } from '../watching';
import type { ICommentSource } from './interface';
import type { ISourceKind, SourceDeps } from './kind';

export type TicketKind = 'jira' | 'linear' | 'github-projects';

/** The settings entry and the watch changes of one kind. `linkOf` gives a link's one canonical form, and none for any other platform's; `expected` says which links it takes. */
export const ticketWatch = <Kind extends TicketKind>(input: { readonly kind: Kind; readonly linkOf: (link: string) => Option.Option<string>; readonly expected: string }) => {
  const { linkOf, expected } = input;
  const kind = Schema.Literal(input.kind);
  const Link = Schema.String.check(Schema.makeFilter((link) => Option.contains(linkOf(link), link) || `expected ${expected}`));
  return {
    linkOf, expected,
    Settings: Schema.Struct({ kind, link: Link, watchId: Schema.NonEmptyString, generation: Schema.NonEmptyString }),
    Change: Schema.Union([
      Schema.Struct({ action: Schema.Literal('watch'), kind, link: Link }),
      Schema.Struct({ action: Schema.Literal('unwatch'), kind, link: Link }),
    ]),
  };
};
export type TicketSettings = ReturnType<typeof ticketWatch<TicketKind>>['Settings']['Type'];

const formatIssue = SchemaIssue.makeFormatterDefault();

export const ticketKind = (input: {
  readonly kind: TicketKind;
  readonly Settings: Schema.Codec<TicketSettings, unknown>;
  readonly source: (input: { readonly watch: TicketSettings; readonly tag: string; readonly deps: SourceDeps }) => ICommentSource;
}): ISourceKind => {
  const { kind } = input;
  const decode = Schema.decodeUnknownEffect(input.Settings, { onExcessProperty: 'error' });
  const isKind = (source: SourceSettings): source is TicketSettings => source.kind === kind;
  return {
    kind,
    decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
    places: (sources) => sources.filter(isKind).map((s) => s.link),
    sources: ({ settings, deps }) => settings.sources.filter(isKind).map((watch) => input.source({ watch, tag: settings.tag, deps })),
    change: ({ settings, change }) => {
      if (change.kind !== kind) return settings;
      const { sources } = settings;
      const maybeCurrent = EffectArray.findFirst(sources.filter(isKind), (s) => s.link === change.link);
      if (change.action === 'unwatch') {
        return Option.match(maybeCurrent, {
          onNone: () => settings,
          onSome: (current) => ({ ...settings, sources: sources.filter((s) => s !== current) }),
        });
      }
      return Option.isSome(maybeCurrent) ? settings : { ...settings, sources: [...sources, { kind, link: change.link, watchId: randomUUID(), generation: randomUUID() }] };
    },
    watched: (p) => ({ kind, name: p.name, link: p.link, ...readState(p) }),
    lines: ({ place, line }) => (place.kind === kind
      ? [line({ depth: 0, name: Option.getOrElse(Option.fromNullOr(place.name), () => 'Project'), state: place })]
      : []),
  };
};
