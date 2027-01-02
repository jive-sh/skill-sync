/**
 * A FAKE CONFLUENCE SITE behind `ISiteSession`, holding one or more pages and answering the requests the source makes, in the
 * shapes the real site gave (`recorded/`, read from transcore.jira.com and redacted). It keeps what is written so a test can
 * read it back: replies, edits and reactions, and refuses what the real site refuses (REST v2 can't see a draft's comments).
 */
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import type { ISiteSession, SiteRequest, SiteResponse } from './session';

export const ME = '712020:00000000-0000-0000-0000-000000000001';
export const SOMEONE = '712020:00000000-0000-0000-0000-000000000002';
export const SITE = 'https://transcore.jira.com';
export const DRAFT = '5747802131';

const recorded = (file: string): { readonly path: string; readonly json: any } => JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'recorded', file), 'utf8'));
const matchPath = (pattern: RegExp, pathname: string): Option.Option<RegExpExecArray> => Option.fromNullOr(pattern.exec(pathname));
const capture = (match: RegExpExecArray, index: number): string =>
  Option.getOrThrow(Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr));

/** A comment as the recorded answers hold it. */
interface RecordedComment {
  readonly id: string;
  readonly parentCommentId?: string;
  readonly resolutionStatus?: string;
  readonly version: { readonly number: number; readonly authorId: string; readonly createdAt: string };
  readonly body: { readonly storage: { readonly value: string } };
  readonly properties?: { readonly inlineOriginalSelection?: string };
}

interface FakeComment {
  id: string;
  authorId: string;
  storage: string;
  version: number;
  createdAt: string;
  selection: Option.Option<string>;
  resolution: Option.Option<string>;
  parent: Option.Option<string>;
}
interface FakePage { id: string; title: string; status: 'draft' | 'current'; inline: FakeComment[]; footer: FakeComment[] }

let nextId = 9_000_000_000;

export class FakeSite implements ISiteSession {
  readonly pages = new Map<string, FakePage>();
  /** Reactions by comment id: the emoji ids the session account has on it. */
  readonly reactions = new Map<string, Set<string>>();
  readonly requests: SiteRequest[] = [];
  /** A status every request answers with until it is cleared, for a site that fails. */
  failWith: Option.Option<number> = Option.none();
  /** The signed-in account may not comment in the space, which resolving a comment needs. */
  refusesResolving = false;
  private clock = Date.parse('2026-12-01T00:00:00Z');

  /** The test draft as it was recorded: two inline threads, no footer comments. */
  static recorded(): FakeSite {
    const site = new FakeSite();
    const page = recorded('draft-page.json').json;
    const comment = (c: RecordedComment): FakeComment => ({
      id: c.id, authorId: c.version.authorId, storage: c.body.storage.value, version: c.version.number, createdAt: c.version.createdAt,
      selection: Option.flatMap(Option.fromUndefinedOr(c.properties), (props) => Option.fromUndefinedOr(props.inlineOriginalSelection)),
      resolution: Option.fromUndefinedOr(c.resolutionStatus),
      parent: Option.fromUndefinedOr(c.parentCommentId),
    });
    const roots = (recorded('draft-inline-comments.json').json.results as ReadonlyArray<RecordedComment>).map(comment);
    const children = ['5748031525', '5747638275'].flatMap((root) => (recorded(`draft-inline-children-${root}.json`).json.results as ReadonlyArray<RecordedComment>).map(comment));
    site.pages.set(page.id, { id: page.id, title: page.title, status: page.status, inline: [...roots, ...children], footer: [] });
    return site;
  }

  /** Adds a comment as someone posts it in the browser; returns its id. */
  post(input: { readonly page: string; readonly location?: 'inline' | 'footer'; readonly parent?: string; readonly author?: string; readonly text: string; readonly selection?: string }): string {
    const id = String(nextId++);
    this.clock += 60_000;
    const location = Option.getOrElse(Option.fromUndefinedOr(input.location), () => 'inline' as const);
    const parent = Option.fromUndefinedOr(input.parent);
    this.list(input.page, location).push({
      id,
      authorId: Option.getOrElse(Option.fromUndefinedOr(input.author), () => ME),
      storage: `<p>${input.text}</p>`,
      version: 1,
      createdAt: new Date(this.clock).toISOString(),
      selection: Option.isNone(parent) ? Option.fromUndefinedOr(input.selection) : Option.none(),
      resolution: Option.isNone(parent) && location === 'inline' ? Option.some('open') : Option.none(),
      parent,
    });
    return id;
  }

  comment(id: string): Option.Option<FakeComment> {
    for (const page of this.pages.values()) {
      const found = EffectArray.findFirst([...page.inline, ...page.footer], (c) => c.id === id);
      if (Option.isSome(found)) return found;
    }
    return Option.none();
  }

