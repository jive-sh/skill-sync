/** CONFLUENCE PAGES AS A KIND OF PLACE: its settings entries, its sources, its watch changes and how `skill-sync watching` shows it. */
import { Effect, Schema, SchemaIssue } from 'effect';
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
  places: (sources) => sources.filter(isConfluencePages).flatMap((s) => [s.site, ...s.pages.map((p) => `${s.site} ${p.page}`)]),
  // One source a site: one Chrome tab on it serves every page there.
  sources: ({ settings, deps }) => settings.sources.filter(isConfluencePages).map((s) => new ConfluencePageSource({ ...s, tag: settings.tag }, {
    session: new ChromeSiteSession({ tab: new ChromeTab({ origin: s.site, service: SERVICE, home: deps.home }), service: SERVICE }),
  })),
  change: ({ settings, change }) => {
    if (change.kind !== 'page') return settings;
    const { sources } = settings;
    if (change.action === 'watch') {
      const { site, page, project } = change;
      const onSite = sources.filter(isConfluencePages).find((s) => s.site === site);
      if (onSite === undefined) return { ...settings, sources: [...sources, { kind: 'confluence', site, pages: [{ page, project }] }] };
      const current = onSite.pages.find((p) => p.page === page);
      if (current?.project === project) return settings;
      // Watched already: from now on it is answered by the project named now.
      const answeredBy = (p: (typeof onSite.pages)[number]) => (p.page === page ? { page, project } : p);
      const [first, ...rest] = onSite.pages;
      const pages: typeof onSite.pages = current === undefined ? [first, ...rest, { page, project }] : [answeredBy(first), ...rest.map(answeredBy)];
      return { ...settings, sources: sources.map((s) => (s === onSite ? { ...onSite, pages } : s)) };
    }
    const named = (s: SourceSettings) => isConfluencePages(s) && (change.site === undefined || s.site === change.site) && s.pages.some((p) => p.page === change.page);
    if (!sources.some(named)) return settings;
    return { ...settings, sources: sources.flatMap((s): ReadonlyArray<SourceSettings> => {
      if (!named(s) || !isConfluencePages(s)) return [s];
      const [first, ...rest] = s.pages.filter((p) => p.page !== change.page);
      return first === undefined ? [] : [{ ...s, pages: [first, ...rest] }];
    }) };
  },
  watched: (p) => ({
    kind: 'confluence', site: p.id, link: p.link, ...readState(p),
    pages: p.entries.map((e) => ({ title: e.name, link: e.link, ...entryState(p, e) })),
  }),
  lines: ({ place, line }) => (place.kind !== 'confluence' ? [] : [
    line({ depth: 0, name: `Confluence at ${place.site}`, state: place }),
    ...place.pages.map((page) => line({ depth: 1, name: page.title ?? 'a page', state: page })),
  ]),
};
