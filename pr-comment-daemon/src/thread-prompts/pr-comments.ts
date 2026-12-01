/**
 * Event source: your comments meant for the agent on your own open PRs, and your 👍 or 👎 on the agent's plans,
 * delivered to the T3 thread that owns each PR, so it can act and reply on GitHub in the conversation each belongs to.
 *
 * Agents' gh runs as the same GitHub account, so only comments starting with AGENT_ORDER_PREFIX are orders, and
 * agents start their replies with AGENT_REPLY_PREFIX, so a reply is never one; see README.md, The protocol.
 * Pending (unsubmitted) reviews are skipped, since only you can see them.
 *
 * Polling is cheap because the account's 5,000 GraphQL points an hour are shared with every agent's gh: each poll
 * reads only every open PR's updatedAt and the reactions on open plans (about 1 point), and reads a PR's comments
 * (about 16 points) only when its updatedAt changed. A reaction doesn't change updatedAt, which is why open plans
 * are read on their own.
 *
 * A new order gets 👀 from the daemon before it is delivered, and loses it once an agent has replied to it, so you
 * can see on GitHub that an agent has it. Likewise your 👍 on a plan gets the daemon's acknowledgement reply before it
 * is delivered, which the agent edits into its "Done in" once the change is pushed.
 */
import { Effect, Option, Schema } from "effect"
import { GitHub, RATE_LIMIT_FIELD, RateLimit, ReviewState } from "../github.ts"
import { type EventSource, type SourceEvent, Target } from "./event-source.ts"

/** What a comment of yours starts with (any capitalization) when it is meant for the agent; any other is for people. */
export const AGENT_ORDER_PREFIX = "hey clanker:"

/** What every agent reply starts with, so readers see it isn't from you. */
export const AGENT_REPLY_PREFIX = "🤖:"

/** What an agent reply's text starts with when it proposes a change, which waits for your 👍 or 👎. */
export const PLAN_MARKER = "**Plan**"

/** What the daemon replies, after the opening, when you 👍 a plan; the agent later edits it into its "Done in". */
export const ACKNOWLEDGEMENT_TEXT = "Plan is approved, working on it..."

const ACKNOWLEDGEMENT_MARKER_START = "<!-- pr-comment-daemon: plan approval "

/**
 * The hidden line ending the acknowledgement of your 👍 whose reaction id is `approvalId`, before and after the agent's
 * edit. It is how the daemon finds the acknowledgement again, so a restart never posts a second one, and how it tells
 * the acknowledgement from an agent's plan or answer.
 */
export const acknowledgementMarker = (approvalId: string) => `${ACKNOWLEDGEMENT_MARKER_START}${approvalId} -->`

const isAcknowledgement = (body: string) => body.includes(ACKNOWLEDGEMENT_MARKER_START)

const isOrderForAgent = (body: string) => body.trimStart().toLowerCase().startsWith(AGENT_ORDER_PREFIX)

const isAgentReply = (body: string) => body.trimStart().startsWith(AGENT_REPLY_PREFIX)

/**
 * A plan has a line starting with PLAN_MARKER, its first line counted after the reply prefix and, for a top-level
 * reply, the link to what it answers. Agents are told to post a plan as its own reply, but some have put one after a
 * "Done in" or an answer, and your 👍 on those must still reach them.
 */
const isPlan = (body: string) => {
  if (!isAgentReply(body) || isAcknowledgement(body)) return false
  const text = body.trimStart().slice(AGENT_REPLY_PREFIX.length).trimStart()
  const afterLink = text.startsWith("https://") ? text.replace(/^\S+\s*/, "") : text
  return afterLink.split("\n").some((line) => line.startsWith(PLAN_MARKER))
}

/** Whether `body` links `url` itself, not a longer URL it is the start of (`#issuecomment-12` in `#issuecomment-123`). */
const linksTo = (body: string, url: string) => {
  for (let at = body.indexOf(url); at !== -1; at = body.indexOf(url, at + 1)) {
    if (!/\d/.test(body.charAt(at + url.length))) return true
  }
  return false
}

const Author = Schema.NullOr(Schema.Struct({ login: Schema.String }))

const Reactions = Schema.Struct({
  nodes: Schema.Array(Schema.Struct({ id: Schema.String, content: Schema.String, createdAt: Schema.String, user: Author }))
})

