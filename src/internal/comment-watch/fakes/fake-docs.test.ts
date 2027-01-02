/** Google's Docs API over one Doc, as its published schema (v1, revision 20261118) describes it. Every name here is made up. */
import { Array as EffectArray, Option } from 'effect';
import { FakeService } from '../../fakes/fake-fetch.test';

interface FakePost { postId: string; content?: string; deleted?: boolean; author?: { displayName: string; me: boolean }; commentAction?: string }
export interface FakeThread { commentId: string; anchorId?: string; headPost: FakePost; replies: FakePost[]; plainTextQuote?: string; status?: 'OPEN' | 'RESOLVED' }
interface FakeTab { id: string; title: string; anchors: Set<string>; children: FakeTab[] }

const ORIGIN = 'https://docs.googleapis.com';
const DOCUMENT = 'doc-1';

export class FakeGoogleDoc extends FakeService {
  readonly document = DOCUMENT;
  title = 'A Doc';
  readonly tabs: FakeTab[] = [];
  readonly threads: FakeThread[] = [];
  private ids = 0;
  /** The clock of whoever reads it, unix milliseconds: each read is this much after the last. */
  now = Date.parse('2026-01-05T09:00:00Z');
  everyRead = 75_000;

  constructor() {
    super(ORIGIN, (request) => this.answer(request));
  }

  tab(id: string, options?: { readonly under?: string }): FakeTab {
    const tab: FakeTab = { id, title: `Tab ${id}`, anchors: new Set(), children: [] };
    const parent = Option.flatMap(Option.fromUndefinedOr(options), (o) => Option.fromUndefinedOr(o.under));
    Option.match(parent, {
      onNone: () => { this.tabs.push(tab); },
      onSome: (under) => { Option.getOrThrow(this.find(under)).children.push(tab); },
    });
    return tab;
  }

  /** The account's owner comments on a tab's text; on the whole Doc where no tab is given; someone else with `by`. */
  comment(input: { readonly tab?: string; readonly text: string; readonly by?: string; readonly quote?: string }): FakeThread {
    const thread: FakeThread = {
      commentId: `AAAA${this.next()}`,
      headPost: this.newPost(input),
      replies: [],
      plainTextQuote: Option.getOrElse(Option.fromUndefinedOr(input.quote), () => 'the text it is on'),
    };
    const maybeTab = Option.fromUndefinedOr(input.tab);
    if (Option.isSome(maybeTab)) {
      thread.anchorId = `kix.${this.next()}`;
      Option.getOrThrow(this.find(maybeTab.value)).anchors.add(thread.anchorId);
    }
    this.threads.push(thread);
    return thread;
  }

  replyTo(thread: FakeThread, input: { readonly text: string; readonly by?: string }): FakePost {
    const post = this.newPost(input);
    thread.replies.push(post);
    return post;
  }

  posts(thread: FakeThread): ReadonlyArray<string> {
    return [thread.headPost, ...thread.replies]
      .filter((p) => p.deleted !== true)
      .map((p) => Option.getOrElse(Option.fromUndefinedOr(p.content), () => ''));
  }
  /** Every post whose text holds `text`. */
  holding(text: string): ReadonlyArray<string> { return this.threads.flatMap((t) => this.posts(t)).filter((p) => p.includes(text)); }

