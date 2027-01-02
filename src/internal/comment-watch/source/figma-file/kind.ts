/** FIGMA FILES AS A KIND OF PLACE: its settings entries, its sources, its watch changes and how `skill-sync watching` shows it. */
import { Effect, Option, Schema, SchemaIssue } from 'effect';
import { readState } from '../../watching';
import { HttpApi } from '../http-api';
import type { ISourceKind } from '../kind';
import { FIGMA_TOKEN, FigmaFileSource, ORIGIN, SERVICE } from './impl';
import { FigmaOAuth, figmaGrantFile } from './oauth';
import { FigmaFileSettings, fileKeyOf, isFigmaFile } from './settings';

const decode = Schema.decodeUnknownEffect(FigmaFileSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

export const figmaFileKind: ISourceKind = {
  kind: 'figma',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  // A file is one place by its key, whatever kind of file its link names.
  places: (sources) => sources.filter(isFigmaFile).map((s) => `Figma file ${fileKeyOf(s.link)}`),
  sources: ({ settings, deps: { client, home, skillSync } }) => {
    // One sign-in for every file: Figma keeps one access token per app and account, and a renewal ends the last one.
    const signIn = new FigmaOAuth({ file: figmaGrantFile(home), skillSync, now: Date.now });
    return settings.sources.filter(isFigmaFile).map((s) =>
      new FigmaFileSource({ ...s, tag: settings.tag }, { api: new HttpApi({ client, service: SERVICE, origin: ORIGIN, ...FIGMA_TOKEN, headers: {}, signIn }) }));
  },
  change: ({ settings, change }) => {
    if (change.kind !== 'figma') return settings;
    const { sources } = settings;
    const same = (s: (typeof sources)[number]) => isFigmaFile(s) && fileKeyOf(s.link) === fileKeyOf(change.link);
    if (change.action === 'unwatch') return sources.some(same) ? { ...settings, sources: sources.filter((s) => !same(s)) } : settings;
    return sources.some(same) ? settings : { ...settings, sources: [...sources, { kind: 'figma', link: change.link }] };
  },
  watched: (p) => ({ kind: 'figma', name: p.name, link: p.link, ...readState(p) }),
  lines: ({ place, line }) => (place.kind === 'figma'
    ? [line({ depth: 0, name: Option.getOrElse(Option.fromNullOr(place.name), () => 'a Figma file'), state: place })]
    : []),
};