/** Which reactions the signed-in account has left, which is how the daemon knows its own 👀 is there. */
const ReactionGroups = Schema.Array(Schema.Struct({ content: Schema.String, viewerHasReacted: Schema.Boolean }))

const IssueComment = Schema.Struct({
  id: Schema.String,
  /** The REST id, which the edit endpoint takes. */
  fullDatabaseId: Schema.String,
  url: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  author: Author,
  reactions: Reactions,
  reactionGroups: ReactionGroups
})

const ReviewComment = Schema.Struct({
  id: Schema.String,
  /** The REST id, which the replies endpoint takes. */
  fullDatabaseId: Schema.String,
  /** The thread's first comment, for a reply in a review thread; GitHub only accepts replies to that one. */
  replyTo: Schema.NullOr(Schema.Struct({ fullDatabaseId: Schema.String })),
  url: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
  originalLine: Schema.NullOr(Schema.Number),
  author: Author,
  reactions: Reactions,
  reactionGroups: ReactionGroups
})

const Review = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  body: Schema.String,
  state: ReviewState,
  submittedAt: Schema.NullOr(Schema.String),
  author: Author,
  reactionGroups: ReactionGroups,
  comments: Schema.Struct({ nodes: Schema.Array(ReviewComment) })
})

export const PullRequest = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  title: Schema.String,
  comments: Schema.Struct({ nodes: Schema.Array(IssueComment) }),
  reviews: Schema.Struct({ nodes: Schema.Array(Review) })
})
type PullRequest = typeof PullRequest.Type

/** Every open PR of yours, and the current reactions on the open plans the last poll found. */
const Poll = Schema.Struct({
  rateLimit: RateLimit,
  search: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String, updatedAt: Schema.String })) }),
  plans: Schema.Array(Schema.NullOr(Schema.Struct({ id: Schema.String, reactions: Reactions })))
})

const Details = Schema.Struct({ rateLimit: RateLimit, nodes: Schema.Array(Schema.NullOr(PullRequest)) })

const REACTIONS_FIELD = "reactions(last: 10) { nodes { id content createdAt user { login } } }"
const REACTION_GROUPS_FIELD = "reactionGroups { content viewerHasReacted }"

const POLL_QUERY = `
  query($q: String!, $planIds: [ID!]!) {
    ${RATE_LIMIT_FIELD}
    search(query: $q, type: ISSUE, first: 50) { nodes { ... on PullRequest { id url updatedAt } } }
    plans: nodes(ids: $planIds) { ... on Reactable { id ${REACTIONS_FIELD} } }
  }`

// GitHub refuses a query that could return over 500,000 nodes; 25 PRs × 30 reviews × 50 comments × 10 reactions
// stays under it.
const DETAILS_PER_QUERY = 25

const DETAILS_QUERY = `
  query($ids: [ID!]!) {
    ${RATE_LIMIT_FIELD}
    nodes(ids: $ids) {
      ... on PullRequest {
        id url title
        comments(last: 30) { nodes { id fullDatabaseId url body createdAt author { login } ${REACTIONS_FIELD} ${REACTION_GROUPS_FIELD} } }
        reviews(last: 30) {
          nodes {
            id url body state submittedAt author { login } ${REACTION_GROUPS_FIELD}
            comments(first: 50) {
              nodes {
                id fullDatabaseId replyTo { fullDatabaseId } url body createdAt path line originalLine author { login }
                ${REACTIONS_FIELD} ${REACTION_GROUPS_FIELD}
              }
            }
          }
        }
      }
    }
  }`

const ADD_EYES = `mutation($id: ID!) { addReaction(input: { subjectId: $id, content: EYES }) { clientMutationId } }`
const REMOVE_EYES = `mutation($id: ID!) { removeReaction(input: { subjectId: $id, content: EYES }) { clientMutationId } }`

