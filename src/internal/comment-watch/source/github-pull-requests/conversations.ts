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
import { Option } from 'effect';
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
  readonly createdAt?: string | undefined;
  readonly author: IssueComment['author'];
  readonly groups: IssueComment['reactionGroups'];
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
  const isMe = (author: { readonly login: string } | null) => author?.login.toLowerCase() === input.me.toLowerCase();

  for (const { pull, since } of input.pulls) {
    const repository = pull.repository.nameWithOwner;
    const reviews = pull.reviews.nodes.filter((r): r is Review & { readonly submittedAt: string } => r.submittedAt !== null);
    const lines = reviews.flatMap((r) => r.comments.nodes);
    const rootOf = (c: ReviewComment) => String(c.replyTo?.fullDatabaseId ?? c.fullDatabaseId);
    /** Each review thread by its first comment. */
    const reviewThreads = new Map(pull.reviewThreads.nodes.flatMap((t) => t.comments.nodes.map((c) => [String(c.fullDatabaseId), t] as const)));
    const common = { target: { kind: 'pull request' as const, url: pull.url }, title: pull.title, conversation: null };
    const refOf = (thread: string | null) => JSON.stringify({ repository, pull: pull.number, thread } satisfies PullRef);
    /** The account's own verdict reactions on a post since the pull request was first watched. */
    const verdictReactions = (e: Entry) => e.reactions.filter((r) => isMe(r.user) && EMOJI[r.content] !== undefined && at(r.createdAt) >= at(since));

    const read = (conversation: { readonly entries: ReadonlyArray<Entry>; readonly thread: string | null; readonly where: (e: Entry) => string | null }) => {
      const { entries, thread, where } = conversation;
      const name = `${repository}#${pull.number}${thread === null ? '' : `/${thread}`}`;
      // GitHub threads line comments alone: a reply to any other is a comment of its own that links what it answers.
      const opening = (e: Entry) => (thread === null ? e.url : null);
      const said: ReadonlyArray<Said<Entry>> = entries.map((e) => ({
        post: e, text: e.body, role: isMe(e.author) && isAgents(e.body) ? 'agent' : isOrder({ text: e.body, tag: input.tag }) ? 'order' : 'other',
        reactions: verdictReactions(e).map((r) => ({ emoji: EMOJI[r.content]!, byBot: false })),
      }));
      const readings = readConversation({ posts: said, tag: input.tag });
      const approved = new Map(approvals(readings).map((r) => [r.plan, keyOf({ of: 'github', id: eventOf(r) })] as const));
      const threadPost = (e: Entry): ThreadPost => {
        const approvalKey = approved.get(e);
        return { post: e.post, author: e.author?.login ?? 'a deleted account', text: e.body, url: e.url, mine: isMe(e.author), ...(approvalKey === undefined ? {} : { approvalKey }) };
      };
      const reviewThread = thread === null ? undefined : reviewThreads.get(thread);
      for (const { original, posts } of discussionsOf({ said, thread, readings, isMe, tag: input.tag })) {
        const maybeDone = Option.filter(latestDone(posts), (done) => done !== original);
        const discussion = thread === null ? `${name}/${original.id}` : name;
        // GitHub resolves a review thread alone: a comment in the pull request's own conversation can't be closed.
        if (thread === null || reviewThread !== undefined) {
          threads.push({ discussion, conversation: name, ref: refOf(thread), posts: posts.map((p) => threadPost(p.post)), closed: reviewThread?.isResolved ?? true });
        }
        settles.push(...settleSignals({
          facts: {
            posts, tag: input.tag, original, checks: Option.some({ emoji: '🎉', original: hoorays(original), done: Option.match(maybeDone, { onNone: () => [], onSome: hoorays }) }),
            resolved: reviewThread?.isResolved === true,
          },
          source: 'github', discussion, conversation: name, ref: refOf(thread),
          target: common.target, url: original.url, idOf: (e) => e.id,
        }));
        settling.push(...[original, ...Option.toArray(maybeDone)].filter((e) => e.kind !== 'review').map((e) => e.id));
        if (reviewThread !== undefined) settling.push(reviewThread.id);
      }
      for (const reading of readings) {
        if (reading.kind === 'reaction verdict') {
          const { plan, verdict } = reading;
          const id = eventOf(reading);
          const given = verdictReactions(plan).filter((r) => verdictOfEmoji(EMOJI[r.content]!) === verdict).map((r) => at(r.createdAt));
          events.push({ conversation: name, at: Math.max(...given), event: {
            ...common, key: keyOf({ of: 'github', id }), kind: VERDICT_KIND[verdict], post: `verdict:${id}`, ref: refOf(thread), url: plan.url, text: plan.body, where: where(plan),
            opening: opening(plan), acknowledgementLine: verdict === 'approved' ? acknowledgementLine(id) : null,
          } });
          continue;
        }
        const { post } = reading;
        if (at(post.time) < at(since)) continue;
        if (reading.kind === 'reply verdict') {
          events.push({ conversation: name, at: at(post.time), event: {
            ...common, key: keyOf({ of: 'github', id: eventOf(reading) }), kind: VERDICT_KIND[reading.verdict], post: post.post, ref: refOf(thread), url: post.url, text: reading.plan.body, where: where(post),
            opening: opening(post), acknowledgementLine: reading.verdict === 'approved' ? acknowledgementLine(post.id) : null,
          } });
          continue;
        }
        events.push({ conversation: name, at: at(post.time), event: {
          ...common, key: keyOf({ of: 'github', id: eventOf(reading) }), kind: post.kind, post: post.post, ref: refOf(thread), url: post.url, text: post.body, where: where(post),
          opening: opening(post), acknowledgementLine: null,
          ...feedbackFields({ words: post.body, tag: input.tag, pendingPlan: Option.map(reading.pendingPlan, (plan) => plan.body) }),
        } });
        eyes.push({ subject: post.id, messageAt: created(post.kind === 'review' ? post.createdAt : post.time), key: keyOf({ of: 'github', id: eventOf(reading) }), shown: (post.groups ?? []).some((g) => g.content === 'EYES' && g.viewerHasReacted) });
      }
      // Every plan of the account's without a verdict of its own yet is read again each poll, for one given later.
      for (const e of entries) {
        if (isMe(e.author) && isPlan(e.body) && !e.reactions.some((r) => isMe(r.user) && EMOJI[r.content] !== undefined) && at(e.time) >= at(since)) openPlans.push(e.id);
      }
    };

    const comment = (c: IssueComment): Entry => ({ kind: 'comment', id: c.id, post: `conversation:${c.fullDatabaseId}`, url: c.url, body: c.body, time: c.createdAt, author: c.author, groups: c.reactionGroups, reactions: c.reactions.nodes });
    const review = (r: Review & { readonly submittedAt: string }): Entry => ({ kind: 'review', id: r.id, post: `review:${r.id}`, url: r.url, body: r.body, time: r.submittedAt, createdAt: r.createdAt, author: r.author, groups: r.reactionGroups, reactions: [] });
    const line = (c: ReviewComment): Entry => ({ kind: 'line comment', id: c.id, post: `line:${c.fullDatabaseId}`, url: c.url, body: c.body, time: c.createdAt, author: c.author, groups: c.reactionGroups, reactions: c.reactions.nodes });
    const byTime = (a: Entry, b: Entry) => at(a.time) - at(b.time);

    read({ entries: [...pull.comments.nodes.map(comment), ...reviews.map(review)].sort(byTime), thread: null, where: () => null });
    const whereOf = new Map(lines.map((c) => {
      const number = c.line ?? c.originalLine;
      return [c.id, `${c.path}${number === null ? '' : ` line ${number}`}`] as const;
    }));
    for (const root of new Set(lines.map(rootOf))) {
      read({ entries: lines.filter((c) => rootOf(c) === root).map(line).sort(byTime), thread: root, where: (e) => whereOf.get(e.id) ?? null });
    }
  }
  return { events: events.sort((a, b) => a.at - b.at).map(({ event, conversation }) => ({ event, conversation })), settles, threads, settling, eyes, openPlans };
};

