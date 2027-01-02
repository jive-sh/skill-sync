/**
 * WHAT THE OPEN PULL REQUESTS SAY NOW: each comment for the agent, each verdict on a plan (`verdicts.ts` decides which), which
 * comments show this account's 👀, and which plans wait. Worked out from what GitHub shows every time, with nothing kept of
 * it, so it is never out of step with what the person sees. Pure.
 *
 * Each pull request's own conversation, its comments and reviews, is one conversation, and each review thread is another.
 * The person and their agents share the account, so its 🤖: posts are the agent's, a post that tags the agent is for it
 * whoever wrote it, and only the account's own reactions are a verdict: anyone else's carries no tag to say it is for the agent.
 * A discussion is settled by anyone (`settlement.ts` decides, from the posts and each 🎉 on the discussion's first post and on
 * the agent's latest **Done**). A review thread is a discussion. In the pull request's own conversation a discussion is the
 * comment the agent answers, found by following each agent post's opening link back to it, with the agent's posts that answer
 * it and each `clanker COMPLETE` that follows one of them.
 */
import { Array as EffectArray, Option } from 'effect';
import { created } from '../../notice';
import { keyOf } from '../../key';
import { acknowledgementLine, commandOf, isAgents, isOrder, isPlan, openingOf } from '../../protocol';
import { latestDone, settleSignals } from '../../settlement';
import { approvals, readConversation, VERDICT_KIND, type Reading, type Said, verdictOfEmoji } from '../../verdicts';
import { feedbackFields, type SettleSignal, type SourceEvent, type ThreadPost, type ThreadSnapshot } from '../interface';
import type { IssueComment, PullRequest, Review, ReviewComment } from './queries';

/** Where an event is, as its replies and reactions are addressed. */
export interface PullRef {
  readonly repository: string;
  readonly pull: number;
  /** The review thread's first comment, by REST id; none for the pull request's own conversation. */
  readonly thread: string | null;
}

/** The emoji each of GitHub's verdict reactions is. */
const EMOJI: Readonly<Record<string, string>> = { THUMBS_UP: '👍', THUMBS_DOWN: '👎' };
/** 🎉, which settles a discussion on GitHub, whose reactions have no ✅. */
const SETTLES = 'HOORAY';

interface ReactionGroup {
  readonly content: string;
  readonly viewerHasReacted: boolean;
}
const EMPTY_GROUPS: ReadonlyArray<ReactionGroup> = [];
const noneString = Option.getOrNull(Option.none<string>());

const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const emojiOf = (content: string): Option.Option<string> => Option.fromUndefinedOr(EMOJI[content]);
const authorLogin = (author: { readonly login: string } | null): Option.Option<string> =>
  Option.map(Option.fromNullOr(author), (a) => a.login);
const reactionGroupsOf = (groups: IssueComment['reactionGroups']): ReadonlyArray<ReactionGroup> =>
  Option.getOrElse(Option.fromNullOr(groups), () => EMPTY_GROUPS);

export interface Conversations {
  /** Each event, with the conversation it is in: a pull request's own, or one of its review threads. */
  readonly events: ReadonlyArray<{ readonly event: SourceEvent; readonly conversation: string }>;
  readonly settles: ReadonlyArray<SettleSignal>;
  /** Each discussion as it is now: all of the pull request's own conversation it holds, or a review thread. */
  readonly threads: ReadonlyArray<ThreadSnapshot>;
  /**
   * Each discussion's Done and first post, whose 🎉 every poll reads, and each review thread, which every poll reads as resolved
   * or not: a reaction doesn't change its pull request's `updatedAt`.
   */
  readonly settling: ReadonlyArray<string>;
  /** Each comment for the agent, and whether it shows this account's 👀. */
  readonly eyes: ReadonlyArray<{ readonly subject: string; readonly key: string; readonly shown: boolean; readonly messageAt: number }>;
  /** Plans with no 👍 or 👎 yet, whose reactions every poll reads. */
  readonly openPlans: ReadonlyArray<string>;
}

