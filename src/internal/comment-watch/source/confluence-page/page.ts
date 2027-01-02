/**
 * A CONFLUENCE PAGE'S COMMENTS AS THE WATCH READS THEM, from REST v2: the page's inline and footer comments are each the first
 * post of a thread, and their replies are its other posts, oldest first. A thread is flat: every reply is to its first post.
 * Pure: the requests are `impl.ts`'s.
 */
import { Option, Schema } from 'effect';
import { storageImages, storageToText } from './storage-text';

/** Where a thread is on the page: on text someone highlighted, or below the page. */
export type Location = 'inline' | 'footer';

export const Comment = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.optionalKey(Schema.String),
  pageId: Schema.optionalKey(Schema.String),
  parentCommentId: Schema.optionalKey(Schema.String),
  version: Schema.Struct({ number: Schema.Finite, authorId: Schema.String, createdAt: Schema.String }),
  body: Schema.Struct({ storage: Schema.Struct({ value: Schema.String }) }),
  /** Only an inline comment's first post has one: `open`, `resolved`, `reopened` or `dangling`. */
  resolutionStatus: Schema.optionalKey(Schema.String),
  properties: Schema.optionalKey(Schema.Struct({ inlineOriginalSelection: Schema.optionalKey(Schema.String) })),
  _links: Schema.Struct({ webui: Schema.optionalKey(Schema.String) }),
});
export type Comment = typeof Comment.Type;

/** One page of a listing; `next` is the path of the one after, as Confluence gives it. */
export const CommentList = Schema.Struct({
  results: Schema.Array(Comment),
  _links: Schema.Struct({ next: Schema.optionalKey(Schema.String) }),
});

export const PageMeta = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  _links: Schema.Struct({ webui: Schema.String, edituiv2: Schema.optionalKey(Schema.String) }),
});
export type PageMeta = typeof PageMeta.Type;

export interface PagePost {
  readonly maybeFiles: Option.Option<ReturnType<typeof storageImages>>;
  readonly id: string;
  readonly authorId: string;
  readonly text: string;
  readonly version: number;
  readonly maybeCreatedAt: Option.Option<string>;
  /** Where a person sees it, on the site. */
  readonly link: string;
}

export interface PageThread {
  readonly root: string;
  readonly location: Location;
  /** An inline thread someone resolved: nothing in it is answered. */
  readonly resolved: boolean;
  /** The version of its first post, which a change to it names the next of. */
  readonly rootVersion: number;
  /** The highlighted text an inline thread is on. */
  readonly maybeWhere: Option.Option<string>;
  /** Its posts that hold words, oldest first. */
  readonly posts: ReadonlyArray<PagePost>;
}

/** Whether a page is an unpublished draft: what Confluence can be asked to do on it differs. */
export const isDraft = (page: PageMeta): boolean => page.status === 'draft';

/** The link that opens a page: a draft's opens it in the editor. */
export const pageWebLink = (input: { readonly site: string; readonly page: PageMeta }): string => {
  const path = isDraft(input.page)
    ? Option.getOrElse(Option.fromUndefinedOr(input.page._links.edituiv2), () => input.page._links.webui)
    : input.page._links.webui;
  return `${input.site}/wiki${path}`;
};

/** A thread from its first post and its replies. Pure. */
export const threadOf = (input: { readonly site: string; readonly location: Location; readonly root: Comment; readonly replies: ReadonlyArray<Comment>; readonly fallbackLink: string }): PageThread => {
  const post = (c: Comment): PagePost => {
    const maybeExplicitCreatedAt = Option.filter(Option.fromUndefinedOr(c.createdAt), (value) => value.length > 0);
    const maybeCreatedAt = Option.orElse(maybeExplicitCreatedAt, () => (c.version.number === 1 ? Option.some(c.version.createdAt) : Option.none()));
    const maybeFiles = c.body.storage.value.includes('<ac:image') ? Option.some(storageImages(c.body.storage.value)) : Option.none();
    const link = Option.match(Option.fromUndefinedOr(c._links.webui), {
      onNone: () => input.fallbackLink,
      onSome: (webui) => `${input.site}/wiki${webui}`,
    });
    return {
      maybeFiles,
      id: c.id,
      authorId: c.version.authorId,
      text: storageToText(c.body.storage.value),
      version: c.version.number,
      maybeCreatedAt,
      link,
    };
  };
  const maybeWhere = Option.flatMap(
    Option.fromUndefinedOr(input.root.properties),
    (properties) => Option.fromUndefinedOr(properties.inlineOriginalSelection),
  );
  return {
    root: input.root.id,
    location: input.location,
    resolved: input.root.resolutionStatus === 'resolved',
    rootVersion: input.root.version.number,
    maybeWhere,
    posts: [input.root, ...input.replies].map(post).filter((p) => p.text.trim() !== ''),
  };
};
