/**
 * TICKETS AND THEIR COMMENTS, as the Jira, Linear and GitHub Projects sources all read them: a project lists its tickets with
 * when each last changed, and gives one ticket whole. A ticket is read again when it changed. Each platform says which of a
 * ticket's comments are one discussion (`Comment.thread` and `audience`), whether one is closed, and who left the settling
 * reaction; how one is settled and answered is each source's own.
 */
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { keyOf } from '../key';
import { commandOf, isAgents, isOrder } from '../protocol';
import { latestDone, readSettlement, settleSignals, type SettleFacts } from '../settlement';
import { approvals, readConversation, VERDICT_KIND, type Said } from '../verdicts';
import type { NamedPlace } from '../watching';
import { Refused, ServiceUnavailable, type HistoryWindow, type Listed, type Listing, type ReminderEvent, type SettleSignal, type SourceEvent, type SourceFailure, type ThreadPost, type ThreadSnapshot } from './interface';
import type { TicketSettings } from './ticket-watch';

const noneString = Option.getOrNull(Option.none<string>());
const noneNumber = Option.getOrNull(Option.none<number>());
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const recordGet = <V>(record: Readonly<Record<string, V>>, key: string): Option.Option<V> => Option.fromUndefinedOr(record[key]);
const canTakeRequests = (ticket: Ticket, post: Comment): boolean =>
  Option.match(Option.fromUndefinedOr(ticket.takesRequests), {
    onNone: () => true,
    onSome: (takesRequests) => takesRequests.call(ticket, post),
  });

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
  /** Empty for a comment in the ticket's own conversation, the only one it has: a request after it was settled opens it again. */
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
  /** False for a comment in a discussion resolved on a platform whose resolved discussions take no requests. */
  takesRequests?(comment: Comment): boolean;
}

/** Some of a ticket's comments that are answered and settled as one: the agent is in it, or a request is. */
export interface Discussion<T extends Ticket> {
  readonly id: string;
  readonly member: Member;
  readonly ticket: T;
  /** When comments on the ticket were first watched, in Unix milliseconds. */
  readonly start: number;
  readonly posts: ReadonlyArray<Said<Comment>>;
  readonly original: Comment;
  readonly maybeDone: Option.Option<Comment>;
}

/** A settling reaction, by the platform's own id for the person who left it. */
export interface Check { readonly person: string; readonly created: string }
/** What a platform shows of a discussion that its comments don't say. */
export interface DiscussionState {
  /** It is resolved, or of a kind the platform can't close (`ThreadSnapshot.closed`). */
  readonly closed: boolean;
  /** The platform shows it resolved now (`SettleFacts.resolved`): false for a kind it can't resolve. */
  readonly resolved: boolean;
  /** None where the platform shows programs no reactions. */
  readonly checks: Option.Option<{ readonly emoji: string; readonly original: ReadonlyArray<Check>; readonly done: ReadonlyArray<Check> }>;
}

export interface ITicketPlatform<T extends Ticket> {
  /** Stable namespace for the platform's comment ids, independent of the selected project. */
  readonly namespace: string;
  readonly service: string;
  members(): Effect.fn.Return<Membership, SourceFailure>;
  /** Resolve this member again, refusing missing, moved or inaccessible content. */
  ticket(member: Member, membership: Membership): Effect.fn.Return<T, SourceFailure>;
  /** Each discussion's state now, by its id. Every poll asks, since a reaction or a resolved thread doesn't mark its ticket as changed. */
  states(discussions: ReadonlyArray<Discussion<T>>): Effect.fn.Return<ReadonlyMap<string, DiscussionState>, SourceFailure>;
}

export const denied = (service: string) => new Refused({
  service, status: noneNumber, reason: 'project, account, ticket, comment or audience changed', plain: 'the original comment is no longer available under this watch',
});
export const incomplete = (service: string) => new ServiceUnavailable({
  service, reason: 'incomplete provider response', plain: `${service} did not confirm access to the complete result`,
});

export const PageInfo = Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) });