const at = (time: string) => Date.parse(time);

/** A post of a conversation, as GitHub gives it. */
interface Entry {
  readonly kind: 'comment' | 'review' | 'line comment';
  readonly id: string;
  readonly post: string;
  readonly url: string;
  readonly body: string;
  readonly time: string;
  readonly createdAt: Option.Option<string>;
  readonly author: Option.Option<string>;
  readonly groups: ReadonlyArray<ReactionGroup>;
  readonly reactions: IssueComment['reactions']['nodes'];
}

/** What a pull request says. `since` is when it was first watched: what was written earlier was there before. */
export const readConversations = (input: {
  readonly pulls: ReadonlyArray<{ readonly pull: PullRequest; readonly since: string }>;
  readonly me: string;
  readonly tag: string;
}): Conversations => {
  const events: Array<{ readonly event: SourceEvent; readonly conversation: string; readonly at: number }> = [];
  const settles: SettleSignal[] = [];
  const threads: ThreadSnapshot[] = [];
  const settling: string[] = [];
  const eyes: Array<Conversations['eyes'][number]> = [];
  const openPlans: string[] = [];
  const isMe = (author: Option.Option<string>) =>
    Option.exists(author, (login) => login.toLowerCase() === input.me.toLowerCase());

  for (const { pull, since } of input.pulls) {
    const repository = pull.repository.nameWithOwner;
    const reviews = pull.reviews.nodes.flatMap((r) => Option.toArray(
      Option.map(Option.fromNullOr(r.submittedAt), (submittedAt) => ({ ...r, submittedAt })),
    ));
    const lines = reviews.flatMap((r) => r.comments.nodes);
    const rootOf = (c: ReviewComment) =>
      String(Option.match(Option.fromNullOr(c.replyTo), { onNone: () => c.fullDatabaseId, onSome: (reply) => reply.fullDatabaseId }));
    /** Each review thread by its first comment. */
    const reviewThreads = new Map(pull.reviewThreads.nodes.flatMap((t) => t.comments.nodes.map((c) => [String(c.fullDatabaseId), t] as const)));
    const common = { target: { kind: 'pull request' as const, url: pull.url }, title: pull.title, conversation: Option.getOrNull(Option.none()) };
    const refOf = (thread: Option.Option<string>) => JSON.stringify({ repository, pull: pull.number, thread: Option.getOrNull(thread) } satisfies PullRef);
    /** The account's own verdict reactions on a post since the pull request was first watched. */
    const verdictReactions = (e: Entry) => e.reactions.flatMap((r) => Option.toArray(
      isMe(authorLogin(r.user)) && at(r.createdAt) >= at(since)
        ? Option.map(emojiOf(r.content), (emoji) => ({ reaction: r, emoji }))
        : Option.none(),
    ));

    const read = (conversation: { readonly entries: ReadonlyArray<Entry>; readonly thread: Option.Option<string>; readonly where: (e: Entry) => Option.Option<string> }) => {
      const { entries, thread, where } = conversation;
      const name = `${repository}#${pull.number}${Option.match(thread, { onNone: () => '', onSome: (t) => `/${t}` })}`;
      // GitHub threads line comments alone: a reply to any other is a comment of its own that links what it answers.
      const opening = (e: Entry): Option.Option<string> => (Option.isNone(thread) ? Option.some(e.url) : Option.none());
      const said: ReadonlyArray<Said<Entry>> = entries.map((e) => ({
        post: e, text: e.body, role: isMe(e.author) && isAgents(e.body) ? 'agent' : isOrder({ text: e.body, tag: input.tag }) ? 'order' : 'other',
        reactions: verdictReactions(e).map(({ emoji }) => ({ emoji, byBot: false })),
      }));
      const readings = readConversation({ posts: said, tag: input.tag });
      const approved = new Map(approvals(readings).map((r) => [r.plan, keyOf({ of: 'github', id: eventOf(r) })] as const));
      const threadPost = (e: Entry): ThreadPost => ({
        post: e.post,
        author: Option.getOrElse(e.author, () => 'a deleted account'),
        text: e.body,
        url: e.url,
        mine: isMe(e.author),
        ...Option.match(mapGet(approved, e), { onNone: () => ({}), onSome: (approvalKey) => ({ approvalKey }) }),
      });
      const maybeReviewThread = Option.flatMap(thread, (t) => mapGet(reviewThreads, t));
      for (const { original, posts } of discussionsOf({ said, thread, readings, isMe, tag: input.tag })) {
        const maybeDone = Option.filter(latestDone(posts), (done) => done !== original);
        const discussion = Option.isNone(thread) ? `${name}/${original.id}` : name;
        // GitHub resolves a review thread alone: a comment in the pull request's own conversation can't be closed.
        if (Option.isNone(thread) || Option.isSome(maybeReviewThread)) {
          threads.push({
            discussion,
            conversation: name,
            ref: refOf(thread),
            posts: posts.map((p) => threadPost(p.post)),
            closed: Option.match(maybeReviewThread, { onNone: () => true, onSome: (rt) => rt.isResolved }),
          });
        }
        settles.push(...settleSignals({
          facts: {
            posts, tag: input.tag, original, checks: Option.some({ emoji: '🎉', original: hoorays(original), done: Option.match(maybeDone, { onNone: () => [], onSome: hoorays }) }),
            resolved: Option.exists(maybeReviewThread, (rt) => rt.isResolved),
          },
          source: 'github', discussion, conversation: name, ref: refOf(thread),
          target: common.target, url: original.url, idOf: (e) => e.id,
        }));
        settling.push(...[original, ...Option.toArray(maybeDone)].filter((e) => e.kind !== 'review').map((e) => e.id));
        if (Option.isSome(maybeReviewThread)) settling.push(maybeReviewThread.value.id);
      }
      for (const reading of readings) {
        if (reading.kind === 'reaction verdict') {
          const { plan, verdict } = reading;
          const id = eventOf(reading);
          const given = verdictReactions(plan)
            .filter(({ emoji }) => Option.contains(Option.fromNullOr(verdictOfEmoji(emoji)), verdict))
            .map(({ reaction }) => at(reaction.createdAt));
          events.push({ conversation: name, at: Math.max(...given), event: {
            ...common, key: keyOf({ of: 'github', id }), kind: VERDICT_KIND[verdict], post: `verdict:${id}`, ref: refOf(thread), url: plan.url, text: plan.body,
            where: Option.getOrNull(where(plan)),
            opening: Option.getOrNull(opening(plan)),
            acknowledgementLine: Option.getOrNull(verdict === 'approved' ? Option.some(acknowledgementLine(id)) : Option.none()),
          } });
          continue;
        }
        const { post } = reading;
        if (at(post.time) < at(since)) continue;
        if (reading.kind === 'reply verdict') {
          events.push({ conversation: name, at: at(post.time), event: {
            ...common, key: keyOf({ of: 'github', id: eventOf(reading) }), kind: VERDICT_KIND[reading.verdict], post: post.post, ref: refOf(thread), url: post.url, text: reading.plan.body,
            where: Option.getOrNull(where(post)),
            opening: Option.getOrNull(opening(post)),
            acknowledgementLine: Option.getOrNull(reading.verdict === 'approved' ? Option.some(acknowledgementLine(post.id)) : Option.none()),
          } });
          continue;
        }
        events.push({ conversation: name, at: at(post.time), event: {
          ...common, key: keyOf({ of: 'github', id: eventOf(reading) }), kind: post.kind, post: post.post, ref: refOf(thread), url: post.url, text: post.body,
          where: Option.getOrNull(where(post)),
          opening: Option.getOrNull(opening(post)),
          acknowledgementLine: noneString,
          ...feedbackFields({ words: post.body, tag: input.tag, pendingPlan: Option.map(reading.pendingPlan, (plan) => plan.body) }),
        } });
        const messageTime = post.kind === 'review' ? Option.getOrUndefined(post.createdAt) : post.time;
        eyes.push({ subject: post.id, messageAt: created(messageTime), key: keyOf({ of: 'github', id: eventOf(reading) }), shown: post.groups.some((g) => g.content === 'EYES' && g.viewerHasReacted) });
      }
      // Every plan of the account's without a verdict of its own yet is read again each poll, for one given later.
      for (const e of entries) {
        if (isMe(e.author) && isPlan(e.body) && !e.reactions.some((r) => isMe(authorLogin(r.user)) && Option.isSome(emojiOf(r.content))) && at(e.time) >= at(since)) openPlans.push(e.id);
      }
    };

    const comment = (c: IssueComment): Entry => ({ kind: 'comment', id: c.id, post: `conversation:${c.fullDatabaseId}`, url: c.url, body: c.body, time: c.createdAt, createdAt: Option.none(), author: authorLogin(c.author), groups: reactionGroupsOf(c.reactionGroups), reactions: c.reactions.nodes });
    const review = (r: Review & { readonly submittedAt: string }): Entry => ({ kind: 'review', id: r.id, post: `review:${r.id}`, url: r.url, body: r.body, time: r.submittedAt, createdAt: Option.fromUndefinedOr(r.createdAt), author: authorLogin(r.author), groups: reactionGroupsOf(r.reactionGroups), reactions: [] });
    const line = (c: ReviewComment): Entry => ({ kind: 'line comment', id: c.id, post: `line:${c.fullDatabaseId}`, url: c.url, body: c.body, time: c.createdAt, createdAt: Option.none(), author: authorLogin(c.author), groups: reactionGroupsOf(c.reactionGroups), reactions: c.reactions.nodes });
    const byTime = (a: Entry, b: Entry) => at(a.time) - at(b.time);

    read({ entries: [...pull.comments.nodes.map(comment), ...reviews.map(review)].sort(byTime), thread: Option.none(), where: () => Option.none() });
    const whereOf = new Map(lines.map((c) => {
      const maybeNumber = Option.orElse(Option.fromNullOr(c.line), () => Option.fromNullOr(c.originalLine));
      return [c.id, `${c.path}${Option.match(maybeNumber, { onNone: () => '', onSome: (number) => ` line ${number}` })}`] as const;
    }));
    for (const root of new Set(lines.map(rootOf))) {
      read({ entries: lines.filter((c) => rootOf(c) === root).map(line).sort(byTime), thread: Option.some(root), where: (e) => mapGet(whereOf, e.id) });
    }
  }
  return { events: events.sort((a, b) => a.at - b.at).map(({ event, conversation }) => ({ event, conversation })), settles, threads, settling, eyes, openPlans };
};

