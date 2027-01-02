/**
 * A Jira Cloud project's tickets, as one source. One ticket is one discussion, but in Jira Service Management its internal
 * notes and its public replies are two: an answer goes to those who could read the comment. Jira can't close a comment, and
 * its REST API gives no reactions, so only `clanker COMPLETE` settles a ticket's discussion, and it stays open.
 */
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { unavailableImages, type ImageProvider, type ReplyImage, type UploadedImage } from '../../images';
import type { JiraOAuth } from './jira-oauth';
import type { ISiteSession } from '../confluence-page/session';
import { failureOf } from '../http-api';
import { defaultAwaitsListing, NO_NEW_SINCE_OPTIONS, noClearReceived, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listing, type NewSinceOptions, type NoticePlace, type ReminderEvent, type SettleSignal, type SourceEvent, type SourceFailure, type ThreadPost } from '../interface';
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
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const asObject = (value: unknown): Option.Option<object> =>
  Option.fromNullishOr(value).pipe(Option.filter((item): item is object => typeof item === 'object'));
const isCodeMark = (mark: unknown): boolean =>
  Option.exists(asObject(mark), (item) => 'type' in item && item.type === 'code');

const requestPath = (issue: string) => `/rest/servicedeskapi/request/${issue}/comment`;
const scope = (fields: typeof Fields.Type) =>
  JSON.stringify([
    fields.project.id,
    fields.project.projectTypeKey,
    Option.getOrNull(Option.map(Option.fromNullishOr(fields.security), (security) => security.id)),
  ]);
const audience = (row: Row, desk: boolean) =>
  JSON.stringify([
    Option.getOrNull(Option.fromUndefinedOr(row.visibility)),
    Option.getOrNull(desk ? Option.fromUndefinedOr(row.jsdPublic) : Option.none<boolean>()),
  ]);
const pathFor = (id: string) => `/rest/api/3/issue/${id}`;
const fields = 'project,security,created,updated';

