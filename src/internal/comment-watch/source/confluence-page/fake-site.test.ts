/**
 * A FAKE CONFLUENCE SITE behind `ISiteSession`, holding one or more pages and answering the requests the source makes, in the
 * shapes the real site gave (`recorded/`, read from transcore.jira.com and redacted). It keeps what is written so a test can
 * read it back: replies, edits and reactions, and refuses what the real site refuses (REST v2 can't see a draft's comments).
 */
import { Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import type { ISiteSession, SiteRequest, SiteResponse } from './session';

export const ME = '712020:00000000-0000-0000-0000-000000000001';
export const SOMEONE = '712020:00000000-0000-0000-0000-000000000002';
export const SITE = 'https://transcore.jira.com';
export const DRAFT = '5747802131';

const recorded = (file: string): { readonly path: string; readonly json: any } => JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'recorded', file), 'utf8'));

/** A comment as the recorded answers hold it. */
interface RecordedComment {
  readonly id: string;
  readonly parentCommentId?: string;
  readonly resolutionStatus?: string;
  readonly version: { readonly number: number; readonly authorId: string; readonly createdAt: string };
  readonly body: { readonly storage: { readonly value: string } };
  readonly properties?: { readonly inlineOriginalSelection?: string };
}

interface FakeComment { id: string; authorId: string; storage: string; version: number; createdAt: string; selection: string | null; resolution: string | null; parent: string | null }
interface FakePage { id: string; title: string; status: 'draft' | 'current'; inline: FakeComment[]; footer: FakeComment[] }

let nextId = 9_000_000_000;

export class FakeSite implements ISiteSession {
  readonly pages = new Map<string, FakePage>();
  /** Reactions by comment id: the emoji ids the session account has on it. */
  readonly reactions = new Map<string, Set<string>>();
  readonly requests: SiteRequest[] = [];
  /** A status every request answers with until it is cleared, for a site that fails. */
  failWith: number | null = null;
  /** The signed-in account may not comment in the space, which resolving a comment needs. */
  refusesResolving = false;
  private clock = Date.parse('2026-12-01T00:00:00Z');