/** What a reading is known by: the post it is, or for a reaction, the plan and its verdict, which stay the same where it is taken back and given again. */
const eventOf = (reading: Reading<Entry>): string => (reading.kind === 'reaction verdict' ? `${reading.plan.id}/${reading.verdict}` : reading.post.id);

/** Who left a 🎉 on a post, by login, or by the reaction where its account is deleted. */
const hoorays = (e: Entry): ReadonlyArray<string> => e.reactions.filter((r) => r.content === SETTLES).map((r) => r.user?.login.toLowerCase() ?? r.id);

/**
 * The discussions of a conversation, each with the post that started it and its posts, oldest first. A review thread is one.
 * In a pull request's own conversation each post belongs to the comment it answers (`firstOf`), and a `clanker COMPLETE` to the
 * discussion of the agent's post before it; a discussion counts where it started with a comment for the agent or the agent is
 * in it. Pure.
 */
const discussionsOf = (input: {
  readonly said: ReadonlyArray<Said<Entry>>; readonly thread: string | null; readonly readings: ReadonlyArray<Reading<Entry>>;
  readonly isMe: (author: Entry['author']) => boolean; readonly tag: string;
}): ReadonlyArray<{ readonly original: Entry; readonly posts: ReadonlyArray<Said<Entry>> }> => {
  const { said, thread, readings, isMe, tag } = input;
  if (said.length === 0) return [];
  if (thread !== null) return [{ original: said[0]!.post, posts: said }];
  const entries = said.map((s) => s.post);
  const discussions = new Map<Entry, Array<Said<Entry>>>();
  let lastAgents: Entry | undefined;
  for (const s of said) {
    const complete = s.role !== 'agent' && commandOf({ text: s.text, tag }) === 'COMPLETE';
    const original = firstOf({ from: complete && lastAgents !== undefined ? lastAgents : s.post, entries, readings, isMe });
    discussions.set(original, [...discussions.get(original) ?? [], s]);
    if (s.role === 'agent') lastAgents = s.post;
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
    const next = input.isMe(post.author) && isAgents(post.body) ? byUrl.get(openingOf(post.body) ?? '') : planOf.get(post);
    if (next === undefined || seen.has(next)) return post;
    post = next;
  }
};

