/**
 * Figma's REST API over a few files, as its published OpenAPI description (https://github.com/figma/rest-api-spec) and its
 * comments pages (https://developers.figma.com/docs/rest-api/comments-endpoints/) describe it:
 * - `GET /v1/files/:key/comments` gives every comment of a file at once, each with its reactions, and has no pagination;
 * - a comment's `parent_id` names the comment it answers, and a reply must answer a top-level comment;
 * - a reaction is an emoji's shortcode, and only who left one may take it off; a comment's author alone may delete it;
 * - nothing resolves or edits a comment;
 * - an OAuth app's token comes as `Authorization: Bearer` (https://developers.figma.com/docs/rest-api/oauth-apps/), and one it
 *   does not take, or a token sent any other way, is answered 403, as a file the account may not see is (`{ status, err }`).
 * Every name, id and error message here is made up.
 */
import { Array as EffectArray, Option } from 'effect';
import { FakeService } from '../../../fakes/fake-fetch.test';
import { ORIGIN } from './impl';

export const FILE = 'AbCdEf123456';
export const OTHER_FILE = 'ZyXw987654';
const OWNER = { id: '1001', handle: 'The owner', img_url: 'https://example.invalid/owner.png' };
const NO_STRING = Option.getOrNull(Option.none<string>());
type NullableString = typeof NO_STRING;

interface FakeUser { readonly id: string; readonly handle: string; readonly img_url: string }
export interface FakeReaction { readonly user: FakeUser; readonly emoji: string; readonly created_at: string }
export interface FakeComment {
  readonly id: string; readonly file_key: string; readonly parent_id: string; readonly user: FakeUser; readonly created_at: string;
  resolved_at: NullableString; message: string; readonly order_id: NullableString; readonly reactions: FakeReaction[];
  readonly client_meta: { readonly x: number; readonly y: number };
}

const error = (status: number, err: string) => Response.json({ status, err }, { status });
const badRequest = (message: string) => Response.json({ error: true, status: 400, message }, { status: 400 });

export class FakeFigma extends FakeService {
  readonly link = `https://www.figma.com/design/${FILE}`;
  readonly names = new Map([[FILE, 'Checkout flow'], [OTHER_FILE, 'Another file']]);
  readonly comments: FakeComment[] = [];
  /** The account the token is for. */
  readonly owner = OWNER;
  private ids = 0;
  /** Unix milliseconds: each comment and reaction is a second after the last. */
  private now = Date.parse('2026-12-01T09:00:00Z');

  constructor() {
    super(ORIGIN, (request) => this.answer(request), { refused: () => error(403, 'Invalid token') });
  }

  /** A top-level comment, by the owner or by someone else with `by`. */
  comment(input: { readonly text: string; readonly by?: string; readonly file?: string }): FakeComment {
    return this.add({
      file: Option.getOrElse(Option.fromUndefinedOr(input.file), () => FILE),
      parent: '',
      message: input.text,
      user: this.user(Option.fromUndefinedOr(input.by)),
    });
  }

  reply(input: { readonly to: string; readonly text: string; readonly by?: string }): FakeComment {
    const root = Option.getOrThrow(EffectArray.findFirst(this.comments, (c) => c.id === input.to));
    return this.add({ file: root.file_key, parent: root.id, message: input.text, user: this.user(Option.fromUndefinedOr(input.by)) });
  }

  react(input: { readonly on: string; readonly emoji: string; readonly by?: string }): void {
    Option.getOrThrow(EffectArray.findFirst(this.comments, (c) => c.id === input.on))
      .reactions.push({ user: this.user(Option.fromUndefinedOr(input.by)), emoji: input.emoji, created_at: this.tick() });
  }

  /** The top-level comment of the thread a comment holding `text` is in. */
  rootOf(text: string): string {
    const comment = Option.getOrThrow(EffectArray.findFirst(this.comments, (c) => c.message.includes(text)));
    return comment.parent_id === '' ? comment.id : comment.parent_id;
  }
  idOf(text: string): string { return Option.getOrThrow(EffectArray.findFirst(this.comments, (c) => c.message.includes(text))).id; }
  holding(text: string): ReadonlyArray<string> { return this.comments.filter((c) => c.message.includes(text)).map((c) => c.message); }
  /** How many 👀 the owner left on a comment. */
  eyesOn(id: string): number {
    return Option.getOrThrow(EffectArray.findFirst(this.comments, (c) => c.id === id))
      .reactions.filter((r) => r.user.id === OWNER.id && r.emoji === ':eyes:').length;
  }

