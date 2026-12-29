/**
 * A FIGMA FILE'S COMMENTS AS ITS REST API GIVES THEM, from Figma's published OpenAPI description
 * (https://github.com/figma/rest-api-spec, `openapi/openapi.yaml`, schemas `Comment`, `Reaction` and `User`): every comment of a
 * file in one answer, each with its reactions. A reply names the comment it answers in `parent_id`, and only a comment that
 * answers none takes replies, so a top-level comment and its replies are one thread. All pure.
 */
import { Schema } from 'effect';

const User = Schema.Struct({ id: Schema.String, handle: Schema.String });

export const Reaction = Schema.Struct({ user: User, emoji: Schema.String, created_at: Schema.String });

export const Comment = Schema.Struct({
  id: Schema.String,
  /** "If present, the id of the comment to which this is the reply." */
  parent_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  user: User,
  created_at: Schema.String,
  /** "If set, the UTC ISO 8601 time the comment was resolved." */
  resolved_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  message: Schema.String,
  reactions: Schema.Array(Reaction),
});
export type Comment = typeof Comment.Type;

/** `GET /v1/files/:key/comments`, which has no pagination: it gives every comment. */
export const Comments = Schema.Struct({ comments: Schema.Array(Comment) });
/** `GET /v1/files/:key/meta`, of which only the file's name is read. */
export const FileMeta = Schema.Struct({ file: Schema.Struct({ name: Schema.String }) });
/** `GET /v1/me`: the account the token is for. */
export const Me = Schema.Struct({ id: Schema.String });
/** What `POST` and `DELETE` of a reaction answer. */
export const Done = Schema.Struct({ status: Schema.Finite, error: Schema.Boolean });

/** A top-level comment and its replies, oldest first. */
export interface CommentThread {
  readonly root: Comment;
  /** The top-level comment first. */
  readonly posts: ReadonlyArray<Comment>;
  readonly resolved: boolean;
}

const oldestFirst = (a: Comment, b: Comment) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id);
const isTopLevel = (c: Comment) => c.parent_id === undefined || c.parent_id === null || c.parent_id === '';

/** Each thread of a file, in the order its top-level comments were left. A reply to no top-level comment there is in none. */
export const threadsOf = (comments: ReadonlyArray<Comment>): ReadonlyArray<CommentThread> => {
  const replies = new Map<string, Comment[]>();
  for (const c of comments) if (!isTopLevel(c)) replies.set(c.parent_id!, [...(replies.get(c.parent_id!) ?? []), c]);
  return comments.filter(isTopLevel).sort(oldestFirst).map((root) => ({
    root, posts: [root, ...(replies.get(root.id) ?? []).sort(oldestFirst)], resolved: typeof root.resolved_at === 'string' && root.resolved_at !== '',
  }));
};

/** 👀, ✅, 👍 and 👎 by the shortcodes Figma takes and gives (`Emoji`, emoji-mart's set 14: an id, or an alias of one). */
export const EYES_SHORTCODE = ':eyes:';
const NATIVE: Readonly<Record<string, string>> = { 'eyes': '👀', 'white_check_mark': '✅', '+1': '👍', 'thumbsup': '👍', '-1': '👎', 'thumbsdown': '👎' };
const SKIN_TONES: Readonly<Record<string, string>> = { 'skin-tone-2': '🏻', 'skin-tone-3': '🏼', 'skin-tone-4': '🏽', 'skin-tone-5': '🏾', 'skin-tone-6': '🏿' };

/** The emoji a shortcode names, its skin tone too, such as 👍🏽 for `:+1::skin-tone-4:`; the shortcode itself for any emoji the watch reads nothing from. */
export const emojiOf = (shortcode: string): string => {
  const match = /^:([^:\s]+):(?::(skin-tone-[2-6]):)?$/.exec(shortcode);
  const native = match === null ? undefined : NATIVE[match[1]!];
  return native === undefined ? shortcode : native + (match![2] === undefined ? '' : SKIN_TONES[match![2]]!);
};