  /** The test draft as it was recorded: two inline threads, no footer comments. */
  static recorded(): FakeSite {
    const site = new FakeSite();
    const page = recorded('draft-page.json').json;
    const comment = (c: RecordedComment): FakeComment => ({
      id: c.id, authorId: c.version.authorId, storage: c.body.storage.value, version: c.version.number, createdAt: c.version.createdAt,
      selection: c.properties?.inlineOriginalSelection ?? null, resolution: c.resolutionStatus ?? null, parent: c.parentCommentId ?? null,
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
    this.list(input.page, input.location ?? 'inline').push({
      id, authorId: input.author ?? ME, storage: `<p>${input.text}</p>`, version: 1, createdAt: new Date(this.clock).toISOString(),
      selection: input.parent === undefined ? input.selection ?? null : null, resolution: input.parent === undefined && (input.location ?? 'inline') === 'inline' ? 'open' : null, parent: input.parent ?? null,
    });
    return id;
  }

  comment(id: string): FakeComment | undefined {
    for (const page of this.pages.values()) for (const c of [...page.inline, ...page.footer]) if (c.id === id) return c;
    return undefined;
  }

  *request(request: SiteRequest): Effect.fn.Return<SiteResponse, never> {
    this.requests.push(request);
    if (this.failWith !== null) return { status: this.failWith, json: null, text: 'failing' };
    const url = new URL(request.path, SITE);
    const body = Option.getOrUndefined(request.maybeBody) as any;
    const ok = (json: unknown, status = 200): SiteResponse => ({ status, json, text: JSON.stringify(json).slice(0, 600) });
    const notFound = ok({ errors: [{ status: 404, code: 'NOT_FOUND', title: 'Could not find it' }] }, 404);
    let m: RegExpExecArray | null;
    if (request.method === 'GET' && url.pathname === '/wiki/rest/api/user/current') return ok(recorded('current-user.json').json);
    if (request.method === 'GET' && url.pathname === '/_edge/tenant_info') return ok({ cloudId: '00000000-0000-0000-0000-00000000c10d' });
    if (request.method === 'GET' && url.pathname === '/wiki/rest/api/user') return ok({ accountId: url.searchParams.get('accountId'), displayName: 'Someone Else' });
    if (request.method === 'GET' && (m = /^\/wiki\/api\/v2\/pages\/(\d+)$/.exec(url.pathname)) !== null) {
      const page = this.pages.get(m[1]!);
      if (page === undefined) return notFound;
      const recordedLinks = recorded('draft-page.json').json._links;
      return ok({ id: page.id, title: page.title, status: page.status, _links: page.status === 'draft' ? recordedLinks : { webui: `/spaces/MKTENG/pages/${page.id}/Title`, base: `${SITE}/wiki` } });
    }
    if (request.method === 'GET' && (m = /^\/wiki\/api\/v2\/pages\/(\d+)\/(inline|footer)-comments$/.exec(url.pathname)) !== null) {
      const page = this.pages.get(m[1]!);
      if (page === undefined) return notFound;
      return ok({ results: this.list(page.id, m[2] as 'inline').filter((c) => c.parent === null).map((c) => this.shape(page, c)), _links: { base: `${SITE}/wiki` } });
    }
    if (request.method === 'GET' && (m = /^\/wiki\/api\/v2\/(inline|footer)-comments\/(\d+)$/.exec(url.pathname)) !== null) {
      for (const page of this.pages.values()) {
        const item = this.list(page.id, m[1] as 'inline').find(c => c.id === m![2]);
        if (item) return ok(this.shape(page, item));
      }
      return notFound;
    }
    if (request.method === 'GET' && (m = /^\/wiki\/api\/v2\/(inline|footer)-comments\/(\d+)\/children$/.exec(url.pathname)) !== null) {
      const root = m[2]!;
      const page = [...this.pages.values()].find((p) => [...p.inline, ...p.footer].some((c) => c.id === root));
      if (page === undefined) return notFound;
      return ok({ results: this.list(page.id, m[1] as 'inline').filter((c) => c.parent === root).map((c) => this.shape(page, c)), _links: { base: `${SITE}/wiki` } });
    }
    if (request.method === 'POST' && (m = /^\/wiki\/api\/v2\/(inline|footer)-comments$/.exec(url.pathname)) !== null) {
      const page = [...this.pages.values()].find((p) => [...p.inline, ...p.footer].some((c) => c.id === body.parentCommentId));
      // REST v2 takes comments on published pages only.
      if (page === undefined || page.status === 'draft') return notFound;
      const id = String(nextId++);
      this.clock += 60_000;
      this.list(page.id, m[1] as 'inline').push({ id, authorId: ME, storage: body.body.value, version: 1, createdAt: new Date(this.clock).toISOString(), selection: null, resolution: null, parent: body.parentCommentId });
      return ok({ id, _links: { webui: `/spaces/MKTENG/pages/${page.id}/Title?focusedCommentId=${id}` } });
    }
    if (request.method === 'PUT' && (m = /^\/wiki\/api\/v2\/(inline|footer)-comments\/(\d+)$/.exec(url.pathname)) !== null) {
      const found = this.comment(m[2]!);
      const page = [...this.pages.values()].find((p) => [...p.inline, ...p.footer].some((c) => c.id === m![2]));
      if (found === undefined || page?.status === 'draft') return notFound;
      if (body.resolved !== undefined && this.refusesResolving) return ok({ errors: [{ status: 403, code: 'FORBIDDEN', title: 'Forbidden' }] }, 403);
      if (body.version.number !== found.version + 1) return ok({ errors: [{ status: 409, title: 'Version must be incremented' }] }, 409);
      if (body.resolved !== undefined && m[1] !== 'inline') return ok({ errors: [{ status: 400, title: 'Only an inline comment is resolved' }] }, 400);
      found.version = body.version.number;
      // An update takes new words, a resolved state, or both (`UpdateInlineCommentModel`).
      if (body.body !== undefined) found.storage = body.body.value;
      if (body.resolved !== undefined) found.resolution = body.resolved ? 'resolved' : 'reopened';
      return ok({ id: found.id });
    }
    if (request.method === 'POST' && url.pathname === '/gateway/api/graphql') return ok(this.graphql(body));
    return notFound;
  }

  private graphql(body: { readonly query: string; readonly variables: any }): unknown {
    const { query, variables } = body;
    const adfText = (value: string) => JSON.parse(value).content.map((p: any) => (p.content ?? []).map((n: any) => (n.type === 'text' ? n.text : '\n')).join('')).join('\n\n');
    if (query.includes('replyInlineComment') || query.includes('createFooterComment')) {
      const input = variables.input;
      const location = query.includes('replyInlineComment') ? 'inline' : 'footer';
      const id = this.post({ page: input.containerId, location, parent: input.parentCommentId, text: adfText(input.commentBody.value) });
      return { data: { [location === 'inline' ? 'replyInlineComment' : 'createFooterComment']: { id } } };
    }
    if (query.includes('updateComment')) {
      const found = this.comment(variables.input.commentId);
      if (found === undefined) return { data: { updateComment: null }, errors: [{ message: 'not found', extensions: { statusCode: 404 } }] };
      found.storage = `<p>${adfText(variables.input.commentBody.value)}</p>`;
      return { data: { updateComment: { id: found.id } } };
    }
    if (query.includes('addReaction') || query.includes('deleteReaction')) {
      const shown = this.reactions.get(variables.comment) ?? new Set<string>();
      if (query.includes('addReaction')) shown.add(variables.emoji); else shown.delete(variables.emoji);
      this.reactions.set(variables.comment, shown);
      return { data: { r: { emojiId: variables.emoji } } };
    }
    if (query.includes('reactionsSummary')) {
      // The gateway types reactionsSummary's containerId as ID! and refuses a variable declared otherwise (seen 2026-12-03).
      if (!/\$page: ID!/.test(query)) return { errors: [{ message: "Validation error (VariableTypeMismatch@[reactionsSummary]) : Variable 'page' of type 'String!' used in position expecting type 'ID!'", extensions: { classification: 'ValidationError', statusCode: 400 } }] };
      const data: Record<string, unknown> = {};
      for (const [, alias, id] of query.matchAll(/(c\d+): reactionsSummary\([^)]*contentId: "(\d+)"/g)) {
        data[alias!] = { reactionsSummaryForEmoji: [...(this.reactions.get(id!) ?? [])].map((emojiId) => ({ emojiId, count: 1, reacted: true })) };
      }
      return { data };
    }
    return { errors: [{ message: `the fake knows no such query: ${query.slice(0, 80)}`, extensions: { statusCode: 400 } }] };
  }

  private list(page: string, location: 'inline' | 'footer'): FakeComment[] {
    const found = this.pages.get(page);
    if (found === undefined) throw new Error(`no page ${page}`);
    return location === 'inline' ? found.inline : found.footer;
  }

  /** A comment as REST v2 gives it, in the recorded shape. */
  private shape(page: FakePage, c: FakeComment) {
    return {
      id: c.id, status: page.status, title: `Re: ${page.title}`, pageId: page.id, ...(c.parent === null ? {} : { parentCommentId: c.parent }),
      version: { number: c.version, message: '', minorEdit: false, authorId: c.authorId, createdAt: c.createdAt, contributorIds: [] },
      ...(c.resolution === null ? {} : { resolutionStatus: c.resolution }),
      body: { storage: { representation: 'storage', value: c.storage } },
      ...(c.selection === null ? {} : { properties: { inlineOriginalSelection: c.selection, inlineMarkerRef: 'marker' } }),
      _links: { webui: `/pages/resumedraft.action?draftId=${page.id}&focusedCommentId=${c.id}` },
    };
  }
}
