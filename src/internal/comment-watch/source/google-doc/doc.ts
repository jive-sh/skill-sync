/**
 * A GOOGLE DOC AS THE WATCH READS IT, from one `documents.get` with tabs and comments: which tab each comment is on, and the
 * posts of each. Pure: the API is `impl.ts`'s.
 *
 * A comment's tab is in no field of the comment. Its thread names an `anchorId`, and each tab's `commentAnchors` is keyed by
 * the anchors in that tab, so the tab holding the anchor is the comment's.
 */
import { Schema } from 'effect';

const Post = Schema.Struct({
  postId: Schema.String,
  createTime: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
  deleted: Schema.optionalKey(Schema.Boolean),
  author: Schema.optionalKey(Schema.Struct({ displayName: Schema.optionalKey(Schema.String), me: Schema.optionalKey(Schema.Boolean), anonymous: Schema.optionalKey(Schema.Boolean) })),
});
export type Post = typeof Post.Type;

const CommentThread = Schema.Struct({
  commentId: Schema.String,
  anchorId: Schema.optionalKey(Schema.String),
  headPost: Post,
  replies: Schema.optionalKey(Schema.Array(Post)),
  plainTextQuote: Schema.optionalKey(Schema.String),
  /** `OPEN` or `RESOLVED`. */
  status: Schema.optionalKey(Schema.String),
});
export type CommentThread = typeof CommentThread.Type;

/** Only which anchors a tab holds is read, by their keys. */
const Anchor = Schema.Struct({});

interface Tab {
  readonly tabProperties: { readonly tabId: string; readonly title?: string };
  readonly documentTab?: { readonly commentAnchors?: Readonly<Record<string, typeof Anchor.Type>> };
  readonly childTabs?: ReadonlyArray<Tab>;
}
const Tab: Schema.Codec<Tab> = Schema.Struct({
  tabProperties: Schema.Struct({ tabId: Schema.String, title: Schema.optionalKey(Schema.String) }),
  documentTab: Schema.optionalKey(Schema.Struct({ commentAnchors: Schema.optionalKey(Schema.Record(Schema.String, Anchor)) })),
  childTabs: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Tab> => Tab))),
});

export const Doc = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  /** The mode the read was made in: without it, no comments looks like a Doc with none. */
  commentsViewMode: Schema.optionalKey(Schema.String),
  tabs: Schema.Array(Tab),
  comments: Schema.optionalKey(Schema.Array(CommentThread)),
});
export type Doc = typeof Doc.Type;

/** Every tab, whatever it is nested under. Pure. */
const everyTab = (tabs: ReadonlyArray<Tab>): ReadonlyArray<Tab> => tabs.flatMap((t) => [t, ...everyTab(t.childTabs ?? [])]);

/** Each tab's path as a reader sees it: the titles of the tabs it is under, and its own. Pure. */
export const tabPaths = (doc: Doc): ReadonlyMap<string, string> => {
  const paths = (tabs: ReadonlyArray<Tab>, above: ReadonlyArray<string>): ReadonlyArray<readonly [string, string]> => tabs.flatMap((t) => {
    const path = [...above, t.tabProperties.title ?? 'Untitled'];
    return [[t.tabProperties.tabId, path.join(' › ')] as const, ...paths(t.childTabs ?? [], path)];
  });
  return new Map(paths(doc.tabs, []));
};

export const tabIds = (doc: Doc): ReadonlyArray<string> => everyTab(doc.tabs).map((t) => t.tabProperties.tabId);

/**
 * Each tab under a listed top-level tab, at any depth, with that top-level tab: a top-level tab covers itself and everything
 * underneath it. A listed tab that is not top-level covers nothing. In the Doc's order. Pure.
 */
export const coveringTabs = (input: { readonly doc: Doc; readonly listed: ReadonlyArray<string> }): ReadonlyMap<string, string> =>
  new Map(input.doc.tabs.filter((top) => input.listed.includes(top.tabProperties.tabId))
    .flatMap((top) => everyTab([top]).map((t) => [t.tabProperties.tabId, top.tabProperties.tabId] as const)));

/** The id of the top-level tab a tab is under, or is; none for a tab the Doc doesn't have. Pure. */
export const topLevelTabOf = (input: { readonly doc: Doc; readonly tab: string }): string | undefined =>
  input.doc.tabs.find((top) => everyTab([top]).some((t) => t.tabProperties.tabId === input.tab))?.tabProperties.tabId;

/** Each thread's tab: the one holding its anchor now, else the one it was last known on; none for a thread on no tab. Pure. */
export const threadTabs = (input: { readonly doc: Doc; readonly known: Readonly<Record<string, string>> }): ReadonlyMap<string, string> => {
  const tabOfAnchor = new Map(everyTab(input.doc.tabs).flatMap((t) => Object.keys(t.documentTab?.commentAnchors ?? {}).map((anchor) => [anchor, t.tabProperties.tabId] as const)));
  return new Map((input.doc.comments ?? []).flatMap((c) => {
    const tab = (c.anchorId === undefined ? undefined : tabOfAnchor.get(c.anchorId)) ?? input.known[c.commentId];
    return tab === undefined ? [] : [[c.commentId, tab] as const];
  }));
};

/** A thread's posts that hold words, oldest first: a deleted post holds none, nor does a bare resolve or reopen. Pure. */
export const postsOf = (thread: CommentThread): ReadonlyArray<Post> =>
  [thread.headPost, ...(thread.replies ?? [])].filter((p) => p.deleted !== true && (p.content ?? '').trim() !== '');

