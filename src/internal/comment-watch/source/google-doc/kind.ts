/** GOOGLE DOCS AS A KIND OF PLACE: its settings entries, its sources, its watch change and how `skill-sync watching` shows it. */
import { Effect, Schema, SchemaIssue } from 'effect';
import { entryState, readState } from '../../watching';
import type { ISourceKind } from '../kind';
import { GoogleDocSource } from './impl';
import { GoogleOAuth } from './oauth';
import { GoogleDocSettings, googleSignIn, isGoogleDoc } from './settings';

const decode = Schema.decodeUnknownEffect(GoogleDocSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

export const googleDocKind: ISourceKind = {
  kind: 'google-doc',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  places: (sources) => sources.filter(isGoogleDoc).flatMap((s) => [s.document, ...s.tabs.map((t) => `${s.document} ${t}`)]),
  sources: ({ settings, deps }) => settings.sources.filter(isGoogleDoc).map((s) =>
    new GoogleDocSource({ ...s, tag: settings.tag }, {
      client: deps.client, signIn: 'googleAccount' in s
        ? new GoogleOAuth({ home: deps.home, account: s.googleAccount })
        : deps.signIn({ service: 'Google Docs', command: s.tokenCommand }),
    })),
  change: ({ settings, change }) => {
    if (change.kind !== 'doc' || !settings.sources.some((s) => isGoogleDoc(s) && s.document === change.document)) return settings;
    const sources = settings.sources.filter((s) => !isGoogleDoc(s) || s.document !== change.document);
    // Preserve a sole legacy sign-in when its last Doc is removed, so Drive can still list Docs.
    const keepGoogle = settings.google === undefined && !sources.some(isGoogleDoc) ? googleSignIn(settings) : undefined;
    return { ...settings, sources, ...(keepGoogle === undefined ? {} : { google: keepGoogle }) };
  },
  watched: (p) => {
    // A covering tab by its path; no id is shown, so one no read has named is only a subtab.
    const pathOf = (id: string) => p.entries.find((e) => e.id === id)?.name ?? 'a subtab';
    return {
      kind: 'google-doc', title: p.name, link: p.link, ...readState(p),
      subtabs: p.entries.map((e) => ({ path: e.name, link: e.link, coveredBy: e.coveredBy === undefined || e.coveredBy === null ? null : pathOf(e.coveredBy), ...entryState(p, e) })),
    };
  },
  // A covered tab is a line under the listed tab covering it, and names it.
  lines: ({ place, line }) => (place.kind !== 'google-doc' ? [] : [
    line({ depth: 0, name: place.title ?? 'a Google Doc', state: place }),
    ...place.subtabs.map((t) => (t.coveredBy === null
      ? line({ depth: 1, name: t.path ?? 'a subtab', state: t })
      : line({ depth: 2, name: `${t.path ?? 'a subtab'}, covered by ${t.coveredBy}`, state: t }))),
  ]),
};