const Cursor = Schema.fromJsonString(Schema.Struct({
  project: Schema.String, viewer: Schema.String, since: Schema.Finite, at: Schema.Finite, generation: Schema.String,
  members: Schema.Record(Schema.String, Schema.Struct({
    changed: Schema.String, since: Schema.Finite,
    /** The agent is in one of its discussions, or a request is: after a restart it is read again though it didn't change. */
    discussed: Schema.optionalKey(Schema.Literal(true)),
  })),
}));
const Ref = Schema.fromJsonString(Schema.Struct({
  generation: Schema.String, member: Schema.String, comment: Schema.String,
  /** For a request: exactly what was shown with it. None for a discussion, by its first comment. */
  fingerprint: Schema.optionalKey(Schema.String),
}));
type Where = Pick<SourceEvent, 'ref'>;
const memberKey = (m: Member) => JSON.stringify([m.item, m.id, m.scope]);
const at = (comment: Comment) => Date.parse(comment.created);

/** Bind delivery and every later reply to exactly the material originally shown, including earlier comments.
 * Later replies do not invalidate that material. No comment text is kept in the reference or cursor. */
const fingerprintOf = ({ membership, ticket, history }: { readonly membership: Membership; readonly ticket: Ticket; readonly history: ReadonlyArray<Comment> }) =>
  keyOf({ of: JSON.stringify([membership.project, membership.viewer]), id: JSON.stringify([ticket.joinedAt, ticket.title, ticket.description, history]) });

/** Where a comment is, once it is read again: its ticket, and its discussion's comments, oldest first. */
export interface Found<T extends Ticket> { readonly ticket: T; readonly post: Comment; readonly posts: ReadonlyArray<Comment> }

export class TicketComments<T extends Ticket> {
  readonly id: string;
  readonly settings: ReadonlyArray<NamedPlace>;
  /** Each ticket with a discussion, as it was last read, by its member key. */
  private readonly discussed = new Map<string, ReadonlyArray<Discussion<T>>>();

  constructor(private readonly input: { readonly watch: TicketSettings; readonly tag: string; readonly platform: ITicketPlatform<T> }) {
    const { watch } = input;
    this.id = 'project:' + keyOf({ of: watch.link, id: watch.watchId });
    this.settings = [{ id: watch.link, link: watch.link, kind: watch.kind, name: noneString, missing: noneString, entries: [] }];
  }

