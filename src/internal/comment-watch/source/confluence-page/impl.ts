/**
 * THE WATCHED PAGES OF ONE CONFLUENCE SITE AS A SOURCE OF COMMENTS: each page's inline and footer threads, drafts included, read
 * and answered as the person signed in to the site in their own Chrome (`chrome-tab.ts`). 👀 is a reaction, as on GitHub.
 *
 * Whose post is whose: the person and the agents post from one account. A post that tags the agent is for it, whoever wrote
 * it; one starting with 🤖 is an agent's, never an order: `🤖:` as this watch writes it, or `🤖 ` as
 * `@ozyman42/confluence-review-loop` does, which answers `@clanker` from the same account.
 */
import { Effect, Option, Result, Schema } from 'effect';
import { keyOf } from '../../key';
import { isAgents, isPlan, isReceipt, isTagged, isYes } from '../../protocol';
import type { NamedPlace } from '../../watching';
import { Refused, type ICommentSource, type Listed, type Listing, type Shown, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
import { ConfluenceApi, SERVICE } from './api';
import { Comment, CommentList, isDraft, PageMeta, pageWebLink, threadOf, type PagePost, type PageThread } from './page';
import type { ISiteSession } from './session';
import { pageLink, type ConfluencePageSettings } from './settings';
import { textToAdf, textToStorage } from './storage-text';

/** 👀 as Confluence names an emoji: its code point in hex. */
const EYES_EMOJI = '1f440';
/** The most a v2 listing gives at once. */
const LIMIT = 250;
/** Reactions asked for in one GraphQL query. */
const REACTIONS_A_QUERY = 50;
const NOT_THERE = "the page is not there, or this account can't see it";

const CurrentUser = Schema.Struct({ accountId: Schema.String, displayName: Schema.optionalKey(Schema.String) });
const User = Schema.Struct({ displayName: Schema.optionalKey(Schema.String) });
const TenantInfo = Schema.Struct({ cloudId: Schema.String });
const Created = Schema.Struct({ id: Schema.String, _links: Schema.optionalKey(Schema.Struct({ webui: Schema.optionalKey(Schema.String) })) });
const Reactions = Schema.Record(Schema.String, Schema.NullOr(Schema.Struct({
  reactionsSummaryForEmoji: Schema.Array(Schema.Struct({ emojiId: Schema.String, reacted: Schema.Boolean })),
})));
const Reacted = Schema.Record(Schema.String, Schema.NullOr(Schema.Struct({ emojiId: Schema.String })));
const Made = (field: string) => Schema.Struct({ [field]: Schema.NullOr(Schema.Struct({ id: Schema.String })) });

const Cursor = Schema.fromJsonString(Schema.Struct({
  /** The pages already read once: what is on any other was there before. */
  pages: Schema.Array(Schema.String),
}));
const Ref = Schema.fromJsonString(Schema.Struct({ page: Schema.String, root: Schema.String, location: Schema.Literals(['inline', 'footer']) }));

/** Whether an agent wrote a post: one starting with 🤖, with this watch's colon or without it. */
const isAgentsHere = (text: string): boolean => isAgents(text) || text.trimStart().startsWith('🤖');

interface ReadPage { readonly page: string; readonly meta: PageMeta; readonly threads: ReadonlyArray<PageThread> }

export class ConfluencePageSource implements ICommentSource {
  readonly id: string;
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly maxPostBytes = Option.none<number>();
  private readonly api: ConfluenceApi;
  /** What the last listing read, and as whom. */
  private last: { readonly me: string; readonly pages: ReadonlyArray<ReadPage> } | null = null;
  private maybeCloudId: string | null = null;
  /** Names by account id, as Confluence gave them: they are read once. */
  private readonly names = new Map<string, string>();

  constructor(private readonly set: ConfluencePageSettings & { readonly tag: string }, deps: { readonly session: ISiteSession }) {
    this.id = `confluence:${set.site}`;
    this.api = new ConfluenceApi({ session: deps.session, site: set.site });
    this.settings = [this.place(set.pages.map((p) => ({ id: p.page, name: null, link: pageLink({ site: set.site, page: p.page }), missing: null, pulls: null })))];
  }

  *newSince(cursor: Option.Option<string>): Effect.fn.Return<Listing, SourceFailure> {
    const was = Option.isNone(cursor) ? { pages: [] } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const me = yield* this.me();
    const read: ReadPage[] = [];
    const entries: Array<NamedPlace['entries'][number]> = [];
    for (const { page } of this.set.pages) {
      const meta = yield* this.pageMeta(page);
      if (Option.isNone(meta)) {
        entries.push({ id: page, name: null, link: pageLink({ site: this.set.site, page }), missing: NOT_THERE, pulls: null });
        continue;
      }
      read.push({ page, meta: meta.value, threads: yield* this.threads({ page, meta: meta.value }) });
      entries.push({ id: page, name: meta.value.title, link: pageWebLink({ site: this.set.site, page: meta.value }), missing: null, pulls: null });
    }

    const events: Listed[] = [];
    for (const { page, meta, threads } of read) {
      const project = this.set.pages.find((p) => p.page === page)!.project;
      for (const thread of threads) {
        if (thread.resolved) continue;
        for (const [i, post] of thread.posts.entries()) {
          if (!this.isCandidate({ post, me })) continue;
          const plan = this.planApprovedBy({ posts: thread.posts, i, me });
          const id = `${page}/${post.id}`;
          events.push({ before: !was.pages.includes(page), event: {
            key: keyOf({ of: this.id, id }), post: post.id, kind: plan === undefined ? 'comment' : 'plan approved', title: meta.title, where: thread.where,
            text: (plan ?? post).text, ref: JSON.stringify({ page, root: thread.root, location: thread.location } satisfies (typeof Ref)['Type']), url: post.link,
            target: { kind: 'project', id: project }, opening: null, acknowledgementLine: null,
            conversation: yield* this.conversation({ posts: thread.posts.slice(0, i + 1), me }),
          } });
        }
      }
    }
    this.last = { me, pages: read };
    const threads = read.reduce((n, p) => n + p.threads.length, 0);
    const missing = entries.filter((e) => e.missing !== null).map((e) => e.id);
    return {
      events,
      // A page that could not be read was not read: what is on it when it can be is from before.
      cursor: JSON.stringify({ pages: this.set.pages.map((p) => p.page).filter((page) => !missing.includes(page) || was.pages.includes(page)) } satisfies (typeof Cursor)['Type']),
      watched: [this.place(entries)],
      notes: [
        `${read.length} page${read.length === 1 ? '' : 's'} read, ${threads} thread${threads === 1 ? '' : 's'}`,
        ...(missing.length === 0 ? [] : [`no page ${missing.join(', ')}`]),
      ],
    };
  }

  /**
   * Shows 👀, the session account's reaction, on each queued comment until a reply to it is recorded, and takes it off once one
   * is. A 👀 on a comment never queued here is left alone: another automation on the account may have put it there.
   */
  *showReceived({ isQueued, isAnswered }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown> {
    if (this.last === null) return { changed: 0, failed: [] };
    const { me } = this.last;
    const failed: string[] = [];
    let changed = 0;
    for (const { page, threads } of this.last.pages) {
      const looked = threads.filter((t) => !t.resolved).flatMap((thread) => thread.posts.flatMap((post, i) => {
        if (!this.isCandidate({ post, me }) || this.planApprovedBy({ posts: thread.posts, i, me }) !== undefined) return [];
        const key = keyOf({ of: this.id, id: `${page}/${post.id}` });
        const wanted = isQueued(key) && !isAnswered(key);
        return wanted || isAnswered(key) ? [{ post, wanted }] : [];
      }));
      if (looked.length === 0) continue;
      const shown = yield* Effect.result(Effect.gen(() => this.eyesOn({ page, posts: looked.map((l) => l.post.id) })));
      if (Result.isFailure(shown)) {
        failed.push(`👀 could not be read: ${shown.failure.reason}`);
        continue;
      }
      for (const { post, wanted } of looked) {
        if (wanted === shown.success.has(post.id)) continue;
        const done = yield* Effect.result(Effect.gen(() => this.react({ page, comment: post.id, reacted: wanted })));
        if (Result.isFailure(done)) failed.push(`👀 could not be ${wanted ? 'added' : 'taken off'}: ${done.failure.reason}`);
        else changed += 1;
      }
    }
    return { changed, failed };
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const { thread } = yield* this.threadOf(event);
    const me = yield* this.me();
    return thread.posts.map((p) => ({ post: p.id, author: p.authorId === me ? 'this account' : this.names.get(p.authorId) ?? 'someone', text: p.text, url: p.link, mine: p.authorId === me }));
  }

  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string): Effect.fn.Return<ThreadPost, SourceFailure> {
    const ref = yield* this.refOf(event);
    const meta = yield* this.existingPage(ref.page);
    const id = isDraft(meta) ? yield* this.replyOnDraft({ ref, text }) : yield* this.replyOnPublished({ ref, text });
    const link = pageWebLink({ site: this.set.site, page: meta });
    return { post: id, author: 'this account', text, url: `${link}${link.includes('?') ? '&' : '?'}focusedCommentId=${id}`, mine: true };
  }

  *edit(event: Pick<SourceEvent, 'key' | 'ref'>, post: string, text: string): Effect.fn.Return<void, SourceFailure> {
    const { ref, meta, thread } = yield* this.threadOf(event);
    const found = thread.posts.find((p) => p.id === post);
    if (found === undefined) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `comment ${post} is not in its thread`, status: null, plain: 'the post to edit is no longer there' }));
    if (isDraft(meta)) {
      // A draft's comments are edited the way its editor edits them: REST v2 can't see them.
      yield* this.api.graphql({
        query: 'mutation UpdateComment($input: UpdateCommentInput!) { updateComment(input: $input) { id } }',
        variables: { input: { commentId: post, version: found.version + 1, commentBody: { representationFormat: 'ATLAS_DOC_FORMAT', value: JSON.stringify(textToAdf(text)) } } },
        data: Schema.Struct({ updateComment: Schema.NullOr(Schema.Struct({ id: Schema.String })) }),
      });
      return;
    }
    yield* this.api.send({
      method: 'PUT', path: `/wiki/api/v2/${ref.location}-comments/${encodeURIComponent(post)}`,
      maybeBody: Option.some({ version: { number: found.version + 1 }, body: { representation: 'storage', value: textToStorage(text) } }),
    }, Created);
  }

  /** Whether a post is for the agent: one that tags it, or a "yes" of this account's to a plan. An agent's never is. */
  private isCandidate(input: { readonly post: PagePost; readonly me: string }): boolean {
    const { text } = input.post;
    if (isAgentsHere(text)) return false;
    return isTagged({ text, tag: this.set.tag }) || this.saysYes(input);
  }

  /** A "yes" for the agent: this account's, or anyone's that tags it. */
  private saysYes(input: { readonly post: PagePost; readonly me: string }): boolean {
    const { text, authorId } = input.post;
    return !isAgentsHere(text) && isYes({ text, tag: this.set.tag }) && (authorId === input.me || isTagged({ text, tag: this.set.tag }));
  }

  /** The plan a "yes" approves: the last an agent of this account said before it, past any receipt, and not approved before. */
  private planApprovedBy(input: { readonly posts: ReadonlyArray<PagePost>; readonly i: number; readonly me: string }): PagePost | undefined {
    const { posts, i, me } = input;
    if (!this.saysYes({ post: posts[i]!, me })) return undefined;
    const said = posts.slice(0, i).findLast((p) => p.authorId === me && isAgentsHere(p.text) && !isReceipt(p.text));
    return said !== undefined && isPlan(said.text) && !posts.slice(posts.indexOf(said), i).some((p) => this.saysYes({ post: p, me })) ? said : undefined;
  }

  private *conversation(input: { readonly posts: ReadonlyArray<PagePost>; readonly me: string }): Effect.fn.Return<ReadonlyArray<{ readonly author: string; readonly text: string }>> {
    const said: Array<{ readonly author: string; readonly text: string }> = [];
    for (const p of input.posts) said.push({ author: isAgentsHere(p.text) ? 'agent' : yield* this.nameOf(p.authorId), text: p.text });
    return said;
  }

  /** An account's name as Confluence shows it; "someone" where it can't be read, which holds up nothing. */
  private *nameOf(accountId: string): Effect.fn.Return<string> {
    const known = this.names.get(accountId);
    if (known !== undefined) return known;
    const user = yield* Effect.result(Effect.gen(() => this.api.get(`/wiki/rest/api/user?accountId=${encodeURIComponent(accountId)}`, User)));
    const name = Result.isSuccess(user) && user.success.displayName !== undefined ? user.success.displayName : 'someone';
    if (Result.isSuccess(user)) this.names.set(accountId, name);
    return name;
  }

  /** The account the session is signed in as: every reply is posted as it. */
  private *me(): Effect.fn.Return<string, SourceFailure> {
    const user = yield* this.api.get('/wiki/rest/api/user/current', CurrentUser);
    if (user.displayName !== undefined) this.names.set(user.accountId, user.displayName);
    return user.accountId;
  }

  /** A page, published or an unpublished draft (REST v2 gives a draft that was never published as itself); none where it is neither. */
  private *pageMeta(page: string): Effect.fn.Return<Option.Option<PageMeta>, SourceFailure> {
    return yield* this.api.find(`/wiki/api/v2/pages/${encodeURIComponent(page)}`, PageMeta);
  }

  private *existingPage(page: string): Effect.fn.Return<PageMeta, SourceFailure> {
    const meta = yield* this.pageMeta(page);
    if (Option.isNone(meta)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `page ${page}: ${NOT_THERE}`, status: 404, plain: NOT_THERE }));
    return meta.value;
  }

  /** Every thread on a page: its inline ones, then those below it. */
  private *threads(input: { readonly page: string; readonly meta: PageMeta }): Effect.fn.Return<ReadonlyArray<PageThread>, SourceFailure> {
    const threads: PageThread[] = [];
    for (const location of ['inline', 'footer'] as const) {
      const roots = yield* this.every(`/wiki/api/v2/pages/${encodeURIComponent(input.page)}/${location}-comments?body-format=storage&sort=created-date&limit=${LIMIT}`);
      for (const root of roots) {
        const replies = yield* this.every(`/wiki/api/v2/${location}-comments/${encodeURIComponent(root.id)}/children?body-format=storage&sort=created-date&limit=${LIMIT}`);
        threads.push(threadOf({ site: this.set.site, location, root, replies, fallbackLink: pageWebLink({ site: this.set.site, page: input.meta }) }));
      }
    }
    return threads;
  }

  /** Every comment of a listing, following Confluence's own path to each next page of it. */
  private *every(first: string): Effect.fn.Return<ReadonlyArray<Comment>, SourceFailure> {
    const all: Comment[] = [];
    const seen = new Set<string>();
    for (let path: string | undefined = first; path !== undefined;) {
      if (seen.has(path)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `${SERVICE} repeated a page of a listing: ${path}`, status: null, plain: `${SERVICE} repeated a page of a listing` }));
      seen.add(path);
      const page: typeof CommentList.Type = yield* this.api.get(path, CommentList);
      all.push(...page.results);
      path = page._links.next;
    }
    return all;
  }

  private *threadOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<{ readonly ref: (typeof Ref)['Type']; readonly meta: PageMeta; readonly thread: PageThread }, SourceFailure> {
    const ref = yield* this.refOf(event);
    const meta = yield* this.existingPage(ref.page);
    const thread = (yield* this.threads({ page: ref.page, meta })).find((t) => t.root === ref.root && t.location === ref.location);
    if (thread === undefined) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `comment ${ref.root} is no longer on page ${ref.page}`, status: null, plain: 'the comment is no longer on the page' }));
    return { ref, meta, thread };
  }

  private *replyOnPublished(input: { readonly ref: (typeof Ref)['Type']; readonly text: string }): Effect.fn.Return<string, SourceFailure> {
    const made = yield* this.api.send({
      method: 'POST', path: `/wiki/api/v2/${input.ref.location}-comments`,
      maybeBody: Option.some({ parentCommentId: input.ref.root, body: { representation: 'storage', value: textToStorage(input.text) } }),
    }, Created);
    return made.id;
  }

  /** A draft's comments are made the way its editor makes them, through the GraphQL gateway: REST v2 takes comments on published pages only. */
  private *replyOnDraft(input: { readonly ref: (typeof Ref)['Type']; readonly text: string }): Effect.fn.Return<string, SourceFailure> {
    const field = input.ref.location === 'inline' ? 'replyInlineComment' : 'createFooterComment';
    const inputType = input.ref.location === 'inline' ? 'ReplyInlineCommentInput' : 'CreateCommentInput';
    const data = yield* this.api.graphql({
      query: `mutation Reply($input: ${inputType}!) { ${field}(input: $input) { id } }`,
      variables: { input: {
        containerId: input.ref.page, parentCommentId: input.ref.root, commentSource: 'WEB',
        ...(input.ref.location === 'inline' ? { createdFrom: 'EDITOR' } : {}),
        commentBody: { representationFormat: 'ATLAS_DOC_FORMAT', value: JSON.stringify(textToAdf(input.text)) },
      } },
      data: Made(field),
    });
    const made = data[field];
    // Saved or not is not known: the next read of the thread says.
    if (made === null || made === undefined) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `${field} named no comment`, status: null, plain: `${SERVICE} named no comment` }));
    return made.id;
  }

  /** Which of a page's comments show the session account's 👀 now. */
  private *eyesOn(input: { readonly page: string; readonly posts: ReadonlyArray<string> }): Effect.fn.Return<ReadonlySet<string>, SourceFailure> {
    const cloudId = yield* this.cloudId();
    const shown = new Set<string>();
    for (let at = 0; at < input.posts.length; at += REACTIONS_A_QUERY) {
      const chunk = input.posts.slice(at, at + REACTIONS_A_QUERY);
      const data = yield* this.api.graphql({
        query: `query Eyes($cloudId: ID!, $page: ID!) { ${chunk.map((id, i) => `c${i}: reactionsSummary(cloudId: $cloudId, containerId: $page, containerType: "page", contentId: ${JSON.stringify(id)}, contentType: "comment") { reactionsSummaryForEmoji { emojiId reacted } }`).join(' ')} }`,
        variables: { cloudId, page: input.page },
        data: Reactions,
      });
      chunk.forEach((id, i) => {
        if (data[`c${i}`]?.reactionsSummaryForEmoji.some((r) => r.emojiId === EYES_EMOJI && r.reacted) === true) shown.add(id);
      });
    }
    return shown;
  }

  /** Adds or takes off the session account's 👀 on a comment; adding one already there changes nothing. */
  private *react(input: { readonly page: string; readonly comment: string; readonly reacted: boolean }): Effect.fn.Return<void, SourceFailure> {
    const cloudId = yield* this.cloudId();
    const mutation = input.reacted ? 'addReaction' : 'deleteReaction';
    const data = yield* this.api.graphql({
      query: `mutation React($cloudId: ID!, $page: String!, $comment: String!, $emoji: String!) { r: ${mutation}(cloudId: $cloudId, containerId: $page, containerType: PAGE, contentId: $comment, contentType: COMMENT, emojiId: $emoji) { emojiId } }`,
      variables: { cloudId, page: input.page, comment: input.comment, emoji: EYES_EMOJI },
      data: Reacted,
    });
    if (data['r'] === null || data['r'] === undefined) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `${mutation} gave no result`, status: null, plain: `${SERVICE} refused the reaction` }));
  }

  /** The site's cloud id, which reactions are addressed by: read once. */
  private *cloudId(): Effect.fn.Return<string, SourceFailure> {
    if (this.maybeCloudId !== null) return this.maybeCloudId;
    const tenant = yield* this.api.get('/_edge/tenant_info', TenantInfo);
    this.maybeCloudId = tenant.cloudId;
    return tenant.cloudId;
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<(typeof Ref)['Type']> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  private place(entries: ReadonlyArray<NamedPlace['entries'][number]>): NamedPlace {
    return { id: this.set.site, kind: 'confluence', name: new URL(this.set.site).host, link: `${this.set.site}/wiki`, missing: null, entries };
  }
}