/** What a reading is known by: the post it is, or for a reaction, the plan and its verdict, which stay the same where it is taken back and given again. */
const eventOf = (reading: Reading<Entry>): string => (reading.kind === 'reaction verdict' ? `${reading.plan.id}/${reading.verdict}` : reading.post.id);

/** Who left a 🎉 on a post, by login, or by the reaction where its account is deleted. */
const hoorays = (e: Entry): ReadonlyArray<string> =>
  e.reactions
    .filter((r) => r.content === SETTLES)
    .map((r) => Option.match(authorLogin(r.user), { onNone: () => r.id, onSome: (login) => login.toLowerCase() }));

/**
 * The discussions of a conversation, each with the post that started it and its posts, oldest first. A review thread is one.
 * In a pull request's own conversation each post belongs to the comment it answers (`firstOf`), and a `clanker COMPLETE` to the
 * discussion of the agent's post before it; a discussion counts where it started with a comment for the agent or the agent is
 * in it. Pure.
 */
const discussionsOf = (input: {
  readonly said: ReadonlyArray<Said<Entry>>; readonly thread: Option.Option<string>; readonly readings: ReadonlyArray<Reading<Entry>>;
  readonly isMe: (author: Entry['author']) => boolean; readonly tag: string;
}): ReadonlyArray<{ readonly original: Entry; readonly posts: ReadonlyArray<Said<Entry>> }> => {
  const { said, thread, readings, isMe, tag } = input;
  const maybeFirst = EffectArray.head(said);
  if (Option.isNone(maybeFirst)) return [];
  if (Option.isSome(thread)) return [{ original: maybeFirst.value.post, posts: said }];
  const entries = said.map((s) => s.post);
  const discussions = new Map<Entry, Array<Said<Entry>>>();
  let maybeLastAgents: Option.Option<Entry> = Option.none();
  for (const s of said) {
    const complete = s.role !== 'agent' && Option.contains(Option.fromNullOr(commandOf({ text: s.text, tag })), 'COMPLETE');
    const from = complete ? Option.getOrElse(maybeLastAgents, () => s.post) : s.post;
    const original = firstOf({ from, entries, readings, isMe });
    const existing = Option.getOrElse(mapGet(discussions, original), (): ReadonlyArray<Said<Entry>> => []);
    discussions.set(original, [...existing, s]);
    if (s.role === 'agent') maybeLastAgents = Option.some(s.post);
  }
  return [...discussions].filter(([original, posts]) => posts.some((p) => p.role === 'agent' || (p.post === original && p.role === 'order')))
    .map(([original, posts]) => ({ original, posts }));
};