export interface PrComment {
  readonly kind: "comment" | "review" | "review comment" | "plan approved" | "plan rejected"
  readonly url: string
  readonly body: string
  /** When the comment was posted, or for a plan approved or rejected, when you reacted. */
  readonly createdAt: string
  readonly prTitle: string
  /** Review state, for a review. */
  readonly maybeState: Option.Option<typeof ReviewState.Type>
  /** File and line, for a review comment. */
  readonly maybeLocation: Option.Option<{ readonly path: string; readonly line: Option.Option<number> }>
  /** REST id of the first comment of the review thread a review comment is in, which the reply goes under. */
  readonly maybeReviewThreadRootId: Option.Option<string>
  /** REST id of the daemon's acknowledgement, for a plan approved, once it is posted. */
  readonly maybeAcknowledgementId: Option.Option<string>
}

const ORDER_KINDS: ReadonlySet<PrComment["kind"]> = new Set(["comment", "review", "review comment"])

/** Your reaction on a plan, and what it tells the agent. */
const PLAN_VERDICTS: Readonly<Record<string, "plan approved" | "plan rejected">> = {
  THUMBS_UP: "plan approved",
  THUMBS_DOWN: "plan rejected"
}

/** What the open PRs say right now: the events, and where the daemon's 👀 should change. */
export interface Conversations {
  readonly events: ReadonlyArray<SourceEvent<PrComment>>
  /** Orders an agent has replied to in their conversation. */
  readonly answeredOrderIds: ReadonlySet<string>
  /** Answered orders that still have the daemon's 👀. */
  readonly eyesToRemove: ReadonlyArray<string>
  /** Plans with no 👍 or 👎 from you yet, whose reactions every poll reads. */
  readonly openPlanIds: ReadonlyArray<string>
}

