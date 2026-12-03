/** CONFLUENCE PAGES IN THE SETTINGS: the pages watched on one Confluence site, and the T3 project that answers each. */
import { Option, Schema } from 'effect';
import type { SourceSettings } from '../../settings';

const Name = Schema.NonEmptyString;
/** A site's origin, such as `https://transcore.jira.com`: no path, no trailing slash. */
export const Site = Schema.String.check(Schema.isPattern(/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/));
/** A page's id, the number in its link: the same for a draft and once it is published. */
export const PageId = Schema.String.check(Schema.isPattern(/^\d+$/));

export const ConfluencePageSettings = Schema.Struct({
  kind: Schema.Literal('confluence'),
  site: Site,
  /** Each watched page, and the T3 project whose command thread answers what is left on it. */
  pages: Schema.NonEmptyArray(Schema.Struct({ page: PageId, project: Name })),
});
export type ConfluencePageSettings = typeof ConfluencePageSettings.Type;

/** Watches a page, answered by a project's command thread, or stops watching it: on one site, or on every site where none is named. */
export const ConfluencePageWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('page'), site: Site, page: PageId, project: Name }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('page'), page: PageId, site: Schema.optionalKey(Site) }),
]);

export const isConfluencePages = (s: SourceSettings): s is ConfluencePageSettings => s.kind === 'confluence';

/**
 * The site and page id of a Confluence page link as the browser shows it: a published page (`/pages/<id>/…`), a draft or a page
 * in the editor (`/pages/edit-v2/<id>`, `draftId=<id>`, `pageId=<id>`). None for anything else; a short `/x/` link holds no id.
 * Pure.
 */
export const pageOfLink = (link: string): Option.Option<{ readonly site: string; readonly page: string }> => {
  const url = URL.parse(link.trim());
  if (url === null || url.protocol !== 'https:') return Option.none();
  const path = url.pathname + url.search;
  const match = /\/pages\/(?:edit-v2\/)?(\d+)(?:[/?#]|$)/.exec(path) ?? /[?&](?:draftId|pageId)=(\d+)/.exec(path);
  return match === null ? Option.none() : Option.some({ site: url.origin, page: match[1]! });
};

/** The link that opens a page, a draft included, wherever it is in the site. Pure. */
export const pageLink = (input: { readonly site: string; readonly page: string }): string =>
  `${input.site}/wiki/pages/viewpage.action?pageId=${input.page}`;