  *listing(cursor: Option.Option<string>, history?: HistoryWindow): Effect.fn.Return<Listing, SourceFailure> {
    const { watch, platform } = this.input;
    const now = Option.match(Option.fromUndefinedOr(history), {
      onNone: () => Date.now(),
      onSome: (window) => window.now * 1000,
    });
    const previous = Option.flatMap(cursor, Schema.decodeUnknownOption(Cursor));
    if (Option.isSome(cursor) && Option.isNone(previous)) return yield* Effect.fail(incomplete(platform.service));
    const membership = yield* platform.members();
    const { project, viewer, name } = membership;
    if (Option.exists(previous, (before) => before.project !== project || before.viewer !== viewer)) {
      return yield* Effect.fail(denied(platform.service));
    }
    const since = Option.match(previous, {
      onNone: () => now,
      onSome: (before) => (before.generation === watch.generation ? before.since : now),
    });
    const read: Discussion<T>[] = [];
    const members: Record<string, (typeof Cursor)['Type']['members'][string]> = {};
    for (const member of membership.members) {
      const id = memberKey(member);
      const maybeLast = Option.flatMap(previous, (before) => recordGet(before.members, id));
      const initial = Math.max(since, Option.match(maybeLast, { onNone: () => since, onSome: (last) => last.since }));
      // Read a recently changed ticket once more after its timestamp has settled.
      const unchanged = Option.exists(previous, (before) =>
        Option.exists(maybeLast, (last) => last.changed === member.changed) && Date.parse(member.changed) < before.at - 5000);
      const unreadSinceRestart = Option.exists(maybeLast, (last) => last.discussed === true) && !this.discussed.has(id);
      if (Option.isNone(previous) || (unchanged && !unreadSinceRestart)) {
        members[id] = {
          changed: member.changed,
          since: initial,
          ...Option.match(Option.flatMap(maybeLast, (last) => Option.fromUndefinedOr(last.discussed)), {
            onNone: () => ({}),
            onSome: (discussed) => ({ discussed }),
          }),
        };
        continue;
      }
      const before = previous.value;
      const ticket = yield* platform.ticket(member, membership);
      const maybeJoined = Option.orElse(
        Option.fromUndefinedOr(member.joined).pipe(
          Option.filter((value) => value.length > 0),
          Option.map(Date.parse),
        ),
        () => Option.fromUndefinedOr(ticket.joinedAt),
      );
      // An existing ticket that was absent last time needs proof of when it joined.
      // If there is no such record, never replay comments from its time outside the project.
      const start = Math.max(
        initial,
        Option.getOrElse(maybeJoined, () => 0),
        Option.isNone(maybeLast) && Option.getOrElse(maybeJoined, () => Date.parse(member.created)) < before.at ? now : 0,
      );
      if (!Number.isFinite(start)) return yield* Effect.fail(incomplete(platform.service));
      const discussions = this.discussionsOf({ member, ticket, start });
      members[id] = { changed: member.changed, since: start, ...(discussions.length > 0 ? { discussed: true } : {}) };
      if (discussions.length > 0) this.discussed.set(id, discussions);
      else this.discussed.delete(id);
      read.push(...discussions);
    }
    for (const id of this.discussed.keys()) if (Option.isNone(recordGet(members, id))) this.discussed.delete(id);
    const discussions = [...this.discussed.values()].flat();
    const states = yield* platform.states(discussions);
    const settles: SettleSignal[] = [];
    const threads: ThreadSnapshot[] = [];
    const settledAt = new Map<string, number>();
    for (const discussion of discussions) {
      const maybeState = mapGet(states, discussion.id);
      if (Option.isNone(maybeState)) return yield* Effect.fail(incomplete(platform.service));
      const state = maybeState.value;
      const settling = this.settlingOf({ discussion, state });
      settles.push(...settling.signals);
      settledAt.set(discussion.id, settling.lastAt);
      threads.push(this.snapshotOf({ discussion, state }));
    }
    const events = read.flatMap((discussion) =>
      this.eventsOf({ membership, discussion, settledAt: Option.getOrElse(mapGet(settledAt, discussion.id), () => -Infinity) }));
    return { events, settles, threads, notes: [], cursor: JSON.stringify({ project, viewer, since, at: now, generation: watch.generation, members } satisfies (typeof Cursor)['Type']),
      watched: this.settings.map((place) => ({ ...place, name })) };
  }

  acceptsReminder(event: Pick<ReminderEvent, 'ref' | 'target'>) {
    const { watch } = this.input;
    const ref = Schema.decodeUnknownOption(Ref)(event.ref);
    return Option.isSome(ref) && ref.value.generation === watch.generation && event.target.kind === 'project';
  }

  *authorize(event: Pick<SourceEvent, 'ref' | 'target'>): Effect.fn.Return<void, SourceFailure> {
    if (!this.acceptsReminder(event)) return yield* Effect.fail(denied(this.input.platform.service));
    yield* this.current(event);
  }

  /** The comment a reference names, read again. Refused where it is gone, or where it is a request that no longer reads as it was shown. */
  *current(event: Where): Effect.fn.Return<Found<T>, SourceFailure> {
    const { tag, platform } = this.input;
    const { ref, membership, maybeFound } = yield* this.find(event);
    if (Option.isNone(maybeFound)) return yield* Effect.fail(denied(platform.service));
    const { ticket, post, posts } = maybeFound.value;
    const maybeFingerprint = Option.fromUndefinedOr(ref.fingerprint);
    if (Option.isNone(maybeFingerprint)) return maybeFound.value;
    const history = posts.slice(0, posts.indexOf(post) + 1);
    if (!isOrder({ text: post.text, tag }) || !canTakeRequests(ticket, post) ||
      maybeFingerprint.value !== fingerprintOf({ membership, ticket, history })) return yield* Effect.fail(denied(platform.service));
    return maybeFound.value;
  }