  *request(request: SiteRequest): Effect.fn.Return<SiteResponse, never> {
    this.requests.push(request);
    if (Option.isSome(this.failWith)) return { status: this.failWith.value, json: Option.getOrNull(Option.none()), text: 'failing' };
    const url = new URL(request.path, SITE);
    const body = Option.getOrUndefined(request.maybeBody) as any;
    const ok = (json: unknown, status = 200): SiteResponse => ({ status, json, text: JSON.stringify(json).slice(0, 600) });
    const notFound = ok({ errors: [{ status: 404, code: 'NOT_FOUND', title: 'Could not find it' }] }, 404);
    if (request.method === 'GET' && url.pathname === '/wiki/rest/api/user/current') return ok(recorded('current-user.json').json);
    if (request.method === 'GET' && url.pathname === '/_edge/tenant_info') return ok({ cloudId: '00000000-0000-0000-0000-00000000c10d' });
    if (request.method === 'GET' && url.pathname === '/wiki/rest/api/user') return ok({ accountId: url.searchParams.get('accountId'), displayName: 'Someone Else' });
    if (request.method === 'GET') {
      const pageMatch = matchPath(/^\/wiki\/api\/v2\/pages\/(\d+)$/, url.pathname);
      if (Option.isSome(pageMatch)) {
        const page = Option.fromUndefinedOr(this.pages.get(capture(pageMatch.value, 1)));
        if (Option.isNone(page)) return notFound;
        const recordedLinks = recorded('draft-page.json').json._links;
        return ok({ id: page.value.id, title: page.value.title, status: page.value.status, _links: page.value.status === 'draft' ? recordedLinks : { webui: `/spaces/MKTENG/pages/${page.value.id}/Title`, base: `${SITE}/wiki` } });
      }
      const pageCommentsMatch = matchPath(/^\/wiki\/api\/v2\/pages\/(\d+)\/(inline|footer)-comments$/, url.pathname);
      if (Option.isSome(pageCommentsMatch)) {
        const page = Option.fromUndefinedOr(this.pages.get(capture(pageCommentsMatch.value, 1)));
        if (Option.isNone(page)) return notFound;
        return ok({ results: this.list(page.value.id, capture(pageCommentsMatch.value, 2) as 'inline').filter((c) => Option.isNone(c.parent)).map((c) => this.shape(page.value, c)), _links: { base: `${SITE}/wiki` } });
      }
      const commentMatch = matchPath(/^\/wiki\/api\/v2\/(inline|footer)-comments\/(\d+)$/, url.pathname);
      if (Option.isSome(commentMatch)) {
        const location = capture(commentMatch.value, 1) as 'inline';
        const commentId = capture(commentMatch.value, 2);
        for (const page of this.pages.values()) {
          const item = EffectArray.findFirst(this.list(page.id, location), (c) => c.id === commentId);
          if (Option.isSome(item)) return ok(this.shape(page, item.value));
        }
        return notFound;
      }
      const childrenMatch = matchPath(/^\/wiki\/api\/v2\/(inline|footer)-comments\/(\d+)\/children$/, url.pathname);
      if (Option.isSome(childrenMatch)) {
        const root = capture(childrenMatch.value, 2);
        const page = EffectArray.findFirst([...this.pages.values()], (p) => [...p.inline, ...p.footer].some((c) => c.id === root));
        if (Option.isNone(page)) return notFound;
        return ok({ results: this.list(page.value.id, capture(childrenMatch.value, 1) as 'inline').filter((c) => Option.exists(c.parent, (p) => p === root)).map((c) => this.shape(page.value, c)), _links: { base: `${SITE}/wiki` } });
      }
    }
    if (request.method === 'POST') {
      const createMatch = matchPath(/^\/wiki\/api\/v2\/(inline|footer)-comments$/, url.pathname);
      if (Option.isSome(createMatch)) {
        const page = EffectArray.findFirst([...this.pages.values()], (p) => [...p.inline, ...p.footer].some((c) => c.id === body.parentCommentId));
        // REST v2 takes comments on published pages only.
        if (Option.isNone(page) || page.value.status === 'draft') return notFound;
        const id = String(nextId++);
        this.clock += 60_000;
        this.list(page.value.id, capture(createMatch.value, 1) as 'inline').push({
          id, authorId: ME, storage: body.body.value, version: 1, createdAt: new Date(this.clock).toISOString(),
          selection: Option.none(), resolution: Option.none(), parent: Option.fromNullishOr(body.parentCommentId),
        });
        return ok({ id, _links: { webui: `/spaces/MKTENG/pages/${page.value.id}/Title?focusedCommentId=${id}` } });
      }
      if (url.pathname === '/gateway/api/graphql') return ok(this.graphql(body));
    }
    if (request.method === 'PUT') {
      const updateMatch = matchPath(/^\/wiki\/api\/v2\/(inline|footer)-comments\/(\d+)$/, url.pathname);
      if (Option.isSome(updateMatch)) {
        const commentId = capture(updateMatch.value, 2);
        const found = this.comment(commentId);
        const page = EffectArray.findFirst([...this.pages.values()], (p) => [...p.inline, ...p.footer].some((c) => c.id === commentId));
        if (Option.isNone(found) || Option.exists(page, (p) => p.status === 'draft')) return notFound;
        const maybeResolved = Option.fromUndefinedOr(body.resolved);
        if (Option.isSome(maybeResolved) && this.refusesResolving) return ok({ errors: [{ status: 403, code: 'FORBIDDEN', title: 'Forbidden' }] }, 403);
        if (body.version.number !== found.value.version + 1) return ok({ errors: [{ status: 409, title: 'Version must be incremented' }] }, 409);
        if (Option.isSome(maybeResolved) && capture(updateMatch.value, 1) !== 'inline') return ok({ errors: [{ status: 400, title: 'Only an inline comment is resolved' }] }, 400);
        found.value.version = body.version.number;
        // An update takes new words, a resolved state, or both (`UpdateInlineCommentModel`).
        const maybeBody = Option.fromUndefinedOr(body.body);
        if (Option.isSome(maybeBody)) found.value.storage = maybeBody.value.value;
        if (Option.isSome(maybeResolved)) found.value.resolution = Option.some(maybeResolved.value ? 'resolved' : 'reopened');
        return ok({ id: found.value.id });
      }
    }
    return notFound;
  }

