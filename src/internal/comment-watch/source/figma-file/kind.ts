/** FIGMA FILES AS A KIND OF PLACE: its settings entries, its sources, its watch changes and how `skill-sync watching` shows it. */
import { Effect, Schema, SchemaIssue } from 'effect';
import path from 'node:path';
import { readState } from '../../watching';
import { HttpApi } from '../http-api';
import type { ISourceKind } from '../kind';
import { FileSignIn } from '../sign-in';
import { FIGMA_TOKEN, FigmaFileSource, ORIGIN, SERVICE } from './impl';
import { FigmaFileSettings, fileKeyOf, isFigmaFile } from './settings';

const decode = Schema.decodeUnknownEffect(FigmaFileSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

/** The file a personal access token is kept in, which Figma takes in `X-Figma-Token` (https://developers.figma.com/docs/rest-api/personal-access-tokens/). */
export const figmaTokenFile = (home: string): string => path.join(home, '.jive', 'comment-watch-figma-token');

export const figmaFileKind: ISourceKind = {
  kind: 'figma',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  // A file is one place by its key, whatever kind of file its link names.
  places: (sources) => sources.filter(isFigmaFile).map((s) => `Figma file ${fileKeyOf(s.link)}`),
  sources: ({ settings, deps: { client, home } }) => settings.sources.filter(isFigmaFile).map((s) => {
    const file = figmaTokenFile(home);
    const signIn = new FileSignIn({ service: SERVICE, requirePrivate: true, file, missing: `${SERVICE} needs a personal access token in ${file}` });
    return new FigmaFileSource({ ...s, tag: settings.tag }, { api: new HttpApi({ client, service: SERVICE, origin: ORIGIN, ...FIGMA_TOKEN, headers: {}, signIn }) });
  }),
  change: ({ settings, change }) => {
    if (change.kind !== 'figma') return settings;
    const { sources } = settings;
    const same = (s: (typeof sources)[number]) => isFigmaFile(s) && fileKeyOf(s.link) === fileKeyOf(change.link);
    if (change.action === 'unwatch') return sources.some(same) ? { ...settings, sources: sources.filter((s) => !same(s)) } : settings;
    return sources.some(same) ? settings : { ...settings, sources: [...sources, { kind: 'figma', link: change.link }] };
  },
  watched: (p) => ({ kind: 'figma', name: p.name, link: p.link, ...readState(p) }),
  lines: ({ place, line }) => (place.kind === 'figma' ? [line({ depth: 0, name: place.name ?? 'a Figma file', state: place })] : []),
};