  /** The first comment of the discussion a settle signal is for, read again; none where it is gone. */
  *discussionNow(signal: Where): Effect.fn.Return<Option.Option<Found<T>>, SourceFailure> {
    return (yield* this.find(signal)).maybeFound;
  }

  private *find(event: Where): Effect.fn.Return<{ readonly ref: (typeof Ref)['Type']; readonly membership: Membership; readonly maybeFound: Option.Option<Found<T>> }, SourceFailure> {
    const { watch, platform } = this.input;
    const decoded = Schema.decodeUnknownOption(Ref)(event.ref);
    if (Option.isNone(decoded) || decoded.value.generation !== watch.generation) return yield* Effect.fail(denied(platform.service));
    const ref = decoded.value;
    const membership = yield* platform.members();
    const maybeMember = EffectArray.findFirst(membership.members, (m) => memberKey(m) === ref.member);
    if (Option.isNone(maybeMember)) return yield* Effect.fail(denied(platform.service));
    const ticket = yield* platform.ticket(maybeMember.value, membership);
    const maybePost = EffectArray.findFirst(ticket.comments, (c) => c.id === ref.comment);
    return { ref, membership, maybeFound: Option.map(maybePost, (post) => ({
      ticket, post, posts: ticket.comments.filter((c) => c.thread === post.thread && c.audience === post.audience).sort((a, b) => at(a) - at(b)),
    })) };
  }

  /** The ticket's discussions a request or the agent has been in since the ticket was watched. */
  private discussionsOf(input: Pick<Discussion<T>, 'member' | 'ticket' | 'start'>): ReadonlyArray<Discussion<T>> {
    const { member, ticket, start } = input;
    const { watch, tag } = this.input;
    const discussions = new Map<string, Comment[]>();
    for (const comment of ticket.comments) {
      const id = keyOf({ of: this.id, id: JSON.stringify([watch.generation, memberKey(member), comment.thread, comment.audience]) });
      discussions.set(id, [...Option.getOrElse(mapGet(discussions, id), (): ReadonlyArray<Comment> => []), comment]);
    }
    return [...discussions].flatMap(([id, comments]) => {
      const posts = comments.sort((a, b) => at(a) - at(b)).map((post): Said<Comment> => ({
        post, text: post.text, reactions: [],
        role: post.mine && isAgents(post.text) && at(post) >= start ? 'agent'
          : !post.bot && isOrder({ text: post.text, tag }) ? 'order' : 'other',
      }));
      const maybeFirst = EffectArray.head(posts);
      if (Option.isNone(maybeFirst) || !posts.some(({ post, role }) => role !== 'other' && at(post) >= start)) return [];
      return [{ ...input, id, posts, original: maybeFirst.value.post, maybeDone: latestDone(posts) }];
    });
  }

  private refOf(input: { readonly member: Member; readonly comment: Comment; readonly maybeFingerprint: Option.Option<string> }) {
    const { member, comment, maybeFingerprint } = input;
    return JSON.stringify({
      generation: this.input.watch.generation,
      member: memberKey(member),
      comment: comment.id,
      ...Option.match(maybeFingerprint, { onNone: () => ({}), onSome: (fingerprint) => ({ fingerprint }) }),
    } satisfies (typeof Ref)['Type']);
  }

  private keyOf(comment: Comment) {
    return keyOf({ of: this.input.platform.namespace, id: comment.id });
  }

  private targetOf(discussion: Discussion<T>) {
    return { kind: 'project' as const, partition: discussion.id };
  }

