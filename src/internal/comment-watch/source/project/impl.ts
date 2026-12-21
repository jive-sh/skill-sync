import { Effect, Option, Schema } from 'effect';
import { unavailableImages, unsupported, type ImageProvider, type UploadedImage } from '../../images';
import { keyOf } from '../../key';
import { isAgents, isOrder } from '../../protocol';
import { readConversation, VERDICT_KIND, type Said } from '../../verdicts';
import type { NamedPlace } from '../../watching';
import type { ICommentSource, Listing, ReminderEvent, SourceEvent, SourceFailure, ThreadPost } from '../interface';
import { keptOpen } from '../kept-open';
import { untitled } from '../untitled';
import { denied, incomplete, type Comment, type Member, type Membership, type Project, type Ticket } from './interface';
import type { ProjectSettings } from './settings';

const Cursor = Schema.fromJsonString(Schema.Struct({
  project: Schema.String, viewer: Schema.String, since: Schema.Finite, at: Schema.Finite, generation: Schema.String,
  members: Schema.Record(Schema.String, Schema.Struct({ changed: Schema.String, since: Schema.Finite })),
}));
const Ref = Schema.fromJsonString(Schema.Struct({
  generation: Schema.String, member: Schema.String, comment: Schema.String, fingerprint: Schema.String,
}));
type Where = Pick<SourceEvent, 'ref'>;
const refused = () => denied('Project watch');
const sameDiscussion = (a: Comment, b: Comment) => a.thread === b.thread && a.audience === b.audience;
const memberKey = (m: Member) => JSON.stringify([m.item, m.id, m.scope]);

/** Bind delivery and every later reply to exactly the material originally shown, including earlier comments.
 * Later replies do not invalidate that material. No comment text is kept in the reference or cursor. */
const reference = (generation: string, membership: Membership, member: Member, ticket: Ticket, comment: Comment, history: ReadonlyArray<Comment>) => JSON.stringify({
  generation, member: memberKey(member), comment: comment.id,
  fingerprint: keyOf({ of: JSON.stringify([membership.project, membership.viewer]), id: JSON.stringify([ticket.joinedAt, ticket.title, ticket.description, history]) }),
});

export class ProjectSource implements ICommentSource {
  readonly id: string;
  readonly settings: ReadonlyArray<NamedPlace>;
  get replyFormat() { return this.provider.replyFormat ?? 'markdown'; }
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  readonly settle = keptOpen.settle;
  constructor(private readonly watch: ProjectSettings, private readonly tag: string, private readonly provider: Project) {
    this.id = 'project:' + keyOf({ of: watch.link, id: watch.watchId });
    this.settings = [{
      id: watch.link, link: watch.link, kind: 'project', name: null, missing: null,
      entries: [{ id: watch.project, name: watch.project, link: watch.link, missing: null, pulls: null, coveredBy: null }],
    }];
  }

