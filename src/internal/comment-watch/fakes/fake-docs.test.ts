/** Google's Docs API over one Doc, as its published schema (v1, revision 20261118) describes it. Every name here is made up. */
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
    (options?.under === undefined ? this.tabs : this.find(options.under)!.children).push(tab);
    return tab;
  }

  /** The account's owner comments on a tab's text; on the whole Doc where no tab is given; someone else with `by`. */
  comment(input: { readonly tab: string | null; readonly text: string; readonly by?: string; readonly quote?: string }): FakeThread {
    const thread: FakeThread = { commentId: `AAAA${this.next()}`, headPost: this.newPost(input), replies: [], plainTextQuote: input.quote ?? 'the text it is on' };
    if (input.tab !== null) {
      thread.anchorId = `kix.${this.next()}`;
      this.find(input.tab)!.anchors.add(thread.anchorId);
    }
    this.threads.push(thread);
    return thread;
  }

  replyTo(thread: FakeThread, input: { readonly text: string; readonly by?: string }): FakePost {
    const post = this.newPost(input);
    thread.replies.push(post);
    return post;
  }

  posts(thread: FakeThread): ReadonlyArray<string> { return [thread.headPost, ...thread.replies].filter((p) => p.deleted !== true).map((p) => p.content ?? ''); }
  /** Every post whose text holds `text`. */
  holding(text: string): ReadonlyArray<string> { return this.threads.flatMap((t) => this.posts(t)).filter((p) => p.includes(text)); }

  private next(): string { this.ids += 1; return String(this.ids); }
  private newPost(input: { readonly text: string; readonly by?: string }): FakePost {
    return { postId: `p${this.next()}`, content: input.text, author: { displayName: input.by ?? 'The owner', me: input.by === undefined } };
  }
  find(id: string, tabs: ReadonlyArray<FakeTab> = this.tabs): FakeTab | undefined {
    for (const t of tabs) { const found = t.id === id ? t : this.find(id, t.children); if (found !== undefined) return found; }
    return undefined;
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
      ...(comments ? { comments: this.threads.map((t) => ({ ...t, status: t.status ?? 'OPEN' })) } : {}),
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
      if (refused !== null) {
        this.threads.splice(0, this.threads.length, ...before);
        return error(400, refused);
      }
    }
    return Response.json({ documentId: DOCUMENT, replies, commentUpdateState: 'ALL_SAVED', writeControl: { requiredRevisionId: 'r1' } });
  }

  private one(r: Record<string, any>, replies: object[]): string | null {
    const content: string | undefined = r['addCommentReply']?.post?.content ?? r['updateCommentPost']?.content;
    if (content !== undefined && (content === '' || Buffer.byteLength(content) > 2048)) return 'content must be 1 to 2048 UTF-8 code units';
    // "Required to be non-empty if commentAction is not RESOLVE or REOPEN" (`Post.content`): a reply can only resolve.
    const action: string | undefined = r['addCommentReply']?.post?.commentAction;
    if (r['addCommentReply'] !== undefined && action !== undefined) {
      const thread = this.threads.find((t) => t.commentId === r['addCommentReply'].commentId);
      if (thread === undefined) return 'no such comment';
      if (action !== 'RESOLVE' && action !== 'REOPEN') return 'unknown comment action';
      thread.status = action === 'RESOLVE' ? 'RESOLVED' : 'OPEN';
      const post: FakePost = { postId: `p${this.next()}`, author: { displayName: 'The owner', me: true }, commentAction: action, ...(content === undefined ? {} : { content }) };
      thread.replies.push(post);
      replies.push({ addCommentReply: { post } });
      return null;
    }
    if (r['addCommentReply'] !== undefined) {
      const thread = this.threads.find((t) => t.commentId === r['addCommentReply'].commentId);
      if (thread === undefined) return 'no such comment';
      replies.push({ addCommentReply: { post: this.replyTo(thread, { text: content! }) } });
    } else if (r['updateCommentPost'] !== undefined) {
      const post = this.postOf(r['updateCommentPost']);
      if (post?.author?.me !== true) return 'no such post of yours';
      post.content = content!;
      replies.push({ updateCommentPost: { post } });
    } else if (r['deleteCommentReply'] !== undefined) {
      const thread = this.threads.find((t) => t.commentId === r['deleteCommentReply'].commentId);
      const i = thread?.replies.findIndex((p) => p.postId === r['deleteCommentReply'].postId) ?? -1;
      if (thread === undefined || i < 0 || thread.replies[i]!.author?.me !== true) return 'no such reply of yours';
      thread.replies.splice(i, 1);
      replies.push({});
    } else return 'unknown request';
    return null;
  }

  private postOf(at: { commentId: string; postId: string }): FakePost | undefined {
    const thread = this.threads.find((t) => t.commentId === at.commentId);
    return [thread?.headPost, ...(thread?.replies ?? [])].find((p) => p?.postId === at.postId);
  }
}

interface Batch { readonly requests: ReadonlyArray<Record<string, any>> }
const error = (code: number, message: string) => Response.json({ error: { code, message } }, { status: code });
