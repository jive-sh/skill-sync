/**
 * WHAT THE OPEN PULL REQUESTS SAY NOW: each comment for the agent, each verdict on a plan (`verdicts.ts` decides which), which
 * comments show this account's 👀, and which plans wait. Worked out from what GitHub shows every time, with nothing kept of
 * it, so it is never out of step with what the person sees. Pure.
 *
 * Each pull request's own conversation, its comments and reviews, is one conversation, and each review thread is another.
 * The person and their agents share the account, so its 🤖: posts are the agent's, a post that tags the agent is for it
 * whoever wrote it, and only the account's own reactions are a verdict: anyone else's carries no tag to say it is for the agent.
 * A discussion is settled by anyone (`settlement.ts`): a 🎉 given after the agent's **Done**, on that Done or on the discussion's
 * first post, or a `clanker COMPLETE` after it. A review thread is a discussion; in the pull request's own conversation a
 * discussion is the comment the Done answers, found by following each agent post's opening link back to it.
 */
import { Option } from 'effect';
import { created } from '../../notice';
import { keyOf } from '../../key';
import { acknowledgementLine, isAgents, isOrder, isPlan, openingOf } from '../../protocol';
import { readSettlement } from '../../settlement';
import { readConversation, VERDICT_KIND, type Reading, type Said, verdictOfEmoji } from '../../verdicts';
import { feedbackFields, type SettleSignal, type SourceEvent } from '../interface';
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
  /** Each discussion's Done and first post, whose 🎉 every poll reads: a reaction doesn't change its pull request's `updatedAt`. */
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
  const settling: string[] = [];
  const eyes: Array<Conversations['eyes'][number]> = [];
  const openPlans: string[] = [];
  const isMe = (author: { readonly login: string } | null) => author?.login.toLowerCase() === input.me.toLowerCase();

  for (const { pull, since } of input.pulls) {
    const repository = pull.repository.nameWithOwner;
    const reviews = pull.reviews.nodes.filter((r): r is Review & { readonly submittedAt: string } => r.submittedAt !== null);
    const lines = reviews.flatMap((r) => r.comments.nodes);
    const rootOf = (c: ReviewComment) => String(c.replyTo?.fullDatabaseId ?? c.fullDatabaseId);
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
      const settlement = readSettlement({ posts: said, tag: input.tag });
      if (settlement !== null) {
        const { done, open } = settlement;
        const original = thread === null ? firstOf({ done, entries, readings, isMe }) : entries[0]!;
        const discussion = `${thread === null ? `${name}/${original.id}` : name}/${done.id}`;
        const signal = (given: { readonly id: string; readonly said: string }): SettleSignal => ({
          key: keyOf({ of: 'github', id: `settle/${given.id}` }), discussion, conversation: name, ref: refOf(thread), target: common.target, url: done.url, said: given.said, open,
        });
        // Anyone's 🎉 counts, once it was given after the Done and after the pull request was first watched.
        const fresh = (e: Entry) => e.reactions.filter((r) => r.content === SETTLES && at(r.createdAt) >= at(done.time) && at(r.createdAt) >= at(since));
        for (const r of fresh(done)) settles.push(signal({ id: r.id, said: '🎉 on the Done' }));
        if (original !== done) for (const r of fresh(original)) settles.push(signal({ id: r.id, said: '🎉 on the first post' }));
        for (const post of settlement.commands) if (at(post.time) >= at(since)) settles.push(signal({ id: post.id, said: `${input.tag} COMPLETE after the Done` }));
        settling.push(...[done, original].filter((e) => e.kind !== 'review').map((e) => e.id));
      }
      for (const reading of readings) {
        if (reading.kind === 'reaction verdict') {
          const { plan, verdict } = reading;
          // Taken back and given again, it is the same verdict on the same plan: it is known by those, not by the reaction.
          const id = `${plan.id}/${verdict}`;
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
            ...common, key: keyOf({ of: 'github', id: post.id }), kind: VERDICT_KIND[reading.verdict], post: post.post, ref: refOf(thread), url: post.url, text: reading.plan.body, where: where(post),
            opening: opening(post), acknowledgementLine: reading.verdict === 'approved' ? acknowledgementLine(post.id) : null,
          } });
          continue;
        }
        events.push({ conversation: name, at: at(post.time), event: {
          ...common, key: keyOf({ of: 'github', id: post.id }), kind: post.kind, post: post.post, ref: refOf(thread), url: post.url, text: post.body, where: where(post),
          opening: opening(post), acknowledgementLine: null,
          ...feedbackFields({ words: post.body, tag: input.tag, pendingPlan: Option.map(reading.pendingPlan, (plan) => plan.body) }),
        } });
        eyes.push({ subject: post.id, messageAt: created(post.kind === 'review' ? post.createdAt : post.time), key: keyOf({ of: 'github', id: post.id }), shown: (post.groups ?? []).some((g) => g.content === 'EYES' && g.viewerHasReacted) });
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
  return { events: events.sort((a, b) => a.at - b.at).map(({ event, conversation }) => ({ event, conversation })), settles, settling, eyes, openPlans };
};

/**
 * The comment a Done in a pull request's own conversation answers: each agent post opens with the link to what it answers,
 * and a reply that approves a plan answers that plan, back to a post that answers nothing. Pure.
 */
const firstOf = (input: {
  readonly done: Entry; readonly entries: ReadonlyArray<Entry>; readonly readings: ReadonlyArray<Reading<Entry>>;
  readonly isMe: (author: Entry['author']) => boolean;
}): Entry => {
  const byUrl = new Map(input.entries.map((e) => [e.url, e] as const));
  const planOf = new Map(input.readings.flatMap((r) => (r.kind === 'reply verdict' ? [[r.post, r.plan] as const] : [])));
  const seen = new Set<Entry>();
  for (let post = input.done; ;) {
    seen.add(post);
    const next = input.isMe(post.author) && isAgents(post.body) ? byUrl.get(openingOf(post.body) ?? '') : planOf.get(post);
    if (next === undefined || seen.has(next)) return post;
    post = next;
  }
};

/** The same pull request with what is newly known of one of its posts. */
export const updated = (pull: PullRequest, id: string, known: { readonly reactions?: IssueComment['reactions']; readonly eyes?: boolean }): PullRequest => {
  const groups = (g: IssueComment['reactionGroups']) => (known.eyes === undefined ? g : [...(g ?? []).filter((x) => x.content !== 'EYES'), { content: 'EYES', viewerHasReacted: known.eyes }]);
  const post = <P extends IssueComment | ReviewComment>(c: P): P => (c.id !== id ? c : { ...c, reactions: known.reactions ?? c.reactions, reactionGroups: groups(c.reactionGroups) });
  return {
    ...pull,
    comments: { ...pull.comments, nodes: pull.comments.nodes.map(post) },
    reviews: { ...pull.reviews, nodes: pull.reviews.nodes.map((r) => ({ ...r, reactionGroups: r.id === id ? groups(r.reactionGroups) : r.reactionGroups, comments: { ...r.comments, nodes: r.comments.nodes.map(post) } })) },
  };
};