/** The same pull request with what is newly known of one of its posts or review threads. */
export const updated = (pull: PullRequest, id: string, known: { readonly reactions?: IssueComment['reactions'] | undefined; readonly isResolved?: boolean | undefined; readonly eyes?: boolean }): PullRequest => {
  const groups = (g: IssueComment['reactionGroups']) => (known.eyes === undefined ? g : [...(g ?? []).filter((x) => x.content !== 'EYES'), { content: 'EYES', viewerHasReacted: known.eyes }]);
  const post = <P extends IssueComment | ReviewComment>(c: P): P => (c.id !== id ? c : { ...c, reactions: known.reactions ?? c.reactions, reactionGroups: groups(c.reactionGroups) });
  return {
    ...pull,
    comments: { ...pull.comments, nodes: pull.comments.nodes.map(post) },
    reviews: { ...pull.reviews, nodes: pull.reviews.nodes.map((r) => ({ ...r, reactionGroups: r.id === id ? groups(r.reactionGroups) : r.reactionGroups, comments: { ...r.comments, nodes: r.comments.nodes.map(post) } })) },
    reviewThreads: { ...pull.reviewThreads, nodes: pull.reviewThreads.nodes.map((t) => (t.id !== id ? t : { ...t, isResolved: known.isResolved ?? t.isResolved })) },
  };
};
