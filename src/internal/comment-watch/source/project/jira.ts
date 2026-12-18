import { Effect, Option, Schema } from 'effect';
import type { JiraOAuth } from './jira-oauth';
import type { ISiteSession } from '../confluence-page/session';
import { failureOf } from '../http-api';
import type { SourceFailure, ThreadPost } from '../interface';
import { denied, incomplete, type Comment, type Member, type Membership, type Project, type Ticket } from './interface';

const service = 'Jira';
const numeric = Schema.String.check(Schema.isPattern(/^\d+$/));
const ProjectInfo = Schema.Struct({ id: numeric, key: Schema.String, name: Schema.String, projectTypeKey: Schema.NonEmptyString });
const User = Schema.Struct({ accountId: Schema.NonEmptyString });
const Fields = Schema.Struct({
  project: Schema.Struct({ id: numeric, projectTypeKey: Schema.NonEmptyString }),
  security: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: numeric }))),
  updated: Schema.String, created: Schema.String,
});
const Search = Schema.Struct({
  issues: Schema.Array(Schema.Struct({ id: numeric, fields: Fields })),
  nextPageToken: Schema.optionalKey(Schema.String), isLast: Schema.optionalKey(Schema.Boolean),
});
const Issue = Schema.Struct({ id: numeric, key: Schema.String,
  fields: Schema.Struct({ ...Fields.fields, summary: Schema.String, description: Schema.Unknown }),
});
const Visibility = Schema.Struct({
  type: Schema.Literals(['role', 'group']), identifier: Schema.NonEmptyString, value: Schema.optionalKey(Schema.NonEmptyString),
});
const Row = Schema.Struct({
  id: numeric, created: Schema.String, body: Schema.Unknown,
  author: Schema.Struct({ accountId: Schema.String, displayName: Schema.String, accountType: Schema.optionalKey(Schema.String) }),
  visibility: Schema.optionalKey(Visibility), jsdPublic: Schema.optionalKey(Schema.Boolean),
});
type Row = typeof Row.Type;
const Comments = Schema.Struct({ startAt: Schema.Finite, total: Schema.Finite, comments: Schema.Array(Row) });
const RequestComment = Schema.Struct({ id: numeric, public: Schema.Boolean, body: Schema.String, author: User });
const scope = (fields: typeof Fields.Type) => JSON.stringify([fields.project.id, fields.project.projectTypeKey, fields.security?.id]);
const audience = (row: Row, desk: boolean) => JSON.stringify([row.visibility ?? null, desk ? row.jsdPublic : null]);
const pathFor = (id: string) => `/rest/api/3/issue/${id}`;
const fields = 'project,security,created,updated';

/** Read Atlassian Document Format as text. A quoted, inline-code or fenced tag is never an instruction. */
export const jiraText = (node: unknown): string => {
  if (!node || typeof node !== 'object' || !('type' in node)) return '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'text' && 'text' in node && typeof node.text === 'string') {
    if ('marks' in node && Array.isArray(node.marks) && node.marks.some((m) => m?.type === 'code')) return ' ';
    return node.text;
  }
  if (node.type === 'mention' && 'attrs' in node && node.attrs && typeof node.attrs === 'object' && 'text' in node.attrs && typeof node.attrs.text === 'string') return node.attrs.text;
  if (node.type === 'blockquote' || node.type === 'codeBlock') return ' ';
  return 'content' in node && Array.isArray(node.content) ? node.content.map(jiraText).join(node.type === 'paragraph' ? '' : '\n') : '';
};
const document = (text: string) => ({
  type: 'doc', version: 1, content: text.split('\n').map((line) => ({
    type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [],
  })),
});

export class JiraProject implements Project {
  readonly namespace: string;
  constructor(private readonly link: URL, private readonly session: ISiteSession | JiraOAuth) {
    this.namespace = 'jira:' + link.origin;
  }

  private *call<A>(path: string, schema: Schema.Codec<A, unknown>, body?: object): Effect.fn.Return<A, SourceFailure> {
    const response = yield* this.session.request({ method: body ? 'POST' : 'GET', path, maybeBody: Option.fromNullishOr(body) });
    if (response.status < 200 || response.status >= 300) return yield* Effect.fail(failureOf({ service, status: response.status, headers: {}, text: '' }));
    return yield* Effect.mapError(Schema.decodeUnknownEffect(schema)(response.json), () => incomplete(service));
  }