  *newSince(cursor: Option.Option<string>, _unanswered?: unknown, history?: { readonly now: number }): Effect.fn.Return<Listing, SourceFailure> {
    const now = history ? history.now * 1000 : Date.now();
    const previous = Option.flatMap(cursor, Schema.decodeUnknownOption(Cursor));
    if (Option.isSome(cursor) && Option.isNone(previous)) return yield* Effect.fail(incomplete('Project watch'));
    const membership = yield* this.provider.members();
    const { project, viewer, name } = membership;
    const before = Option.getOrUndefined(previous);
    if (before && (before.project !== project || before.viewer !== viewer)) return yield* Effect.fail(refused());
    const since = before?.generation === this.watch.generation ? before.since : now;
    const events: Array<Listing['events'][number]> = [];
    const members: Record<string, { changed: string; since: number }> = {};
    for (const member of membership.members) {
      const id = memberKey(member);
      const last = before?.members[id];
      const initial = Math.max(since, last?.since ?? since);
      members[id] = { changed: member.changed, since: initial };
      // Read a recently changed ticket once more after its timestamp has settled.
      if (!before || (last && last.changed === member.changed && Date.parse(member.changed) < before.at - 5000)) continue;
      const ticket = yield* this.provider.ticket(member, membership);
      const joined = member.joined ? Date.parse(member.joined) : ticket.joinedAt;
      // An existing ticket that was absent last time needs proof of when it joined.
      // If there is no such record, never replay comments from its time outside the project.
      const start = Math.max(initial, joined ?? 0, !last && (joined ?? Date.parse(member.created)) < before.at ? now : 0);
      if (!Number.isFinite(start)) return yield* Effect.fail(incomplete('Project watch'));
      members[id] = { changed: member.changed, since: start };
      const discussions = new Map<string, Comment[]>();
      for (const comment of ticket.comments) {
        const discussion = keyOf({ of: this.id, id: JSON.stringify([this.watch.generation, id, comment.thread, comment.audience]) });
        const posts = discussions.get(discussion) ?? [];
        posts.push(comment);
        discussions.set(discussion, posts);
      }
      for (const [conversation, posts] of discussions) {
        posts.sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
        const said: Said<Comment>[] = posts.map((post) => ({
          post, text: post.text, reactions: [],
          role: post.mine && isAgents(post.text) && Date.parse(post.created) >= start ? 'agent'
            : !post.bot && isOrder({ text: post.text, tag: this.tag }) ? 'order' : 'other',
        }));
        for (const reading of readConversation({ posts: said, tag: this.tag })) {
          if (reading.kind === 'reaction verdict') continue;
          const { post } = reading;
          if (!(Date.parse(post.created) >= start)) continue;
          const history = posts.slice(0, posts.indexOf(post) + 1);
          const event: SourceEvent = {
            key: keyOf({ of: this.provider.namespace, id: post.id }), post: post.post,
            kind: reading.kind === 'comment' ? post.kind : VERDICT_KIND[reading.verdict],
            target: { kind: 'project', id: this.watch.project, partition: conversation },
            ref: reference(this.watch.generation, membership, member, ticket, post, history),
            title: ticket.title, url: post.url, where: post.location ?? null,
            text: reading.kind === 'comment' ? post.text : reading.plan.text,
            conversation: [{ author: 'Ticket', text: [ticket.title, ticket.description].join('\n') },
              ...history.map(({ author, text }) => ({ author, text }))],
            opening: post.thread ? null : post.url, acknowledgementLine: null,
          };
          events.push({ event, before: false, conversation });
        }
      }
    }
    return { events, settles: [], notes: [], cursor: JSON.stringify({ project, viewer, since, at: now, generation: this.watch.generation, members }),
      watched: this.settings.map((place) => ({ ...place, name })) };
  }

  acceptsReminder(event: Pick<ReminderEvent, 'ref' | 'target'>) {
    const ref = Schema.decodeUnknownOption(Ref)(event.ref);
    return Option.isSome(ref) && ref.value.generation === this.watch.generation &&
      event.target.kind === 'project' && event.target.id === this.watch.project;
  }

  *authorize(event: Pick<SourceEvent, 'ref' | 'target'>): Effect.fn.Return<void, SourceFailure> {
    if (!this.acceptsReminder(event)) return yield* Effect.fail(refused());
    yield* this.current(event);
  }

  private *current(event: Where): Effect.fn.Return<{ ticket: Ticket; post: Comment; posts: Comment[] }, SourceFailure> {
    const decoded = Schema.decodeUnknownOption(Ref)(event.ref);
    if (Option.isNone(decoded) || decoded.value.generation !== this.watch.generation) return yield* Effect.fail(refused());
    const membership = yield* this.provider.members();
    const member = membership.members.find((m) => memberKey(m) === decoded.value.member);
    if (!member) return yield* Effect.fail(refused());
    const ticket = yield* this.provider.ticket(member, membership);
    const post = ticket.comments.find((c) => c.id === decoded.value.comment);
    if (!post || !isOrder({ text: post.text, tag: this.tag })) return yield* Effect.fail(refused());
    const posts = ticket.comments.filter((c) => sameDiscussion(c, post)).sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
    const history = posts.slice(0, posts.indexOf(post) + 1);
    if (event.ref !== reference(this.watch.generation, membership, member, ticket, post, history)) return yield* Effect.fail(refused());
    return { ticket, post, posts };
  }

  *thread(event: Where): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    return (yield* this.current(event)).posts;
  }

  *images(event: Where): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ticket, post } = yield* this.current(event);
    if (!ticket.images) return yield* Effect.fail(unavailableImages(unsupported));
    return yield* ticket.images(post);
  }

  *reply(event: Where, text: string, images?: ReadonlyArray<UploadedImage>): Effect.fn.Return<ThreadPost, SourceFailure> {
    const { ticket, post } = yield* this.current(event);
    return yield* ticket.post(post, text, images);
  }

  *showReceived() { return { changed: 0, failed: [] }; }
  *removeNotices() { return { removed: 0, failed: [] }; }
}