  private eventsOf({ membership, discussion, settledAt }: { readonly membership: Membership; readonly discussion: Discussion<T>; readonly settledAt: number }): ReadonlyArray<Listed> {
    const { member, ticket, start } = discussion;
    const posts = discussion.posts.map(({ post }) => post);
    return readConversation({ posts: discussion.posts, tag: this.input.tag }).flatMap((reading): ReadonlyArray<Listed> => {
      if (reading.kind === 'reaction verdict') return [];
      const { post } = reading;
      if (!(at(post) >= start) || !canTakeRequests(ticket, post)) return [];
      const history = posts.slice(0, posts.indexOf(post) + 1);
      const event: SourceEvent = {
        key: this.keyOf(post), post: post.post,
        kind: reading.kind === 'comment' ? post.kind : VERDICT_KIND[reading.verdict],
        target: this.targetOf(discussion),
        ref: this.refOf({ member, comment: post, maybeFingerprint: Option.some(fingerprintOf({ membership, ticket, history })) }),
        title: ticket.title, url: post.url, where: Option.getOrNull(Option.fromUndefinedOr(post.location)),
        text: reading.kind === 'comment' ? post.text : reading.plan.text,
        conversation: [{ author: 'Ticket', text: [ticket.title, ticket.description].join('\n') },
          ...history.map(({ author, text }) => ({ author, text }))],
        opening: Option.getOrNull(post.thread ? Option.none<string>() : Option.some(post.url)),
        acknowledgementLine: noneString,
      };
      return [{ event, before: false, conversation: discussion.id, reopens: post.thread === '' && at(post) > settledAt }];
    });
  }

  /** The signals that settle a discussion now, and when the last of them was given, in Unix milliseconds: -Infinity where none does. */
  private settlingOf({ discussion, state }: { readonly discussion: Discussion<T>; readonly state: DiscussionState }): { readonly signals: ReadonlyArray<SettleSignal>; readonly lastAt: number } {
    const { id, member, original, start } = discussion;
    const { tag } = this.input;
    // Where a request can open the discussion again, a reaction taken back and given again is a new signal.
    const giverOf = ({ person, created }: Check) => (original.thread === '' ? `${person} ${created}` : person);
    const givers = (checks: ReadonlyArray<Check>) => checks.filter((check) => Date.parse(check.created) >= start).map(giverOf);
    const checks = Option.match(state.checks, { onNone: () => [], onSome: ({ original, done }) => [...original, ...done] });
    // A command from before the ticket was watched settles nothing.
    const posts = discussion.posts.map((said) => (at(said.post) < start && Option.contains(Option.fromNullOr(commandOf({ text: said.text, tag })), 'COMPLETE') ? { ...said, role: 'other' as const } : said));
    const facts: SettleFacts<Comment> = {
      posts, tag, original, checks: Option.map(state.checks, ({ emoji, original, done }) => ({ emoji, original: givers(original), done: givers(done) })),
      resolved: state.resolved,
    };
    const givenAt = readSettlement(facts).flatMap(({ post, person }) => Option.match(person, {
      onNone: () => [at(post)], onSome: (giver) => checks.filter((check) => giverOf(check) === giver).map(({ created }) => Date.parse(created)),
    }));
    return {
      lastAt: Math.max(...givenAt),
      signals: settleSignals({
        facts, source: this.id, discussion: id, conversation: id, ref: this.refOf({ member, comment: original, maybeFingerprint: Option.none() }),
        target: this.targetOf(discussion), url: original.url, idOf: (post) => post.id,
      }),
    };
  }

  private snapshotOf({ discussion, state }: { readonly discussion: Discussion<T>; readonly state: DiscussionState }): ThreadSnapshot {
    const { id, member, original, posts } = discussion;
    const approved = new Map(approvals(readConversation({ posts, tag: this.input.tag }))
      .flatMap((reading) => (reading.kind === 'reply verdict' ? [[reading.plan, this.keyOf(reading.post)] as const] : [])));
    return {
      discussion: id, conversation: id, ref: this.refOf({ member, comment: original, maybeFingerprint: Option.none() }), closed: state.closed,
      posts: posts.map(({ post }) => ({
        ...post,
        ...Option.match(mapGet(approved, post), { onNone: () => ({}), onSome: (approvalKey) => ({ approvalKey }) }),
      })),
    };
  }
}
