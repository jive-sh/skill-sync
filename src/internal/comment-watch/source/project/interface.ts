import type { ImageProvider, UploadedImage } from '../../images';
import { Schema, type Effect } from 'effect';
import { Refused, ServiceUnavailable, type SourceFailure, type ThreadPost } from '../interface';

export const Member = Schema.Struct({
  id: Schema.NonEmptyString, item: Schema.NonEmptyString, scope: Schema.NonEmptyString,
  changed: Schema.String, created: Schema.String, joined: Schema.optionalKey(Schema.String),
});
export type Member = typeof Member.Type;

export interface Membership {
  readonly project: string;
  readonly viewer: string;
  readonly name: string;
  readonly members: ReadonlyArray<Member>;
}

export interface Comment extends ThreadPost {
  readonly id: string;
  readonly created: string;
  readonly kind: 'comment' | 'line comment' | 'review';
  readonly thread: string;
  readonly audience: string;
  readonly location?: string;
  readonly bot?: boolean;
}

export interface Ticket {
  /** Latest move into the watched project, where the provider records it. */
  readonly joinedAt?: number;
  readonly title: string;
  readonly description: string;
  readonly comments: ReadonlyArray<Comment>;
  /** Bound to this read's ticket and the source comment's own audience. */
  images?(comment: Comment): Effect.fn.Return<ImageProvider, SourceFailure>;
  post(comment: Comment, text: string, images?: ReadonlyArray<UploadedImage>): Effect.fn.Return<ThreadPost, SourceFailure>;
}

export interface Project {
  readonly replyFormat?: 'plain' | 'markdown';
  /** Stable namespace for a provider's comment IDs, independent of the selected project. */
  readonly namespace: string;
  members(): Effect.fn.Return<Membership, SourceFailure>;
  /** Resolve this member again, refusing missing, moved or inaccessible content. */
  ticket(member: Member, membership: Membership): Effect.fn.Return<Ticket, SourceFailure>;
}

export const denied = (service: string) => new Refused({
  service, status: null, reason: 'project, account, ticket, comment or audience changed', plain: 'the original comment is no longer available under this watch',
});
export const incomplete = (service: string) => new ServiceUnavailable({
  service, reason: 'incomplete provider response', plain: `${service} did not confirm access to the complete result`,
});

export const PageInfo = Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) });
