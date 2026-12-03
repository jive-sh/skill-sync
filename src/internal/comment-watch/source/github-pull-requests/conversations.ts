/**
 * WHAT THE OPEN PULL REQUESTS SAY NOW: each comment for the agent, each verdict on a plan, which comments show this account's
 * 👀, and which plans wait. Worked out from what GitHub shows every time, with nothing kept of it, so it is never out
 * of step with what the person sees. Pure.
 */
import { keyOf } from '../../key';
import { acknowledgementLine, isOrder, isPlan } from '../../protocol';
import type { SourceEvent } from '../interface';
import type { IssueComment, PullRequest, Review, ReviewComment } from './queries';

/** Where an event is, as its replies and reactions are addressed. */
export interface PullRef {
  readonly repository: string;
  readonly pull: number;
  /** The review thread's first comment, by REST id; none for the pull request's own conversation. */
  readonly thread: string | null;
}

/** Each verdict, and the word it is known by beside its plan's id: a plan approved twice is approved once. */
const VERDICTS: Readonly<Record<string, { readonly kind: 'plan approved' | 'plan rejected'; readonly word: string }>> = {
  THUMBS_UP: { kind: 'plan approved', word: 'approved' }, THUMBS_DOWN: { kind: 'plan rejected', word: 'rejected' },
};

export interface Conversations {
  readonly events: ReadonlyArray<SourceEvent>;
  /** Each comment for the agent, and whether it shows this account's 👀. */
  readonly eyes: ReadonlyArray<{ readonly subject: string; readonly key: string; readonly shown: boolean }>;
  /** Plans with no 👍 or 👎 yet, whose reactions every poll reads. */
  readonly openPlans: ReadonlyArray<string>;
}

const at = (time: string) => Date.parse(time);

/** What a pull request says. `since` is when it was first watched: what was written earlier was there before. */
export const readConversations = (input: {
  readonly pulls: ReadonlyArray<{ readonly pull: PullRequest; readonly since: string }>;
  readonly me: string;
  readonly tag: string;
}): Conversations => {
  const events: Array<{ readonly event: SourceEvent; readonly at: number }> = [];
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

    const addOrder = (c: {
      readonly kind: 'comment' | 'review' | 'line comment'; readonly id: string; readonly post: string; readonly url: string; readonly body: string; readonly time: string;
      readonly author: IssueComment['author']; readonly groups: IssueComment['reactionGroups']; readonly thread: string | null; readonly where: string | null;
    }) => {
      // Whoever wrote it: the tag is what makes it an order.
      if (at(c.time) < at(since) || !isOrder({ text: c.body, tag: input.tag })) return;
      events.push({ at: at(c.time), event: {
        ...common, key: keyOf({ of: 'github', id: c.id }), kind: c.kind, post: c.post, ref: refOf(c.thread), url: c.url, text: c.body, where: c.where,
        // GitHub threads line comments alone: a reply to any other is a comment of its own that links what it answers.
        opening: c.thread === null ? c.url : null, acknowledgementLine: null,
      } });
      eyes.push({ subject: c.id, key: keyOf({ of: 'github', id: c.id }), shown: (c.groups ?? []).some((g) => g.content === 'EYES' && g.viewerHasReacted) });
    };
    const addVerdicts = (c: IssueComment | ReviewComment, thread: string | null, where: string | null) => {
      if (!isMe(c.author) || !isPlan(c.body)) return;
      let decided = false;
      for (const reaction of c.reactions.nodes) {
        const verdict = VERDICTS[reaction.content];
        if (verdict === undefined || !isMe(reaction.user)) continue;
        decided = true;
        if (at(reaction.createdAt) < at(since)) continue;
        // Taken back and given again, it is the same verdict on the same plan: it is known by those, not by the reaction.
        const id = `${c.id}/${verdict.word}`;
        events.push({ at: at(reaction.createdAt), event: {
          ...common, key: keyOf({ of: 'github', id }), kind: verdict.kind, post: `verdict:${id}`, ref: refOf(thread), url: c.url, text: c.body, where,
          opening: thread === null ? c.url : null, acknowledgementLine: verdict.kind === 'plan approved' ? acknowledgementLine(id) : null,
        } });
      }
      if (!decided && at(c.createdAt) >= at(since)) openPlans.push(c.id);
    };

    for (const c of pull.comments.nodes) {
      addOrder({ kind: 'comment', id: c.id, post: `conversation:${c.fullDatabaseId}`, url: c.url, body: c.body, time: c.createdAt, author: c.author, groups: c.reactionGroups, thread: null, where: null });
      addVerdicts(c, null, null);
    }
    for (const r of reviews) {
      addOrder({ kind: 'review', id: r.id, post: `review:${r.id}`, url: r.url, body: r.body, time: r.submittedAt, author: r.author, groups: r.reactionGroups, thread: null, where: null });
    }
    for (const c of lines) {
      const line = c.line ?? c.originalLine;
      const where = `${c.path}${line === null ? '' : ` line ${line}`}`;
      addOrder({
        kind: 'line comment', id: c.id, post: `line:${c.fullDatabaseId}`, url: c.url, body: c.body, time: c.createdAt, author: c.author, groups: c.reactionGroups, thread: rootOf(c), where,
      });
      addVerdicts(c, rootOf(c), where);
    }
  }
  return { events: events.sort((a, b) => a.at - b.at).map((e) => e.event), eyes, openPlans };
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
