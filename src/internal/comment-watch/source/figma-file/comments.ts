/**
 * A FIGMA FILE'S COMMENTS AS ITS REST API GIVES THEM, from Figma's published OpenAPI description
 * (https://github.com/figma/rest-api-spec, `openapi/openapi.yaml`, schemas `Comment`, `Reaction` and `User`): every comment of a
 * file in one answer, each with its reactions. A reply names the comment it answers in `parent_id`, and only a comment that
 * answers none takes replies, so a top-level comment and its replies are one thread. All pure.
 */
import { Array as EffectArray, Option, Schema } from 'effect';

const EMPTY_COMMENTS: ReadonlyArray<Comment> = [];
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const recordGet = (record: Readonly<Record<string, string>>, key: string): Option.Option<string> => Option.fromUndefinedOr(record[key]);
const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  EffectArray.get(match, index).pipe(Option.flatMap(Option.fromUndefinedOr));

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
const parentIdOf = (comment: Comment): Option.Option<string> =>
  Option.filter(Option.fromNullishOr(comment.parent_id), (parentId) => parentId.length > 0);
const isResolved = (comment: Comment): boolean =>
  Option.exists(Option.fromNullishOr(comment.resolved_at), (resolvedAt) => resolvedAt.length > 0);

/** Each thread of a file, in the order its top-level comments were left. A reply to no top-level comment there is in none. */
export const threadsOf = (comments: ReadonlyArray<Comment>): ReadonlyArray<CommentThread> => {
  const replies = new Map<string, ReadonlyArray<Comment>>();
  for (const comment of comments) {
    const maybeParent = parentIdOf(comment);
    if (Option.isSome(maybeParent)) {
      const existing = Option.getOrElse(mapGet(replies, maybeParent.value), () => EMPTY_COMMENTS);
      replies.set(maybeParent.value, [...existing, comment]);
    }
  }
  return comments
    .filter((comment) => Option.isNone(parentIdOf(comment)))
    .sort(oldestFirst)
    .map((root) => {
      const threadReplies = [...Option.getOrElse(mapGet(replies, root.id), () => EMPTY_COMMENTS)].sort(oldestFirst);
      return { root, posts: [root, ...threadReplies], resolved: isResolved(root) };
    });
};

/** 👀, ✅, 👍 and 👎 by the shortcodes Figma takes and gives (`Emoji`, emoji-mart's set 14: an id, or an alias of one). */
export const EYES_SHORTCODE = ':eyes:';
const NATIVE: Readonly<Record<string, string>> = { 'eyes': '👀', 'white_check_mark': '✅', '+1': '👍', 'thumbsup': '👍', '-1': '👎', 'thumbsdown': '👎' };
const SKIN_TONES: Readonly<Record<string, string>> = { 'skin-tone-2': '🏻', 'skin-tone-3': '🏼', 'skin-tone-4': '🏽', 'skin-tone-5': '🏾', 'skin-tone-6': '🏿' };

/** The emoji a shortcode names, its skin tone too, such as 👍🏽 for `:+1::skin-tone-4:`; the shortcode itself for any emoji the watch reads nothing from. */
export const emojiOf = (shortcode: string): string =>
  Option.fromNullOr(/^:([^:\s]+):(?::(skin-tone-[2-6]):)?$/.exec(shortcode)).pipe(
    Option.flatMap((match) =>
      captureAt(match, 1).pipe(
        Option.flatMap((code) => recordGet(NATIVE, code)),
        Option.map((native) => {
          const tone = captureAt(match, 2).pipe(
            Option.flatMap((toneKey) => recordGet(SKIN_TONES, toneKey)),
            Option.getOrElse(() => ''),
          );
          return native + tone;
        }),
      ),
    ),
    Option.getOrElse(() => shortcode),
  );
