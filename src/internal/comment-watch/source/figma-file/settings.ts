/** A FIGMA FILE IN THE SETTINGS: the file whose comments are watched, by its link. */
import { Array as EffectArray, Option, Schema } from 'effect';
import type { SourceSettings } from '../../settings';

const ORIGINS = ['https://www.figma.com', 'https://figma.com'];
const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  EffectArray.get(match, index).pipe(Option.flatMap(Option.fromUndefinedOr));

/**
 * A Figma file's link as `https://www.figma.com/<kind of file>/<file key>`, from the link the browser shows, whose last part
 * is the file's name: "The file key can be parsed from any Figma file url: https://www.figma.com/:file_type/:file_key/:file_name"
 * (https://developers.figma.com/docs/rest-api/file-endpoints/#get-files-endpoint). None for any other link, one with more parts
 * (a branch's) included, so a link is never taken for a file it does not name. Pure.
 */
export const figmaFileLink = (input: string): Option.Option<string> =>
  Option.fromNullOr(URL.parse(input.trim())).pipe(
    Option.filter((url) => ORIGINS.includes(url.origin) && !url.username && !url.password),
    Option.flatMap((url) =>
      Option.fromNullOr(/^\/([a-z]+)\/([A-Za-z0-9]+)(?:\/[^/]*)?\/?$/.exec(url.pathname)).pipe(
        Option.flatMap((match) =>
          Option.all({ kind: captureAt(match, 1), key: captureAt(match, 2) }).pipe(
            Option.map(({ kind, key }) => `https://www.figma.com/${kind}/${key}`),
          ),
        ),
      ),
    ),
  );

export const EXPECTED_FIGMA_LINK = 'a Figma file link, such as https://www.figma.com/design/<file key>/<file name>';

/** The file key of a link `figmaFileLink` gave, or none where malformed. Pure. */
export const fileKeyOption = (link: string): Option.Option<string> =>
  Option.fromNullOr(URL.parse(link)).pipe(
    Option.flatMap((url) => EffectArray.get(url.pathname.split('/'), 2)),
    Option.filter((key) => key.length > 0),
  );

/** The file key of a link `figmaFileLink` gave. Pure. */
export const fileKeyOf = (link: string): string => Option.getOrElse(fileKeyOption(link), () => '');

const Link = Schema.String.check(Schema.makeFilter((link) => Option.contains(figmaFileLink(link), link) || `expected ${EXPECTED_FIGMA_LINK}`));

export const FigmaFileSettings = Schema.Struct({ kind: Schema.Literal('figma'), link: Link });
export type FigmaFileSettings = typeof FigmaFileSettings.Type;

/** Watches a file, or stops watching it: a file is the same file by its key, whatever kind its link names. */
export const FigmaFileWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('figma'), link: Link }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('figma'), link: Link }),
]);

export const isFigmaFile = (s: SourceSettings): s is FigmaFileSettings => s.kind === 'figma';
