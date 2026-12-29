/** A FIGMA FILE IN THE SETTINGS: the file whose comments are watched, by its link. */
import { Option, Schema } from 'effect';
import type { SourceSettings } from '../../settings';

const ORIGINS = ['https://www.figma.com', 'https://figma.com'];

/**
 * A Figma file's link as `https://www.figma.com/<kind of file>/<file key>`, from the link the browser shows, whose last part
 * is the file's name: "The file key can be parsed from any Figma file url: https://www.figma.com/:file_type/:file_key/:file_name"
 * (https://developers.figma.com/docs/rest-api/file-endpoints/#get-files-endpoint). None for any other link, one with more parts
 * (a branch's) included, so a link is never taken for a file it does not name. Pure.
 */
export const figmaFileLink = (input: string): Option.Option<string> => {
  const url = URL.parse(input.trim());
  if (url === null || !ORIGINS.includes(url.origin) || url.username || url.password) return Option.none();
  const match = /^\/([a-z]+)\/([A-Za-z0-9]+)(?:\/[^/]*)?\/?$/.exec(url.pathname);
  return match === null ? Option.none() : Option.some(`https://www.figma.com/${match[1]}/${match[2]}`);
};

export const EXPECTED_FIGMA_LINK = 'a Figma file link, such as https://www.figma.com/design/<file key>/<file name>';

/** The file key of a link `figmaFileLink` gave. Pure. */
export const fileKeyOf = (link: string): string => new URL(link).pathname.split('/')[2]!;

const Link = Schema.String.check(Schema.makeFilter((link) => Option.getOrNull(figmaFileLink(link)) === link || `expected ${EXPECTED_FIGMA_LINK}`));

export const FigmaFileSettings = Schema.Struct({ kind: Schema.Literal('figma'), link: Link });
export type FigmaFileSettings = typeof FigmaFileSettings.Type;

/** Watches a file, or stops watching it: a file is the same file by its key, whatever kind its link names. */
export const FigmaFileWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('figma'), link: Link }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('figma'), link: Link }),
]);

export const isFigmaFile = (s: SourceSettings): s is FigmaFileSettings => s.kind === 'figma';