  private graphql(body: { readonly query: string; readonly variables: any }): unknown {
    const { query, variables } = body;
    const adfText = (value: string) => JSON.parse(value).content.map((p: any) => Option.getOrElse(Option.fromUndefinedOr(p.content), () => []).map((n: any) => (n.type === 'text' ? n.text : '\n')).join('')).join('\n\n');
    if (query.includes('replyInlineComment') || query.includes('createFooterComment')) {
      const input = variables.input;
      const location = query.includes('replyInlineComment') ? 'inline' : 'footer';
      const id = this.post({ page: input.containerId, location, parent: input.parentCommentId, text: adfText(input.commentBody.value) });
      return { data: { [location === 'inline' ? 'replyInlineComment' : 'createFooterComment']: { id } } };
    }
    if (query.includes('updateComment')) {
      const found = this.comment(variables.input.commentId);
      if (Option.isNone(found)) return { data: { updateComment: Option.getOrNull(Option.none()) }, errors: [{ message: 'not found', extensions: { statusCode: 404 } }] };
      found.value.storage = `<p>${adfText(variables.input.commentBody.value)}</p>`;
      return { data: { updateComment: { id: found.value.id } } };
    }
    if (query.includes('addReaction') || query.includes('deleteReaction')) {
      const shown = Option.getOrElse(Option.fromUndefinedOr(this.reactions.get(variables.comment)), () => new Set<string>());
      if (query.includes('addReaction')) shown.add(variables.emoji); else shown.delete(variables.emoji);
      this.reactions.set(variables.comment, shown);
      return { data: { r: { emojiId: variables.emoji } } };
    }
    if (query.includes('reactionsSummary')) {
      // The gateway types reactionsSummary's containerId as ID! and refuses a variable declared otherwise (seen 2026-12-03).
      if (!/\$page: ID!/.test(query)) return { errors: [{ message: "Validation error (VariableTypeMismatch@[reactionsSummary]) : Variable 'page' of type 'String!' used in position expecting type 'ID!'", extensions: { classification: 'ValidationError', statusCode: 400 } }] };
      const data: Record<string, unknown> = {};
      for (const match of query.matchAll(/(c\d+): reactionsSummary\([^)]*contentId: "(\d+)"/g)) {
        const alias = capture(match, 1);
        const id = capture(match, 2);
        data[alias] = { reactionsSummaryForEmoji: [...Option.getOrElse(Option.fromUndefinedOr(this.reactions.get(id)), () => new Set<string>())].map((emojiId) => ({ emojiId, count: 1, reacted: true })) };
      }
      return { data };
    }
    return { errors: [{ message: `the fake knows no such query: ${query.slice(0, 80)}`, extensions: { statusCode: 400 } }] };
  }

  private list(page: string, location: 'inline' | 'footer'): FakeComment[] {
    const found = Option.fromUndefinedOr(this.pages.get(page));
    if (Option.isNone(found)) throw new Error(`no page ${page}`);
    return location === 'inline' ? found.value.inline : found.value.footer;
  }

  /** A comment as REST v2 gives it, in the recorded shape. */
  private shape(page: FakePage, c: FakeComment) {
    return {
      id: c.id, status: page.status, title: `Re: ${page.title}`, pageId: page.id, ...(Option.isNone(c.parent) ? {} : { parentCommentId: c.parent.value }),
      version: { number: c.version, message: '', minorEdit: false, authorId: c.authorId, createdAt: c.createdAt, contributorIds: [] },
      ...(Option.isNone(c.resolution) ? {} : { resolutionStatus: c.resolution.value }),
      body: { storage: { representation: 'storage', value: c.storage } },
      ...(Option.isNone(c.selection) ? {} : { properties: { inlineOriginalSelection: c.selection.value, inlineMarkerRef: 'marker' } }),
      _links: { webui: `/pages/resumedraft.action?draftId=${page.id}&focusedCommentId=${c.id}` },
    };
  }
}