  *members(): Effect.fn.Return<Membership, SourceFailure> {
    const key = this.link.pathname.split('/').at(-1)!;
    const { accountId } = yield* this.call('/rest/api/3/myself', User);
    const project = yield* this.call('/rest/api/3/project/' + key, ProjectInfo);
    if (project.key !== key) return yield* Effect.fail(denied(service));
    const members: Member[] = [];
    const seen = new Set<string>();
    let token = '';
    for (;;) {
      const page: typeof Search.Type = yield* this.call('/rest/api/3/search/jql', Search, {
        jql: `project = ${project.id} ORDER BY id ASC`, fields: fields.split(','), maxResults: 100,
        ...(token ? { nextPageToken: token } : {}),
      });
      for (const issue of page.issues) {
        if (issue.fields.project.id !== project.id || issue.fields.project.projectTypeKey !== project.projectTypeKey) continue;
        members.push({ id: issue.id, item: issue.id, scope: scope(issue.fields), created: issue.fields.created, changed: issue.fields.updated });
      }
      if (!page.nextPageToken && page.isLast !== false) return { members, viewer: accountId, project: project.id, name: project.name };
      if (!page.nextPageToken || seen.has(page.nextPageToken)) return yield* Effect.fail(incomplete(service));
      token = page.nextPageToken;
      seen.add(token);
    }
  }

  *ticket(member: Member, membership: Membership): Effect.fn.Return<Ticket, SourceFailure> {
    const path = pathFor(member.id);
    const issue = yield* this.call(`${path}?fields=${fields},summary,description`, Issue);
    if (issue.id !== member.id || issue.fields.project.id !== membership.project || scope(issue.fields) !== member.scope) return yield* Effect.fail(denied(service));
    const desk = issue.fields.project.projectTypeKey === 'service_desk';
    const records = new Map<string, Row>();
    const comments: Comment[] = [];
    const url = (id: string) => `${this.link.origin}/browse/${encodeURIComponent(issue.key)}?focusedCommentId=${id}`;
    for (let start = 0; ;) {
      const page = yield* this.call(`${path}/comment?startAt=${start}&maxResults=100&orderBy=created`, Comments);
      if (page.startAt !== start) return yield* Effect.fail(incomplete(service));
      for (const row of page.comments) {
        // Neither API can preserve simultaneous request and group restrictions.
        if (desk ? row.jsdPublic === undefined || row.visibility : row.jsdPublic === false) continue;
        records.set(row.id, row);
        comments.push({
          id: row.id, post: row.id, url: url(row.id), created: row.created, kind: 'comment',
          author: row.author.displayName, mine: row.author.accountId === membership.viewer, bot: row.author.accountType === 'app',
          text: jiraText(row.body), audience: audience(row, desk), thread: '',
        });
      }
      start += page.comments.length;
      if (start >= page.total) break;
      if (!page.comments.length) return yield* Effect.fail(incomplete(service));
    }
    return {
      title: `${issue.key} ${issue.fields.summary}`, description: jiraText(issue.fields.description), comments,
      post: (original, text) => this.reply({ row: records.get(original.id)!, text, desk, issue: issue.id, viewer: membership.viewer, url }),
    };
  }

  private *reply(input: { row: Row; text: string; desk: boolean; issue: string; viewer: string; url: (id: string) => string }): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { row, text, desk, issue, viewer } = input;
    const current = yield* this.call(pathFor(issue) + '/comment/' + row.id, Row);
    if (current.id !== row.id || current.jsdPublic !== row.jsdPublic || audience(current, desk) !== audience(row, desk) ||
      jiraText(current.body) !== jiraText(row.body)) return yield* Effect.fail(denied(service));
    const made = desk
      ? yield* this.call(`/rest/servicedeskapi/request/${issue}/comment`, RequestComment, { body: text, public: row.jsdPublic })
      : yield* this.call(pathFor(issue) + '/comment', Row, { body: document(text), ...(row.visibility ? { visibility: row.visibility } : {}) });
    if (made.author.accountId !== viewer || ('public' in made ? made.public !== row.jsdPublic : audience(made, false) !== audience(row, false))) return yield* Effect.fail(incomplete(service));
    return { post: made.id, url: input.url(made.id), author: 'this account', text, mine: true };
  }
}