  private next(): string { this.ids += 1; return String(this.ids); }
  private newPost(input: { readonly text: string; readonly by?: string }): FakePost {
    const maybeBy = Option.fromUndefinedOr(input.by);
    return {
      postId: `p${this.next()}`,
      content: input.text,
      author: { displayName: Option.getOrElse(maybeBy, () => 'The owner'), me: Option.isNone(maybeBy) },
    };
  }
  find(id: string, tabs: ReadonlyArray<FakeTab> = this.tabs): Option.Option<FakeTab> {
    for (const t of tabs) {
      const found = t.id === id ? Option.some(t) : this.find(id, t.children);
      if (Option.isSome(found)) return found;
    }
    return Option.none();
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === `/v1/documents/${DOCUMENT}`) return this.get(url);
    if (request.method === 'POST' && url.pathname === `/v1/documents/${DOCUMENT}:batchUpdate`) return this.batchUpdate(await request.json() as Batch);
    return error(404, 'Requested entity was not found.');
  }

  private get(url: URL): Response {
    this.now += this.everyRead;
    const comments = url.searchParams.get('commentsViewMode') === 'COMMENTS_VIEW_MODE_INCLUDED';
    if (comments && url.searchParams.get('suggestionsViewMode') !== 'SUGGESTIONS_INLINE') return error(400, 'suggestionsViewMode must be SUGGESTIONS_INLINE');
    if (comments && url.searchParams.get('includeTabsContent') !== 'true') return error(400, 'includeTabsContent must be true');
    return Response.json({
      documentId: DOCUMENT, title: this.title, revisionId: 'r1', suggestionsViewMode: 'SUGGESTIONS_INLINE',
      commentsViewMode: comments ? 'COMMENTS_VIEW_MODE_INCLUDED' : 'COMMENTS_VIEW_MODE_OMITTED',
      tabs: this.tabs.map((t) => this.tabJson({ tab: t, comments })),
      ...(comments ? { comments: this.threads.map((t) => ({ ...t, status: Option.getOrElse(Option.fromUndefinedOr(t.status), () => 'OPEN') })) } : {}),
    });
  }

  private tabJson(input: { readonly tab: FakeTab; readonly comments: boolean }): object {
    const { tab, comments } = input;
    return {
      tabProperties: { tabId: tab.id, title: tab.title, index: 0 },
      documentTab: {
        body: { content: [{ endIndex: 1, sectionBreak: {} }, { startIndex: 1, endIndex: 2, paragraph: { elements: [{ startIndex: 1, endIndex: 2, textRun: { content: '\n', textStyle: {} } }], paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } }] },
        ...(comments ? { commentAnchors: Object.fromEntries([...tab.anchors].map((id) => [id, { anchorId: id, ranges: [{ tabId: tab.id, startIndex: 1, endIndex: 2 }] }])) } : {}),
      },
      ...(tab.children.length === 0 ? {} : { childTabs: tab.children.map((t) => this.tabJson({ tab: t, comments })) }),
    };
  }

  /** The whole of it or none of it, as Google does: every request is checked on a copy first. */
  private batchUpdate(body: Batch): Response {
    const before = structuredClone(this.threads);
    const replies: object[] = [];
    for (const r of body.requests) {
      const refused = this.one(r, replies);
      if (Option.isSome(refused)) {
        this.threads.splice(0, this.threads.length, ...before);
        return error(400, refused.value);
      }
    }
    return Response.json({ documentId: DOCUMENT, replies, commentUpdateState: 'ALL_SAVED', writeControl: { requiredRevisionId: 'r1' } });
  }

  private one(r: BatchRequest, replies: object[]): Option.Option<string> {
    const addCommentReply = Option.fromUndefinedOr(r.addCommentReply);
    const updateCommentPost = Option.fromUndefinedOr(r.updateCommentPost);
    const deleteCommentReply = Option.fromUndefinedOr(r.deleteCommentReply);
    const content = Option.orElse(
      Option.flatMap(addCommentReply, (a) => Option.flatMap(Option.fromUndefinedOr(a.post), (p) => Option.fromUndefinedOr(p.content))),
      () => Option.flatMap(updateCommentPost, (u) => Option.fromUndefinedOr(u.content)),
    );
    if (Option.isSome(content) && (content.value === '' || Buffer.byteLength(content.value) > 2048)) {
      return Option.some('content must be 1 to 2048 UTF-8 code units');
    }
    // "Required to be non-empty if commentAction is not RESOLVE or REOPEN" (`Post.content`): a reply can only resolve.
    const action = Option.flatMap(addCommentReply, (a) => Option.flatMap(Option.fromUndefinedOr(a.post), (p) => Option.fromUndefinedOr(p.commentAction)));
    if (Option.isSome(addCommentReply) && Option.isSome(action)) {
      const thread = EffectArray.findFirst(this.threads, (t) => t.commentId === addCommentReply.value.commentId);
      if (Option.isNone(thread)) return Option.some('no such comment');
      if (action.value !== 'RESOLVE' && action.value !== 'REOPEN') return Option.some('unknown comment action');
      thread.value.status = action.value === 'RESOLVE' ? 'RESOLVED' : 'OPEN';
      const post: FakePost = {
        postId: `p${this.next()}`,
        author: { displayName: 'The owner', me: true },
        commentAction: action.value,
        ...(Option.isSome(content) ? { content: content.value } : {}),
      };
      thread.value.replies.push(post);
      replies.push({ addCommentReply: { post } });
      return Option.none();
    }
    if (Option.isSome(addCommentReply)) {
      const thread = EffectArray.findFirst(this.threads, (t) => t.commentId === addCommentReply.value.commentId);
      if (Option.isNone(thread)) return Option.some('no such comment');
      replies.push({ addCommentReply: { post: this.replyTo(thread.value, { text: Option.getOrThrow(content) }) } });
    } else if (Option.isSome(updateCommentPost)) {
      const post = this.postOf(updateCommentPost.value);
      const isMine = Option.exists(post, (p) => Option.exists(Option.fromUndefinedOr(p.author), (a) => a.me));
      if (Option.isNone(post) || !isMine) return Option.some('no such post of yours');
      post.value.content = Option.getOrThrow(content);
      replies.push({ updateCommentPost: { post: post.value } });
    } else if (Option.isSome(deleteCommentReply)) {
      const thread = EffectArray.findFirst(this.threads, (t) => t.commentId === deleteCommentReply.value.commentId);
      if (Option.isNone(thread)) return Option.some('no such reply of yours');
      const i = thread.value.replies.findIndex((p) => p.postId === deleteCommentReply.value.postId);
      const target = EffectArray.get(thread.value.replies, i);
      const isMine = Option.exists(target, (p) => Option.exists(Option.fromUndefinedOr(p.author), (a) => a.me));
      if (i < 0 || !isMine) return Option.some('no such reply of yours');
      thread.value.replies.splice(i, 1);
      replies.push({});
    } else return Option.some('unknown request');
    return Option.none();
  }

  private postOf(at: { commentId: string; postId: string }): Option.Option<FakePost> {
    return Option.flatMap(
      EffectArray.findFirst(this.threads, (t) => t.commentId === at.commentId),
      (thread) => EffectArray.findFirst([thread.headPost, ...thread.replies], (p) => p.postId === at.postId),
    );
  }
}

interface BatchRequest {
  readonly addCommentReply?: { readonly commentId: string; readonly post?: { readonly content?: string; readonly commentAction?: string } };
  readonly updateCommentPost?: { readonly commentId: string; readonly postId: string; readonly content?: string };
  readonly deleteCommentReply?: { readonly commentId: string; readonly postId: string };
}
interface Batch { readonly requests: ReadonlyArray<BatchRequest> }
const error = (code: number, message: string) => Response.json({ error: { code, message } }, { status: code });
