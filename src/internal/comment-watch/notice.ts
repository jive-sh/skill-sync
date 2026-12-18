import { Schema } from 'effect';
import type { ICommentSource } from './source/interface';

const id = Schema.NonEmptyString;
export const CommentNotice = Schema.Struct({
  type: Schema.Literal('commentEvent'), id: id.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  platform: Schema.Literals(['discord', 'slack', 'github', 'google-doc', 'confluence']),
  tenant: id, resource: id, conversation: id, post: id, bot: Schema.optionalKey(id),
  kind: Schema.Literals(['comment', 'reaction']), fallback: Schema.Boolean, createdAt: Schema.optionalKey(Schema.Finite),
});
export type CommentNotice = typeof CommentNotice.Type;

export const watches = (source: ICommentSource, event: CommentNotice) => {
  if (event.platform === 'confluence') return source.id === 'confluence:' + event.tenant &&
    source.settings.some(p => p.entries.some(e => e.id === event.resource));
  if (event.platform === 'google-doc') return source.id === 'google-doc:' + event.resource;
  if (event.platform !== source.id) return false;
  return source.settings.some(p => p.id === (event.platform === 'github' ? event.resource.toLowerCase() : event.resource));
};

/** A notice is a hint. Only a source can validate a message with its own provider and watch cursor. */
export interface Pickup {
  readonly notice: CommentNotice;
  readonly eligible: (key: string, post: string) => boolean;
  readonly seen: (key: string, messageAt: number) => void;
}

export const created = (value?: string | null) => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) / 1000 : NaN;