/** Every event at or after `since` on these PRs, and the state of each order's conversation. */
export const readConversations = ({ prs, me, since }: {
  readonly prs: ReadonlyArray<PullRequest>
  /** The signed-in GitHub account: both you and the agents. */
  readonly me: string
  readonly since: string
}): Conversations => {
  const events: Array<SourceEvent<PrComment>> = []
  const answeredOrderIds = new Set<string>()
  const eyesToRemove: Array<string> = []
  const openPlanIds: Array<string> = []

  for (const pr of prs) {
    const target = Target.PrOwner({ prUrl: pr.url })
    const reviewComments = pr.reviews.nodes
      .filter((review) => review.state !== "PENDING" && review.submittedAt !== null)
      .flatMap((review) => review.comments.nodes)
    const threadRootOf = (c: typeof ReviewComment.Type) => (c.replyTo !== null ? c.replyTo.fullDatabaseId : c.fullDatabaseId)
    // The daemon's acknowledgement of your 👍 answers none of your orders, before or after the agent's edit.
    const isMyAgentReplyAfter = (c: { readonly author: typeof Author.Type; readonly body: string; readonly createdAt: string }, createdAt: string) =>
      c.author?.login === me && isAgentReply(c.body) && !isAcknowledgement(c.body) && c.createdAt > createdAt
    const acknowledgementIdOf = (approvalId: string) =>
      Option.fromNullishOr(
        [...pr.comments.nodes, ...reviewComments].find((c) => c.author?.login === me && c.body.includes(acknowledgementMarker(approvalId)))
          ?.fullDatabaseId
      )

    /** Your comment meant for the agent, and whether an agent has replied to it in its conversation. */
    const addOrder = (order: {
      readonly id: string
      readonly comment: PrComment
      readonly authorLogin: string | undefined
      readonly reactionGroups: typeof ReactionGroups.Type
      readonly answered: boolean
    }) => {
      if (order.authorLogin !== me || order.comment.createdAt < since || !isOrderForAgent(order.comment.body)) return
      events.push({ id: order.id, target, detail: order.comment })
      if (!order.answered) return
      answeredOrderIds.add(order.id)
      if (order.reactionGroups.some((group) => group.content === "EYES" && group.viewerHasReacted)) eyesToRemove.push(order.id)
    }
    /** A top-level comment's or review summary's reply is a PR comment linking it, since GitHub doesn't thread those. */
    const answeredByPrComment = (url: string, createdAt: string) =>
      pr.comments.nodes.some((c) => isMyAgentReplyAfter(c, createdAt) && linksTo(c.body, url))
    /** Your 👍 or 👎 on one of the agent's plans. */
    const addPlanVerdicts = (plan: {
      readonly id: string
      readonly comment: PrComment
      readonly authorLogin: string | undefined
      readonly reactions: typeof Reactions.Type
    }) => {
      if (plan.authorLogin !== me || !isPlan(plan.comment.body)) return
      let decided = false
      for (const reaction of plan.reactions.nodes) {
        const verdict = PLAN_VERDICTS[reaction.content]
        if (verdict === undefined || reaction.user?.login !== me) continue
        decided = true
        if (reaction.createdAt < since) continue
        const maybeAcknowledgementId = verdict === "plan approved" ? acknowledgementIdOf(reaction.id) : Option.none()
        events.push({ id: reaction.id, target, detail: { ...plan.comment, kind: verdict, createdAt: reaction.createdAt, maybeAcknowledgementId } })
      }
      if (!decided && plan.comment.createdAt >= since) openPlanIds.push(plan.id)
    }

    for (const c of pr.comments.nodes) {
      const comment: PrComment = {
        kind: "comment", url: c.url, body: c.body, createdAt: c.createdAt, prTitle: pr.title,
        maybeState: Option.none(), maybeLocation: Option.none(), maybeReviewThreadRootId: Option.none(), maybeAcknowledgementId: Option.none()
      }
      addOrder({ id: c.id, comment, authorLogin: c.author?.login, reactionGroups: c.reactionGroups, answered: answeredByPrComment(c.url, c.createdAt) })
      addPlanVerdicts({ id: c.id, comment, authorLogin: c.author?.login, reactions: c.reactions })
    }
    for (const review of pr.reviews.nodes) {
      if (review.state === "PENDING" || review.submittedAt === null) continue
      // A review with no summary and no verdict is just the wrapper around its line comments.
      if (review.body.trim().length > 0 || review.state === "APPROVED" || review.state === "CHANGES_REQUESTED") {
        addOrder({
          id: review.id,
          comment: {
            kind: "review", url: review.url, body: review.body, createdAt: review.submittedAt, prTitle: pr.title,
            maybeState: Option.some(review.state), maybeLocation: Option.none(), maybeReviewThreadRootId: Option.none(), maybeAcknowledgementId: Option.none()
          },
          authorLogin: review.author?.login,
          reactionGroups: review.reactionGroups,
          answered: answeredByPrComment(review.url, review.submittedAt)
        })
      }
      for (const c of review.comments.nodes) {
        const comment: PrComment = {
          kind: "review comment", url: c.url, body: c.body, createdAt: c.createdAt, prTitle: pr.title,
          maybeState: Option.none(),
          maybeLocation: Option.some({ path: c.path, line: Option.fromNullishOr(c.line ?? c.originalLine) }),
          maybeReviewThreadRootId: Option.some(threadRootOf(c)),
          maybeAcknowledgementId: Option.none()
        }
        // A line comment's conversation is its review thread.
        const answered = reviewComments.some((reply) => threadRootOf(reply) === threadRootOf(c) && isMyAgentReplyAfter(reply, c.createdAt))
        addOrder({ id: c.id, comment, authorLogin: c.author?.login, reactionGroups: c.reactionGroups, answered })
        addPlanVerdicts({ id: c.id, comment, authorLogin: c.author?.login, reactions: c.reactions })
      }
    }
  }
  return {
    events: events.sort((a, b) => a.detail.createdAt.localeCompare(b.detail.createdAt)),
    answeredOrderIds,
    eyesToRemove,
    openPlanIds
  }
}

/** The same PR with `update` applied to the comment or review whose id is `id`. */
const updateSubject = (
  pr: PullRequest,
  id: string,
  update: { readonly reactions?: typeof Reactions.Type; readonly withoutEyes?: boolean }
): PullRequest => {
  const apply = <T extends { readonly id: string; readonly reactionGroups: typeof ReactionGroups.Type }>(node: T): T =>
    node.id !== id ? node : {
      ...node,
      ...(update.reactions !== undefined && "reactions" in node ? { reactions: update.reactions } : {}),
      ...(update.withoutEyes === true
        ? { reactionGroups: node.reactionGroups.map((g) => (g.content === "EYES" ? { ...g, viewerHasReacted: false } : g)) }
        : {})
    }
  return {
    ...pr,
    comments: { nodes: pr.comments.nodes.map(apply) },
    reviews: { nodes: pr.reviews.nodes.map((review) => apply({ ...review, comments: { nodes: review.comments.nodes.map(apply) } })) }
  }
}