/** Read Atlassian Document Format as text. A quoted, inline-code or fenced tag is never an instruction. */
export const jiraText = (node: unknown): string => {
  const maybeNode = asObject(node);
  if (Option.isNone(maybeNode)) return '';
  const current = maybeNode.value;
  if (!('type' in current)) return '';
  if (current.type === 'hardBreak') return '\n';
  if (current.type === 'text' && 'text' in current && typeof current.text === 'string') {
    if ('marks' in current && Array.isArray(current.marks) && current.marks.some(isCodeMark)) return ' ';
    return current.text;
  }
  if (current.type === 'mention' && 'attrs' in current) {
    const maybeAttrs = asObject(current.attrs);
    if (Option.isSome(maybeAttrs)) {
      const attrs = maybeAttrs.value;
      if ('text' in attrs && typeof attrs.text === 'string') return attrs.text;
    }
  }
  if (current.type === 'blockquote' || current.type === 'codeBlock') return ' ';
  return 'content' in current && Array.isArray(current.content) ? current.content.map(jiraText).join(current.type === 'paragraph' ? '' : '\n') : '';
};
const document = (text: string, maybeImages: Option.Option<ReadonlyArray<UploadedImage>>) => ({
  type: 'doc', version: 1, content: text.split('\n').map((line) => ({
    type: 'paragraph', content: line ? [{ type: 'text', text: line,
      ...(Option.exists(maybeImages, (images) => images.some((image) => line === image.alt + ' ' + image.remote))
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
  readonly awaitsListing = defaultAwaitsListing;
  readonly clearReceived = noClearReceived;
  readonly removeDeletedImage = SOURCE_DEFAULTS.removeDeletedImage;
  readonly prepareReply = SOURCE_DEFAULTS.prepareReply;
  readonly authorize = Option.some((event: Pick<SourceEvent, 'ref' | 'target'>) => this.comments.authorize(event));
  readonly images = Option.some((event: Pick<SourceEvent, 'ref'>) => this.resolveImages(event));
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

  *newSince(cursor: Option.Option<string>, options: NewSinceOptions = NO_NEW_SINCE_OPTIONS): Effect.fn.Return<Listing, SourceFailure> {
    return yield* this.comments.listing(cursor, options.history);
  }

  acceptsReminder(event: ReminderEvent) {
    return this.comments.acceptsReminder(event);
  }

  *thread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    return (yield* this.comments.current(event)).posts;
  }

  /** The ticket holds every discussion about it, so a post links the comment it is on. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    return Option.some({ ref: signal.ref, opening: Option.some(signal.url) });
  }

  *showReceived() { return { changed: 0, failed: [] }; }
  *removeNotices() { return { removed: 0, failed: [] }; }

  *states(discussions: ReadonlyArray<Discussion<JiraTicket>>): Effect.fn.Return<ReadonlyMap<string, DiscussionState>, SourceFailure> {
    return new Map(discussions.map(({ id }) => [id, { closed: true, resolved: false, checks: Option.none() }]));
  }

  private *call<A>(
    path: string,
    schema: Schema.Codec<A, unknown>,
    options: { readonly body?: object; readonly file?: ReplyImage } = {},
  ): Effect.fn.Return<A, SourceFailure> {
    const maybeBody = Option.fromUndefinedOr(options.body);
    const maybeFile = Option.fromUndefinedOr(options.file);
    const response = yield* this.session.request({
      method: Option.isSome(maybeBody) || Option.isSome(maybeFile) ? 'POST' : 'GET',
      path,
      maybeBody,
      ...Option.match(maybeFile, { onNone: () => ({}), onSome: (file) => ({ file }) }),
    });
    if (response.status < 200 || response.status >= 300) return yield* Effect.fail(failureOf({ service, status: response.status, headers: {}, text: '' }));
    return yield* Effect.mapError(Schema.decodeUnknownEffect(schema)(response.json), () => incomplete(service));
  }

  *members(): Effect.fn.Return<Membership, SourceFailure> {
    const maybeKey = EffectArray.last(this.link.pathname.split('/'));
    if (Option.isNone(maybeKey)) return yield* Effect.fail(denied(service));
    const key = maybeKey.value;
    const { accountId } = yield* this.call('/rest/api/3/myself', User);
    const project = yield* this.call('/rest/api/3/project/' + key, ProjectInfo);
    if (project.key !== key) return yield* Effect.fail(denied(service));
    const members: Member[] = [];
    const seen = new Set<string>();
    let maybeToken = Option.none<string>();
    for (;;) {
      const page: typeof Search.Type = yield* this.call('/rest/api/3/search/jql', Search, {
        body: {
          jql: `project = ${project.id} ORDER BY id ASC`,
          fields: fields.split(','),
          maxResults: 100,
          ...Option.match(maybeToken, { onNone: () => ({}), onSome: (nextPageToken) => ({ nextPageToken }) }),
        },
      });
      for (const issue of page.issues) {
        if (issue.fields.project.id !== project.id || issue.fields.project.projectTypeKey !== project.projectTypeKey) continue;
        members.push({ id: issue.id, item: issue.id, scope: scope(issue.fields), created: issue.fields.created, changed: issue.fields.updated });
      }
      const maybeNext = Option.fromUndefinedOr(page.nextPageToken).pipe(Option.filter((value) => value.length > 0));
      if (Option.isNone(maybeNext) && page.isLast !== false) return { members, viewer: accountId, project: project.id, name: project.name };
      if (Option.isNone(maybeNext) || seen.has(maybeNext.value)) return yield* Effect.fail(incomplete(service));
      maybeToken = maybeNext;
      seen.add(maybeNext.value);
    }
  }

  private *latestMove(id: string, project: string): Effect.fn.Return<Option.Option<number>, SourceFailure> {
    let maybeToken = Option.none<string>();
    let maybeLatest = Option.none<number>();
    const seen = new Set<string>();
    for (;;) {
      const page: typeof Changes.Type = yield* this.call('/rest/api/3/changelog/bulkfetch', Changes, {
        body: {
          fieldIds: ['project'],
          issueIdsOrKeys: [id],
          ...Option.match(maybeToken, { onNone: () => ({}), onSome: (nextPageToken) => ({ nextPageToken }) }),
        },
      });
      for (const log of page.issueChangeLogs) {
        if (log.issueId !== id) return yield* Effect.fail(incomplete(service));
        for (const change of log.changeHistories) {
          if (!change.items.some((item) => Option.contains(Option.fromNullishOr(item.to), project))) continue;
          // Bulk changelogs use Unix time. Older responses use seconds.
          const timestamp = change.created < 1e12 ? change.created * 1000 : change.created;
          maybeLatest = Option.some(Math.max(Option.getOrElse(maybeLatest, () => 0), timestamp));
        }
      }
      const maybeNext = Option.fromUndefinedOr(page.nextPageToken).pipe(Option.filter((value) => value.length > 0));
      if (Option.isNone(maybeNext)) return maybeLatest;
      if (seen.has(maybeNext.value)) return yield* Effect.fail(incomplete(service));
      maybeToken = maybeNext;
      seen.add(maybeNext.value);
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
        const maybeAccess = mapGet(requestVisibility, original.id);
        const maybeJsdPublic = Option.fromUndefinedOr(original.jsdPublic);
        if (desk
          ? Option.isNone(maybeAccess) || Option.isSome(Option.fromUndefinedOr(original.visibility)) || Option.exists(maybeJsdPublic, (value) => !Option.contains(maybeAccess, value))
          : Option.contains(maybeJsdPublic, false)) continue;
        const row = Option.match(maybeAccess, { onNone: () => original, onSome: (jsdPublic) => ({ ...original, jsdPublic }) });
        rows.set(row.id, row);
        comments.push({
          ...THREAD_POST_DEFAULTS,
          id: row.id, post: row.id, url: url(row.id), created: row.created, kind: 'comment',
          author: row.author.displayName, mine: row.author.accountId === membership.viewer, bot: row.author.accountType === 'app',
          text: jiraText(row.body), audience: audience(row, desk), thread: '',
        });
      }
      start += page.comments.length;
      if (start >= page.total) break;
      if (!page.comments.length) return yield* Effect.fail(incomplete(service));
    }
    const maybeJoinedAt = yield* this.latestMove(member.id, membership.project);
    return {
      ...Option.match(maybeJoinedAt, { onNone: () => ({}), onSome: (joinedAt) => ({ joinedAt }) }),
      title: `${issue.key} ${issue.fields.summary}`, description: jiraText(issue.fields.description), comments,
      issue: issue.id, viewer: membership.viewer, desk, rows, url,
    };
  }

  private *resolveImages(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ticket: { issue, viewer, desk, rows }, post } = yield* this.comments.current(event);
    if (desk || Option.exists(mapGet(rows, post.id), (row) => Option.isSome(Option.fromUndefinedOr(row.visibility)))) {
      return yield* Effect.fail(unavailableImages('Jira issue attachments cannot preserve a restricted or service desk comment’s audience.'));
    }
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
        const maybePrevious = Option.filter(receipt.previous, (value) => value.length > 0);
        if (Option.isSome(maybePrevious)) return maybePrevious.value;
        const maybeFound = EffectArray.findFirst(yield* list(), (a) => matches(a, image));
        if (Option.isSome(maybeFound)) return link(maybeFound.value);
        const added = yield* jira.call(pathFor(issue) + '/attachments', Schema.Array(Attachment), { file: image });
        const maybeFirst = EffectArray.head(added);
        if (Option.isNone(maybeFirst) || !matches(maybeFirst.value, image)) return yield* Effect.fail(incomplete(service));
        return link(maybeFirst.value);
      },
      reference: Option.some((image) => image.alt + ' ' + image.remote),
      *verify(image) {
        if (!(yield* list()).some((a) => matches(a, image) && link(a) === image.remote)) return yield* Effect.fail(incomplete(service));
      },
    };
  }

  *reply(event: Pick<SourceEvent, 'ref'>, text: string, images: ReadonlyArray<UploadedImage> = []): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { ticket: { issue, viewer, desk, rows, url }, post } = yield* this.comments.current(event);
    const maybeRow = mapGet(rows, post.id);
    if (Option.isNone(maybeRow)) return yield* Effect.fail(denied(service));
    const row = maybeRow.value;
    const maybeRowPublic = Option.fromUndefinedOr(row.jsdPublic);
    const current = yield* this.call(pathFor(issue) + '/comment/' + row.id, Row);
    if (current.id !== row.id || Option.exists(Option.fromUndefinedOr(current.jsdPublic), (value) => !Option.contains(maybeRowPublic, value)) ||
      audience(current, false) !== audience(row, false) || jiraText(current.body) !== jiraText(row.body)) return yield* Effect.fail(denied(service));
    if (desk) {
      const request = yield* this.call(requestPath(issue) + '/' + row.id, RequestComment);
      if (request.id !== row.id || !Option.contains(maybeRowPublic, request.public)) return yield* Effect.fail(denied(service));
    }
    const maybeImages = images.length > 0 ? Option.some(images) : Option.none<ReadonlyArray<UploadedImage>>();
    const made = desk
      ? yield* this.call(requestPath(issue), RequestComment, {
        body: { body: text, ...Option.match(maybeRowPublic, { onNone: () => ({}), onSome: (isPublic) => ({ public: isPublic }) }) },
      })
      : yield* this.call(pathFor(issue) + '/comment', Row, {
        body: {
          body: document(text, maybeImages),
          ...Option.match(Option.fromUndefinedOr(row.visibility), { onNone: () => ({}), onSome: (visibility) => ({ visibility }) }),
        },
      });
    if (made.author.accountId !== viewer || ('public' in made ? !Option.contains(maybeRowPublic, made.public) : audience(made, false) !== audience(row, false))) return yield* Effect.fail(incomplete(service));
    return { ...THREAD_POST_DEFAULTS, post: made.id, url: url(made.id), author: 'this account', text, mine: true };
  }
}
