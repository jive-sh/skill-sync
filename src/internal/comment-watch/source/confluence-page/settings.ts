/** CONFLUENCE PAGES IN THE SETTINGS: the pages watched on one Confluence site. */
import { Array as EffectArray, Option, Schema } from 'effect';
import type { SourceSettings } from '../../settings';

const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr);

/** A site's origin, such as `https://transcore.jira.com`: no path, no trailing slash. */
export const Site = Schema.String.check(Schema.isPattern(/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/));
/** A page's id, the number in its link: the same for a draft and once it is published. */
export const PageId = Schema.String.annotate({ message: 'expected a page id alone, such as "123456": commentWatch.harness names who answers' }).check(Schema.isPattern(/^\d+$/));

export const ConfluencePageSettings = Schema.Struct({
  kind: Schema.Literal('confluence'),
  site: Site,
  pages: Schema.NonEmptyArray(PageId),
});
export type ConfluencePageSettings = typeof ConfluencePageSettings.Type;

/** Watches a page, or stops watching it: on one site, or on every site where none is named. */
export const ConfluencePageWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('page'), site: Site, page: PageId }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('page'), page: PageId, site: Schema.optionalKey(Site) }),
]);

export const isConfluencePages = (s: SourceSettings): s is ConfluencePageSettings => s.kind === 'confluence';

/**
 * The site and page id of a Confluence page link as the browser shows it: a published page (`/pages/<id>/…`), a draft or a page
 * in the editor (`/pages/edit-v2/<id>`, `draftId=<id>`, `pageId=<id>`). None for anything else; a short `/x/` link holds no id.
 * Pure.
 */
export const pageOfLink = (link: string): Option.Option<{ readonly site: string; readonly page: string }> =>
  Option.flatMap(
    Option.filter(Option.fromNullOr(URL.parse(link.trim())), (url) => url.protocol === 'https:'),
    (url) => {
      const path = url.pathname + url.search;
      const maybeMatch = Option.orElse(
        Option.fromNullOr(/\/pages\/(?:edit-v2\/)?(\d+)(?:[/?#]|$)/.exec(path)),
        () => Option.fromNullOr(/[?&](?:draftId|pageId)=(\d+)/.exec(path)),
      );
      return Option.map(
        Option.flatMap(maybeMatch, (match) => captureAt(match, 1)),
        (page) => ({ site: url.origin, page }),
      );
    },
  );

/** The link that opens a page, a draft included, wherever it is in the site. Pure. */
export const pageLink = (input: { readonly site: string; readonly page: string }): string =>
  `${input.site}/wiki/pages/viewpage.action?pageId=${input.page}`;