/** The REST path of a PR's repo, `repos/<owner>/<repo>`, and its number. */
const restPathsOf = (prUrl: string) => {
  const [, owner, repo, , number] = new URL(prUrl).pathname.split("/")
  return { repoPath: `repos/${owner}/${repo}`, number }
}

/** The command and the opening that put the reply into the conversation the comment belongs to. */
const replyInstructions = (prUrl: string, comment: PrComment) => {
  const { repoPath, number } = restPathsOf(prUrl)
  return Option.match(comment.maybeReviewThreadRootId, {
    // A line comment's conversation is its review thread.
    onSome: (id) => ({
      command: `gh api -X POST ${repoPath}/pulls/${number}/comments/${id}/replies -F body=@<reply file>`,
      opening: AGENT_REPLY_PREFIX
    }),
    // GitHub doesn't thread top-level comments and review summaries, so the reply is a new PR comment, and it opens
    // with the comment's link to show which one it answers.
    onNone: () => ({ command: `gh pr comment ${prUrl} --body-file <reply file>`, opening: `${AGENT_REPLY_PREFIX} ${comment.url}` })
  })
}

/** Where the acknowledgement of your 👍 on a plan is posted, and what it says, following the plan's reply rules. */
const acknowledgementRequest = ({ prUrl, approvalId, plan }: { readonly prUrl: string; readonly approvalId: string; readonly plan: PrComment }) => {
  const { repoPath, number } = restPathsOf(prUrl)
  const marker = acknowledgementMarker(approvalId)
  return Option.match(plan.maybeReviewThreadRootId, {
    onSome: (rootId) => ({
      path: `${repoPath}/pulls/${number}/comments/${rootId}/replies`,
      body: `${AGENT_REPLY_PREFIX} ${ACKNOWLEDGEMENT_TEXT}\n\n${marker}`
    }),
    // A new PR comment, opening with the plan's link to show which plan it acknowledges.
    onNone: () => ({
      path: `${repoPath}/issues/${number}/comments`,
      body: `${AGENT_REPLY_PREFIX} ${plan.url} ${ACKNOWLEDGEMENT_TEXT}\n\n${marker}`
    })
  })
}

/** The command that edits the acknowledgement of your 👍 into the agent's "Done in". */
const acknowledgementEditCommand = ({ prUrl, plan, acknowledgementId }: { readonly prUrl: string; readonly plan: PrComment; readonly acknowledgementId: string }) => {
  const kind = Option.isSome(plan.maybeReviewThreadRootId) ? "pulls" : "issues"
  return `gh api -X PATCH ${restPathsOf(prUrl).repoPath}/${kind}/comments/${acknowledgementId} -F body=@<edit file>`
}

const PostedComment = Schema.Struct({ id: Schema.Number })

export class PrCommentsSource implements EventSource<PrComment> {
  readonly name = "pr-comments"

  /** The last details read of each open PR, by node id, with the updatedAt they were read at. */
  private readonly prs = new Map<string, { readonly updatedAt: string; readonly pr: PullRequest }>()
  private conversations: Conversations = { events: [], answeredOrderIds: new Set(), eyesToRemove: [], openPlanIds: [] }

  constructor(
    private readonly github: typeof GitHub.Service,
    /** The signed-in GitHub account: both you and the agents. */
    private readonly me: string,
    readonly pollEvery: number
  ) {}

