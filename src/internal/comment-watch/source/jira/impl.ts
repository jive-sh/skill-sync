/**
 * A Jira Cloud project's tickets, as one source. One ticket is one discussion, but in Jira Service Management its internal
 * notes and its public replies are two: an answer goes to those who could read the comment. Jira can't close a comment, and
 * its REST API gives no reactions, so only `clanker COMPLETE` settles a ticket's discussion, and it stays open.
 */
import { Effect, Option, Schema } from 'effect';
import { unavailableImages, type ImageProvider, type ReplyImage, type UploadedImage } from '../../images';
import type { JiraOAuth } from './jira-oauth';
import type { ISiteSession } from '../confluence-page/session';
import { failureOf } from '../http-api';
import type { HistoryWindow, ICommentSource, Listing, NoticePlace, ReminderEvent, SettleSignal, SourceEvent, SourceFailure, ThreadPost } from '../interface';
import { keptOpen } from '../kept-open';
import type { TicketSettings } from '../ticket-watch';
import { denied, incomplete, TicketComments, type Comment, type Discussion, type DiscussionState, type ITicketPlatform, type Member, type Membership, type Ticket } from '../tickets';
import { untitled } from '../untitled';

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
const Changes = Schema.Struct({
  issueChangeLogs: Schema.Array(Schema.Struct({ issueId: numeric, changeHistories: Schema.Array(Schema.Struct({
    created: Schema.Finite, items: Schema.Array(Schema.Struct({ to: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  })) })),
  nextPageToken: Schema.optionalKey(Schema.String),
});
const Issue = Schema.Struct({ id: numeric, key: Schema.String,
  fields: Schema.Struct({ ...Fields.fields, summary: Schema.String, description: Schema.Unknown }),
});
const Attachment = Schema.Struct({ id: numeric, filename: Schema.String, size: Schema.Finite, author: User });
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
const RequestComments = Schema.Struct({ start: Schema.Finite, isLastPage: Schema.Boolean, values: Schema.Array(RequestComment) });
const requestPath = (issue: string) => `/rest/servicedeskapi/request/${issue}/comment`;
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
const document = (text: string, images?: ReadonlyArray<UploadedImage>) => ({
  type: 'doc', version: 1, content: text.split('\n').map((line) => ({
    type: 'paragraph', content: line ? [{ type: 'text', text: line,
      ...(images?.some(image => line === image.alt + ' ' + image.remote)
        ? { marks: [{ type: 'link', attrs: { href: line.slice(line.lastIndexOf(' ') + 1) } }] } : {}),
    }] : [],
  })),
});

/** A ticket as read: what a reply to one of its comments, or an image in one, is bound to. */
interface JiraTicket extends Ticket {
  readonly issue: string;
  readonly viewer: string;
  readonly desk: boolean;
  readonly rows: ReadonlyMap<string, Row>;
  readonly url: (comment: string) => string;
}

export class JiraSource implements ICommentSource, ITicketPlatform<JiraTicket> {
  readonly service = service;
  readonly namespace: string;
  readonly id: string;
  readonly settings: ICommentSource['settings'];
  readonly replyFormat = 'plain';
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  readonly settle = keptOpen.settle;
  private readonly link: URL;
  private readonly session: ISiteSession | JiraOAuth;
  private readonly comments: TicketComments<JiraTicket>;

  constructor(input: { readonly watch: TicketSettings; readonly tag: string; readonly session: ISiteSession | JiraOAuth }) {
    const { watch, tag, session } = input;
    this.link = new URL(watch.link);
    this.namespace = 'jira:' + this.link.origin;
    this.session = session;
    this.comments = new TicketComments({ watch, tag, platform: this });
    this.id = this.comments.id;
    this.settings = this.comments.settings;
  }

  *newSince(cursor: Option.Option<string>, _unanswered?: unknown, history?: HistoryWindow): Effect.fn.Return<Listing, SourceFailure> {
    return yield* this.comments.listing(cursor, history);
  }

  acceptsReminder(event: ReminderEvent) {
    return this.comments.acceptsReminder(event);
  }

  *authorize(event: Pick<SourceEvent, 'ref' | 'target'>): Effect.fn.Return<void, SourceFailure> {
    yield* this.comments.authorize(event);
  }

  *thread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    return (yield* this.comments.current(event)).posts;
  }

  /** The ticket holds every discussion about it, so a post links the comment it is on. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    return Option.some({ ref: signal.ref, opening: signal.url });
  }

  *showReceived() { return { changed: 0, failed: [] }; }
  *removeNotices() { return { removed: 0, failed: [] }; }

  *states(discussions: ReadonlyArray<Discussion<JiraTicket>>): Effect.fn.Return<ReadonlyMap<string, DiscussionState>, SourceFailure> {
    return new Map(discussions.map(({ id }) => [id, { closed: true, resolved: false, checks: Option.none() }]));
  }

  private *call<A>(path: string, schema: Schema.Codec<A, unknown>, body?: object, file?: ReplyImage): Effect.fn.Return<A, SourceFailure> {
    const response = yield* this.session.request({ method: body || file ? 'POST' : 'GET', path, maybeBody: Option.fromNullishOr(body), ...(file ? { file } : {}) });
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

  private *latestMove(id: string, project: string): Effect.fn.Return<number | undefined, SourceFailure> {
    let token = '';
    let latest: number | undefined;
    const seen = new Set<string>();
    for (;;) {
      const page: typeof Changes.Type = yield* this.call('/rest/api/3/changelog/bulkfetch', Changes, {
        fieldIds: ['project'], issueIdsOrKeys: [id], ...(token ? { nextPageToken: token } : {}),
      });
      for (const log of page.issueChangeLogs) {
        if (log.issueId !== id) return yield* Effect.fail(incomplete(service));
        for (const change of log.changeHistories) {
          if (!change.items.some((item) => item.to === project)) continue;
          // Bulk changelogs use Unix time. Older responses use seconds.
          latest = Math.max(latest ?? 0, change.created < 1e12 ? change.created * 1000 : change.created);
        }
      }
      if (!page.nextPageToken) return latest;
      if (seen.has(page.nextPageToken)) return yield* Effect.fail(incomplete(service));
      token = page.nextPageToken;
      seen.add(token);
    }
  }

  *ticket(member: Member, membership: Membership): Effect.fn.Return<JiraTicket, SourceFailure> {
    const path = pathFor(member.id);
    const issue = yield* this.call(`${path}?fields=${fields},summary,description`, Issue);
    if (issue.id !== member.id || issue.fields.project.id !== membership.project || scope(issue.fields) !== member.scope) return yield* Effect.fail(denied(service));
    const desk = issue.fields.project.projectTypeKey === 'service_desk';
    const requestVisibility = new Map<string, boolean>();
    if (desk) {
      for (let start = 0; ;) {
        const page = yield* this.call(`${requestPath(member.id)}?start=${start}&limit=100`, RequestComments);
        if (page.start !== start) return yield* Effect.fail(incomplete(service));
        for (const comment of page.values) requestVisibility.set(comment.id, comment.public);
        if (page.isLastPage) break;
        if (!page.values.length) return yield* Effect.fail(incomplete(service));
        start += page.values.length;
      }
    }
    const rows = new Map<string, Row>();
    const comments: Comment[] = [];
    const url = (id: string) => `${this.link.origin}/browse/${encodeURIComponent(issue.key)}?focusedCommentId=${id}`;
    for (let start = 0; ;) {
      const page = yield* this.call(`${path}/comment?startAt=${start}&maxResults=100&orderBy=created`, Comments);
      if (page.startAt !== start) return yield* Effect.fail(incomplete(service));
      for (const original of page.comments) {
        // The Service Management API owns public/internal status. Neither API can preserve
        // simultaneous request and group restrictions. Inaccessible and conflicting rows stay out.
        const access = requestVisibility.get(original.id);
        if (desk ? access === undefined || original.visibility || (original.jsdPublic !== undefined && original.jsdPublic !== access)
          : original.jsdPublic === false) continue;
        const row = access === undefined ? original : { ...original, jsdPublic: access };
        rows.set(row.id, row);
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
    const joinedAt = yield* this.latestMove(member.id, membership.project);
    return {
      ...(joinedAt === undefined ? {} : { joinedAt }),
      title: `${issue.key} ${issue.fields.summary}`, description: jiraText(issue.fields.description), comments,
      issue: issue.id, viewer: membership.viewer, desk, rows, url,
    };
  }

  *images(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ticket: { issue, viewer, desk, rows }, post } = yield* this.comments.current(event);
    if (desk || rows.get(post.id)?.visibility) return yield* Effect.fail(unavailableImages('Jira issue attachments cannot preserve a restricted or service desk comment’s audience.'));
    const jira = this;
    const list = function* () {
      const result = yield* jira.call(pathFor(issue) + '?fields=attachment', Schema.Struct({
        id: numeric, fields: Schema.Struct({ attachment: Schema.Array(Attachment) }),
      }));
      if (result.id !== issue) return yield* Effect.fail(denied(service));
      return result.fields.attachment;
    };
    const link = (a: typeof Attachment.Type) => jira.link.origin + '/secure/attachment/' + a.id + '/' + a.filename;
    const matches = (a: typeof Attachment.Type, image: ReplyImage) =>
      a.filename === image.name && a.author.accountId === viewer && a.size === image.bytes.length;
    return {
      *upload(image, receipt) {
        if (receipt.previous) return receipt.previous;
        const found = (yield* list()).find(a => matches(a, image));
        if (found) return link(found);
        const added = yield* jira.call(pathFor(issue) + '/attachments', Schema.Array(Attachment), undefined, image);
        if (!added[0] || !matches(added[0], image)) return yield* Effect.fail(incomplete(service));
        return link(added[0]);
      },
      reference: image => image.alt + ' ' + image.remote,
      *verify(image) {
        if (!(yield* list()).some(a => matches(a, image) && link(a) === image.remote)) return yield* Effect.fail(incomplete(service));
      },
    };
  }

  *reply(event: Pick<SourceEvent, 'ref'>, text: string, images?: ReadonlyArray<UploadedImage>): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { ticket: { issue, viewer, desk, rows, url }, post } = yield* this.comments.current(event);
    const row = rows.get(post.id)!;
    const current = yield* this.call(pathFor(issue) + '/comment/' + row.id, Row);
    if (current.id !== row.id || (current.jsdPublic !== undefined && current.jsdPublic !== row.jsdPublic) ||
      audience(current, false) !== audience(row, false) || jiraText(current.body) !== jiraText(row.body)) return yield* Effect.fail(denied(service));
    if (desk) {
      const request = yield* this.call(requestPath(issue) + '/' + row.id, RequestComment);
      if (request.id !== row.id || request.public !== row.jsdPublic) return yield* Effect.fail(denied(service));
    }
    const made = desk
      ? yield* this.call(requestPath(issue), RequestComment, { body: text, public: row.jsdPublic })
      : yield* this.call(pathFor(issue) + '/comment', Row, { body: document(text, images), ...(row.visibility ? { visibility: row.visibility } : {}) });
    if (made.author.accountId !== viewer || ('public' in made ? made.public !== row.jsdPublic : audience(made, false) !== audience(row, false))) return yield* Effect.fail(incomplete(service));
    return { post: made.id, url: url(made.id), author: 'this account', text, mine: true };
  }
}
