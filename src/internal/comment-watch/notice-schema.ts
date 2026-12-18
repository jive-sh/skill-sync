import { Schema } from 'effect';

// The Worker consumes this type through HubToDaemon without the daemon's Node and Bun dependencies.
const id = Schema.NonEmptyString;
export const CommentNotice = Schema.Struct({
  type: Schema.Literal('commentEvent'), id: id.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  platform: Schema.Literals(['discord', 'slack', 'github', 'google-doc', 'confluence']),
  tenant: id, resource: id, conversation: id, post: id, bot: Schema.optionalKey(id),
  kind: Schema.Literals(['comment', 'reaction']), fallback: Schema.Boolean, createdAt: Schema.optionalKey(Schema.Finite),
});
export type CommentNotice = typeof CommentNotice.Type;