  *events(since: string): Effect.fn.Return<ReadonlyArray<SourceEvent<PrComment>>, string> {
    const openPlanIds = this.conversations.openPlanIds
    const poll = yield* this.github.graphql(Poll, POLL_QUERY, {
      q: `is:pr is:open archived:false author:${this.me}`,
      planIds: openPlanIds
    }).pipe(Effect.mapError((e) => e.message))
    let cost = poll.rateLimit.cost
    let remaining = poll.rateLimit.remaining

    const open = new Set(poll.search.nodes.map((pr) => pr.id))
    for (const id of this.prs.keys()) if (!open.has(id)) this.prs.delete(id)
    for (const plan of poll.plans) {
      if (plan === null) continue
      for (const [id, entry] of this.prs) this.prs.set(id, { ...entry, pr: updateSubject(entry.pr, plan.id, { reactions: plan.reactions }) })
    }

    const changed = poll.search.nodes.filter((pr) => this.prs.get(pr.id)?.updatedAt !== pr.updatedAt)
    for (let start = 0; start < changed.length; start += DETAILS_PER_QUERY) {
      const batch = changed.slice(start, start + DETAILS_PER_QUERY)
      const details = yield* this.github.graphql(Details, DETAILS_QUERY, { ids: batch.map((pr) => pr.id) }).pipe(
        Effect.mapError((e) => e.message)
      )
      cost += details.rateLimit.cost
      remaining = details.rateLimit.remaining
      for (const pr of details.nodes) {
        const read = pr === null ? undefined : batch.find((b) => b.id === pr.id)
        if (pr !== null && read !== undefined) this.prs.set(pr.id, { updatedAt: read.updatedAt, pr })
      }
    }
    yield* Effect.log(
      `${this.name}: poll cost ${cost} GraphQL point(s): ${changed.length} of ${poll.search.nodes.length} open PR(s) read in full, ` +
        `${openPlanIds.length} open plan(s) checked; ${remaining} points left this hour`
    )

    this.conversations = readConversations({ prs: [...this.prs.values()].map((entry) => entry.pr), me: this.me, since })
    return this.conversations.events
  }

  /**
   * The acknowledgement of each new 👍 on a plan that GitHub doesn't show one for yet, 👀 on each new order an agent
   * hasn't answered yet, and off each order an agent has answered. A 👍 whose acknowledgement failed to post is held
   * back until the next poll.
   */
  *markReceived(newEvents: ReadonlyArray<SourceEvent<PrComment>>): Effect.fn.Return<ReadonlyArray<SourceEvent<PrComment>>> {
    const { answeredOrderIds, eyesToRemove } = this.conversations
    const toDeliver: Array<SourceEvent<PrComment>> = []
    for (const event of newEvents) {
      if (event.detail.kind === "plan approved" && Option.isNone(event.detail.maybeAcknowledgementId)) {
        const maybeAcknowledgementId = yield* this.acknowledge(event)
        if (Option.isSome(maybeAcknowledgementId)) toDeliver.push({ ...event, detail: { ...event.detail, maybeAcknowledgementId } })
        continue
      }
      toDeliver.push(event)
      if (!ORDER_KINDS.has(event.detail.kind) || answeredOrderIds.has(event.id)) continue
      yield* this.github.graphql(Schema.Unknown, ADD_EYES, { id: event.id }).pipe(
        Effect.andThen(Effect.log(`${this.name}: added 👀 to ${event.detail.url}`)),
        Effect.catch((e) => Effect.logWarning(`${this.name}: adding 👀 to ${event.detail.url} failed: ${e.message}`))
      )
    }
    for (const id of eyesToRemove) {
      const removed = yield* this.github.graphql(Schema.Unknown, REMOVE_EYES, { id }).pipe(
        Effect.as(true),
        Effect.catch((e) => Effect.logWarning(`${this.name}: removing 👀 from ${id} failed: ${e.message}`).pipe(Effect.as(false)))
      )
      if (!removed) continue
      yield* Effect.log(`${this.name}: removed 👀 from ${id}, which an agent has answered`)
      // A reaction doesn't change the PR's updatedAt, so the PR isn't read again; record the removal here.
      for (const [prId, entry] of this.prs) this.prs.set(prId, { ...entry, pr: updateSubject(entry.pr, id, { withoutEyes: true }) })
    }
    this.conversations = { ...this.conversations, eyesToRemove: [] }
    return toDeliver
  }