/**
 * The comment a post in a pull request's own conversation answers: each agent post opens with the link to what it answers,
 * and a reply that approves a plan answers that plan, back to a post that answers nothing. Pure.
 */
const firstOf = (input: {
  readonly from: Entry; readonly entries: ReadonlyArray<Entry>; readonly readings: ReadonlyArray<Reading<Entry>>;
  readonly isMe: (author: Entry['author']) => boolean;
}): Entry => {
  const byUrl = new Map(input.entries.map((e) => [e.url, e] as const));
  const planOf = new Map(input.readings.flatMap((r) => (r.kind === 'reply verdict' ? [[r.post, r.plan] as const] : [])));
  const seen = new Set<Entry>();
  for (let post = input.from; ;) {
    seen.add(post);
    const maybeNext = input.isMe(post.author) && isAgents(post.body)
      ? Option.flatMap(Option.fromNullOr(openingOf(post.body)), (url) => mapGet(byUrl, url))
      : mapGet(planOf, post);
    if (Option.isNone(maybeNext) || seen.has(maybeNext.value)) return post;
    post = maybeNext.value;
  }
};

/** The same pull request with what is newly known of one of its posts or review threads. */
export const updated = (pull: PullRequest, id: string, known: { readonly reactions?: IssueComment['reactions']; readonly isResolved?: boolean; readonly eyes?: boolean }): PullRequest => {
  const maybeEyes = Option.fromUndefinedOr(known.eyes);
  const maybeReactions = Option.fromUndefinedOr(known.reactions);
  const maybeResolved = Option.fromUndefinedOr(known.isResolved);
  const groups = (g: IssueComment['reactionGroups']): IssueComment['reactionGroups'] =>
    Option.match(maybeEyes, {
      onNone: () => g,
      onSome: (eyes) => [...reactionGroupsOf(g).filter((x) => x.content !== 'EYES'), { content: 'EYES', viewerHasReacted: eyes }],
    });
  const post = <P extends IssueComment | ReviewComment>(c: P): P =>
    (c.id !== id ? c : { ...c, reactions: Option.getOrElse(maybeReactions, () => c.reactions), reactionGroups: groups(c.reactionGroups) });
  return {
    ...pull,
    comments: { ...pull.comments, nodes: pull.comments.nodes.map(post) },
    reviews: { ...pull.reviews, nodes: pull.reviews.nodes.map((r) => ({ ...r, reactionGroups: r.id === id ? groups(r.reactionGroups) : r.reactionGroups, comments: { ...r.comments, nodes: r.comments.nodes.map(post) } })) },
    reviewThreads: { ...pull.reviewThreads, nodes: pull.reviewThreads.nodes.map((t) => (t.id !== id ? t : { ...t, isResolved: Option.getOrElse(maybeResolved, () => t.isResolved) })) },
  };
};
