/** CONFLUENCE PAGES AS A KIND OF PLACE: its settings entries, its sources, its watch changes and how `skill-sync watching` shows it. */
import { Array as EffectArray, Effect, Option, Schema, SchemaIssue } from 'effect';
import type { SourceSettings } from '../../settings';
import { entryState, readState } from '../../watching';
import type { ISourceKind } from '../kind';
import { SERVICE } from './api';
import { ChromeTab } from './chrome-tab';
import { ConfluencePageSource } from './impl';
import { ChromeSiteSession } from './session';
import { ConfluencePageSettings, isConfluencePages } from './settings';

const decode = Schema.decodeUnknownEffect(ConfluencePageSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

export const confluencePageKind: ISourceKind = {
  kind: 'confluence',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  places: (sources) => sources.filter(isConfluencePages).flatMap((s) => [s.site, ...s.pages.map((p) => `${s.site} ${p}`)]),
  // One source a site: one Chrome tab on it serves every page there.
  sources: ({ settings, deps }) => settings.sources.filter(isConfluencePages).map((s) => new ConfluencePageSource({ ...s, tag: settings.tag }, {
    session: new ChromeSiteSession({ tab: new ChromeTab({ origin: s.site, service: SERVICE, home: deps.home }), service: SERVICE }),
  })),
  change: ({ settings, change }) => {
    if (change.kind !== 'page') return settings;
    const { sources } = settings;
    if (change.action === 'watch') {
      const { site, page } = change;
      const maybeOnSite = EffectArray.findFirst(sources.filter(isConfluencePages), (s) => s.site === site);
      if (Option.isNone(maybeOnSite)) return { ...settings, sources: [...sources, { kind: 'confluence', site, pages: [page] }] };
      const onSite = maybeOnSite.value;
      if (onSite.pages.includes(page)) return settings;
      return { ...settings, sources: sources.map((s) => (s === onSite ? { ...onSite, pages: [...onSite.pages, page] } : s)) };
    }
    const maybeChangeSite = Option.fromUndefinedOr(change.site);
    const named = (s: SourceSettings) =>
      isConfluencePages(s) &&
      Option.match(maybeChangeSite, { onNone: () => true, onSome: (site) => s.site === site }) &&
      s.pages.includes(change.page);
    if (!sources.some(named)) return settings;
    return { ...settings, sources: sources.flatMap((s): ReadonlyArray<SourceSettings> => {
      if (!named(s) || !isConfluencePages(s)) return [s];
      const remaining = s.pages.filter((p) => p !== change.page);
      return Option.match(EffectArray.head(remaining), {
        onNone: (): ReadonlyArray<SourceSettings> => [],
        onSome: (first): ReadonlyArray<SourceSettings> => [{ ...s, pages: [first, ...remaining.slice(1)] }],
      });
    }) };
  },
  watched: (p) => ({
    kind: 'confluence', site: p.id, link: p.link, ...readState(p),
    pages: p.entries.map((e) => ({ title: e.name, link: e.link, ...entryState(p, e) })),
  }),
  lines: ({ place, line }) => (place.kind !== 'confluence' ? [] : [
    line({ depth: 0, name: `Confluence at ${place.site}`, state: place }),
    ...place.pages.map((page) => line({ depth: 1, name: Option.getOrElse(Option.fromNullOr(page.title), () => 'a page'), state: page })),
  ]),
};