  /** Posts the acknowledgement of your 👍 in the plan's conversation, and returns its REST id unless posting failed. */
  private *acknowledge(approval: SourceEvent<PrComment>): Effect.fn.Return<Option.Option<string>> {
    const prUrl = Target.$is("PrOwner")(approval.target) ? approval.target.prUrl : ""
    const { path, body } = acknowledgementRequest({ prUrl, approvalId: approval.id, plan: approval.detail })
    const maybeId = yield* this.github.restPost({ schema: PostedComment, path, body: { body } }).pipe(
      Effect.map((posted) => Option.some(String(posted.id))),
      Effect.tap(() => Effect.log(`${this.name}: acknowledged your 👍 on ${approval.detail.url}`)),
      Effect.catch((e) => Effect.logWarning(`${this.name}: acknowledging your 👍 on ${approval.detail.url} failed: ${e.message}`).pipe(Effect.as(Option.none())))
    )
    // Read the PR's comments again next poll, even if posting seemed to fail, so that an acknowledgement GitHub did
    // post is found there and never posted twice.
    for (const [prId, entry] of this.prs) if (entry.pr.url === prUrl) this.prs.delete(prId)
    return maybeId
  }

  render(events: ReadonlyArray<SourceEvent<PrComment>>): string {
    const first = events[0]
    const prUrl = first && Target.$is("PrOwner")(first.target) ? first.target.prUrl : ""
    const items = events.map(({ id, detail }, i) => {
      const where = Option.match(detail.maybeLocation, {
        onNone: () => "",
        onSome: ({ path, line }) => ` on ${path}${Option.match(line, { onNone: () => "", onSome: (n) => ` line ${n}` })}`
      })
      const state = Option.match(detail.maybeState, { onNone: () => "", onSome: (s) => ` (${s})` })
      const quoted = detail.body.trim().length > 0 ? detail.body.trim().split("\n").map((l) => `> ${l}`).join("\n") : "> (no text)"
      const heading = `${i + 1}. ${detail.kind}${state}${where}: ${detail.url}\n${quoted}`
      return Option.match(detail.maybeAcknowledgementId, {
        onSome: (acknowledgementId) =>
          `${heading}\nAcknowledgement: comment ${acknowledgementId}\n` +
          `Edit it with: ${acknowledgementEditCommand({ prUrl, plan: detail, acknowledgementId })}\n` +
          `End the edit with this line, unchanged: ${acknowledgementMarker(id)}`,
        onNone: () => {
          const { command, opening } = replyInstructions(prUrl, detail)
          return `${heading}\nReply with: ${command}\nStart the reply with: ${opening}`
        }
      })
    })
    return [
      `New activity from ${this.me} on your PR "${first?.detail.prTitle ?? ""}" (${prUrl}), from the PR comment daemon.`,
      `Each item belongs to one conversation on GitHub, and ${this.me} may be having several with you at once. Read the item's whole conversation on GitHub first, including your earlier replies in it. Then:`,
      `- A comment or review that asks for a change: don't make the change yet. Reply with your plan, its text starting "${PLAN_MARKER}" right after the opening shown under the item, and stop. ${this.me} reacts 👍 to the plan to approve it or 👎 to reject it, and the daemon tells you which.`,
      `- A plan is always its own reply, starting "${AGENT_REPLY_PREFIX} ${PLAN_MARKER}" (after the comment's link, for a top-level comment or review), and never shares a reply with an answer or goes into a "Done in". A turn that has an answer and a plan posts two replies: the answer first, then the plan.`,
      "- A comment or review that asks a question: reply with the answer.",
      `- plan approved: the daemon has already replied "${AGENT_REPLY_PREFIX} ${ACKNOWLEDGEMENT_TEXT}" in that conversation (the acknowledgement under the item). Make the change your plan describes and push it. Then edit the acknowledgement with the command shown under the item, so its whole text becomes "${AGENT_REPLY_PREFIX} Done in <commit link>" plus one sentence on what changed, followed by the line shown under the item. Post no new "Done in" reply.`,
      `- plan rejected: change nothing and post nothing. ${this.me}'s next comment in that conversation is their feedback.`,
      `Start every reply with the opening shown under its item: "${AGENT_REPLY_PREFIX}", plus, for a top-level comment or review, that comment's link, which shows which comment the reply answers. ${this.me}'s 👀 on a comment, put there by the daemon, means you have it; the daemon removes it once your reply is posted.`,
      "Reply or edit with the command shown under the item. Post nothing else on GitHub, and report in your own T3 thread as usual.",
      "",
      ...items
    ].join("\n")
  }
}

export const makePrCommentsSource = (me: string, pollEverySeconds: number) =>
  Effect.gen(function*() {
    return new PrCommentsSource(yield* GitHub, me, pollEverySeconds * 1000)
  })