  private user(by: Option.Option<string>): FakeUser {
    return Option.match(by, {
      onNone: () => OWNER,
      onSome: (handle) => ({ id: `id-${handle}`, handle, img_url: 'https://example.invalid/someone.png' }),
    });
  }

  private tick(): string { this.now += 1000; return new Date(this.now).toISOString(); }

  private add(input: { readonly file: string; readonly parent: string; readonly message: string; readonly user: FakeUser }): FakeComment {
    this.ids += 1;
    const comment: FakeComment = {
      id: String(this.ids), file_key: input.file, parent_id: input.parent, user: input.user, created_at: this.tick(), resolved_at: NO_STRING,
      message: input.message, order_id: input.parent === '' ? String(this.ids) : NO_STRING, reactions: [], client_meta: { x: 10, y: 20 },
    };
    this.comments.push(comment);
    return comment;
  }

  private async answer(request: Request): Promise<Response> {
    if (!Option.getOrElse(Option.fromNullOr(request.headers.get('authorization')), () => '').startsWith('Bearer ') || request.headers.has('x-figma-token')) return error(403, 'Invalid token');
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/v1/me') return Response.json({ ...OWNER, email: 'owner@example.invalid' });
    const route = Option.fromNullOr(/^\/v1\/files\/([^/]+)(\/meta|\/comments(?:\/([^/]+)(\/reactions)?)?)$/.exec(url.pathname));
    const maybeFile = Option.flatMap(route, (r) => Option.flatMap(EffectArray.get(r, 1), Option.fromUndefinedOr)).pipe(Option.map(decodeURIComponent));
    if (Option.isNone(route) || Option.isNone(maybeFile) || !this.names.has(maybeFile.value)) return error(404, 'Not found');
    const file = maybeFile.value;
    const what = Option.getOrElse(Option.flatMap(EffectArray.get(route.value, 2), Option.fromUndefinedOr), () => '');
    const commentId = Option.flatMap(EffectArray.get(route.value, 3), Option.fromUndefinedOr);
    const reactions = Option.flatMap(EffectArray.get(route.value, 4), Option.fromUndefinedOr);
    const ofFile = this.comments.filter((c) => c.file_key === file);
    if (what === '/meta' && request.method === 'GET') return Response.json({ file: { name: this.names.get(file), folder_name: 'Drafts', editorType: 'figma', url: `https://www.figma.com/design/${file}` } });
    if (what === '/comments' && request.method === 'GET') return Response.json({ comments: ofFile.map((c) => structuredClone(c)) });
    if (what === '/comments' && request.method === 'POST') {
      const body = await request.json() as { message?: string; comment_id?: string };
      if (typeof body.message !== 'string' || body.message === '') return badRequest('message is required');
      const maybeParentId = Option.fromUndefinedOr(body.comment_id);
      if (Option.isSome(maybeParentId)) {
        const root = EffectArray.findFirst(ofFile, (c) => c.id === maybeParentId.value);
        if (Option.isNone(root)) return error(404, 'Comment not found');
        if (root.value.parent_id !== '') return badRequest('cannot reply to a reply');
      }
      return Response.json(structuredClone(this.add({ file, parent: Option.getOrElse(maybeParentId, () => ''), message: body.message, user: OWNER })));
    }
    const comment = Option.flatMap(commentId, (id) => EffectArray.findFirst(ofFile, (c) => c.id === id));
    if (Option.isNone(comment)) return error(404, 'Comment not found');
    if (Option.isNone(reactions) && request.method === 'DELETE') {
      if (comment.value.user.id !== OWNER.id) return error(403, 'Only the author may delete a comment');
      this.comments.splice(this.comments.indexOf(comment.value), 1);
      return Response.json({ status: 200, error: false });
    }
    if (Option.isSome(reactions) && request.method === 'POST') {
      const { emoji } = await request.json() as { emoji?: string };
      if (typeof emoji !== 'string' || !/^:[^:\s]+:(?::skin-tone-[2-6]:)?$/.test(emoji)) return badRequest('The specified emoji is not valid');
      comment.value.reactions.push({ user: OWNER, emoji, created_at: this.tick() });
      return Response.json({ status: 200, error: false });
    }
    if (Option.isSome(reactions) && request.method === 'DELETE') {
      const emoji = Option.fromNullOr(url.searchParams.get('emoji'));
      for (let i = comment.value.reactions.length - 1; i >= 0; i -= 1) {
        const reaction = EffectArray.get(comment.value.reactions, i);
        if (Option.exists(reaction, (r) => r.user.id === OWNER.id && Option.exists(emoji, (e) => e === r.emoji))) {
          comment.value.reactions.splice(i, 1);
        }
      }
      return Response.json({ status: 200, error: false });
    }
    return error(404, 'Not found');
  }
}
