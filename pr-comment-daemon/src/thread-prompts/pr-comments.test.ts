import { expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { type GitHub, GitHubError } from "../github.ts"
import {
  ACKNOWLEDGEMENT_TEXT,
  acknowledgementMarker,
  AGENT_REPLY_PREFIX,
  PLAN_MARKER,
  PrCommentsSource,
  PullRequest,
  readConversations
} from "./pr-comments.ts"

const ME = "octocat"
const PR = "https://github.com/octo-org/octo-repo/pull/228"
const SINCE = "2026-11-03T15:00:00Z"
const AFTER = "2026-11-03T15:10:00Z"
const LATER = "2026-11-03T15:40:00Z"

const reaction = ({ id, content, login, createdAt = "2026-11-03T15:20:00Z" }: {
  id: string
  content: string
  login: string
  createdAt?: string
}) => ({ id, content, createdAt, user: { login } })

const EYES = [{ content: "EYES", viewerHasReacted: true }]

const comment = ({ id, fullDatabaseId = `${id}-rest`, login = ME, body, createdAt = AFTER, reactions = [], reactionGroups = [] }: {
  id: string
  fullDatabaseId?: string
  login?: string
  body: string
  createdAt?: string
  reactions?: Array<ReturnType<typeof reaction>>
  reactionGroups?: Array<{ content: string; viewerHasReacted: boolean }>
}) => ({ id, fullDatabaseId, url: `${PR}#${id}`, body, createdAt, author: { login }, reactions: { nodes: reactions }, reactionGroups })

const reviewComment = ({ id, rootId, body, createdAt = "2026-11-03T15:11:00Z", reactions = [], reactionGroups = [] }: {
  id: string
  rootId: string | null
  body: string
  createdAt?: string
  reactions?: Array<ReturnType<typeof reaction>>
  reactionGroups?: Array<{ content: string; viewerHasReacted: boolean }>
}) => ({
  ...comment({ id, body, createdAt, reactions, reactionGroups }),
  fullDatabaseId: `${id}-rest`,
  replyTo: rootId === null ? null : { fullDatabaseId: rootId },
  path: "src/a.test.ts",
  line: 6,
  originalLine: 6
})

const review = ({ id, body = "", state = "COMMENTED", submittedAt = "2026-11-03T15:11:00Z", comments = [], reactionGroups = [] }: {
  id: string
  body?: string
  state?: string
  submittedAt?: string | null
  comments?: Array<ReturnType<typeof reviewComment>>
  reactionGroups?: Array<{ content: string; viewerHasReacted: boolean }>
}) => ({ id, url: `${PR}#${id}`, body, state, submittedAt, author: { login: ME }, reactionGroups, comments: { nodes: comments } })

const pullRequest = ({ comments = [], reviews = [] }: {
  comments?: Array<ReturnType<typeof comment>>
  reviews?: Array<ReturnType<typeof review>>
}) => Schema.decodeUnknownSync(PullRequest)({ id: "pr-node", url: PR, title: "Add a widget", comments: { nodes: comments }, reviews: { nodes: reviews } })

const read = (pr: typeof PullRequest.Type) => readConversations({ prs: [pr], me: ME, since: SINCE })

const mixedPr = pullRequest({
  comments: [
    comment({ id: "mine", body: "Hey clanker: why does finalize run on Linux?" }),
    comment({ id: "lowercase", body: "hey clanker: rename this" }),
    comment({ id: "for-people", body: "Sam, can you take a look?" }),
    comment({ id: "not-at-start", body: "Sam, hey clanker: is not at the start" }),
    comment({ id: "teammate", login: "a-teammate", body: "Hey clanker: LGTM" }),
    comment({ id: "old", body: "Hey clanker: before the watch started", createdAt: "2026-11-03T14:00:00Z" }),
    comment({
      id: "plan",
      body: `${AGENT_REPLY_PREFIX} ${PR}#mine\n\n${PLAN_MARKER}\nRename getKeys.`,
      reactions: [
        reaction({ id: "thumbs-up", content: "THUMBS_UP", login: ME }),
        reaction({ id: "teammate-thumbs-down", content: "THUMBS_DOWN", login: "a-teammate" }),
        reaction({ id: "heart", content: "HEART", login: ME }),
        reaction({ id: "old-thumbs-up", content: "THUMBS_UP", login: ME, createdAt: "2026-11-03T14:00:00Z" })
      ]
    }),
    comment({
      id: "answer",
      body: `${AGENT_REPLY_PREFIX} It runs on Linux because its tool does.`,
      reactions: [reaction({ id: "answer-thumbs-up", content: "THUMBS_UP", login: ME })]
    })
  ],
  reviews: [
    review({ id: "pending", body: "draft", state: "PENDING", submittedAt: null }),
    review({
      id: "wrapper",
      comments: [
        reviewComment({ id: "line", rootId: null, body: "Hey clanker: use a named object" }),
        reviewComment({
          id: "line-plan",
          rootId: "line-rest",
          body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}\nSwitch to { a, b }.`,
          reactions: [reaction({ id: "line-thumbs-down", content: "THUMBS_DOWN", login: ME, createdAt: "2026-11-03T15:30:00Z" })]
        }),
        reviewComment({ id: "line-follow-up", rootId: "line-rest", body: "Hey clanker: keep the tuple type name though" })
      ]
    })
  ]
})

test("delivers only your new comments starting with Hey clanker:, and your 👍 or 👎 on the agent's plans", () => {
  expect(read(mixedPr).events.map((e) => ({ id: e.id, kind: e.detail.kind }))).toEqual([
    { id: "mine", kind: "comment" },
    { id: "lowercase", kind: "comment" },
    { id: "line", kind: "review comment" },
    { id: "line-follow-up", kind: "review comment" },
    { id: "thumbs-up", kind: "plan approved" },
    { id: "line-thumbs-down", kind: "plan rejected" }
  ])
})

test("each reply goes into the conversation its comment belongs to, and a top-level reply opens with the comment's link", () => {
  const source = new PrCommentsSource(unusedGitHub, ME, 30_000)
  const message = source.render(read(mixedPr).events)
  expect(message).toContain("1. comment: " + `${PR}#mine`)
  expect(message).toContain(`Reply with: gh pr comment ${PR} --body-file <reply file>\nStart the reply with: ${AGENT_REPLY_PREFIX} ${PR}#mine\n`)
  // A review thread takes replies only under its first comment, so a follow-up's reply goes there too.
  const threadReply = "Reply with: gh api -X POST repos/octo-org/octo-repo/pulls/228/comments/line-rest/replies -F body=@<reply file>\n" +
    `Start the reply with: ${AGENT_REPLY_PREFIX}\n`
  expect(message.split(threadReply).length - 1).toBe(2)
  expect(message).toContain(`starting "${PLAN_MARKER}" right after the opening shown under the item, and stop`)
})

test.each([
  {
    name: "a line comment with a later agent reply in its review thread",
    pr: pullRequest({ reviews: [review({ id: "r", comments: [
      reviewComment({ id: "order", rootId: null, body: "Hey clanker: why?", reactionGroups: EYES }),
      reviewComment({ id: "reply", rootId: "order-rest", body: `${AGENT_REPLY_PREFIX} Because.`, createdAt: LATER })
    ] })] }),
    answered: true
  },
  {
    name: "a follow-up line comment answered under the thread's first comment",
    pr: pullRequest({ reviews: [review({ id: "r", comments: [
      reviewComment({ id: "root", rootId: null, body: "Hey clanker: why?" }),
      reviewComment({ id: "order", rootId: "root-rest", body: "Hey clanker: and this?", reactionGroups: EYES, createdAt: "2026-11-03T15:20:00Z" }),
      reviewComment({ id: "reply", rootId: "root-rest", body: `${AGENT_REPLY_PREFIX} Both.`, createdAt: LATER })
    ] })] }),
    answered: true
  },
  {
    name: "a line comment whose only agent reply came before it",
    pr: pullRequest({ reviews: [review({ id: "r", comments: [
      reviewComment({ id: "root", rootId: null, body: "Hey clanker: why?" }),
      reviewComment({ id: "reply", rootId: "root-rest", body: `${AGENT_REPLY_PREFIX} Because.`, createdAt: "2026-11-03T15:20:00Z" }),
      reviewComment({ id: "order", rootId: "root-rest", body: "Hey clanker: and this?", reactionGroups: EYES, createdAt: LATER })
    ] })] }),
    answered: false
  },
  {
    name: "a line comment whose agent reply is in another review thread",
    pr: pullRequest({ reviews: [review({ id: "r", comments: [
      reviewComment({ id: "order", rootId: null, body: "Hey clanker: why?", reactionGroups: EYES }),
      reviewComment({ id: "other", rootId: null, body: "Hey clanker: what?" }),
      reviewComment({ id: "reply", rootId: "other-rest", body: `${AGENT_REPLY_PREFIX} That.`, createdAt: LATER })
    ] })] }),
    answered: false
  },
  {
    name: "a line comment whose later reply in its thread is yours, not an agent's",
    pr: pullRequest({ reviews: [review({ id: "r", comments: [
      reviewComment({ id: "order", rootId: null, body: "Hey clanker: why?", reactionGroups: EYES }),
      reviewComment({ id: "reply", rootId: "order-rest", body: "Never mind", createdAt: LATER })
    ] })] }),
    answered: false
  },
  {
    name: "a top-level comment whose later 🤖: PR comment linking it is a teammate's",
    pr: pullRequest({ comments: [
      comment({ id: "order", body: "Hey clanker: why?", reactionGroups: EYES }),
      comment({ id: "reply", login: "a-teammate", body: `${AGENT_REPLY_PREFIX} ${PR}#order Because.`, createdAt: LATER })
    ] }),
    answered: false
  },
  {
    name: "a top-level comment with a later agent PR comment linking it",
    pr: pullRequest({ comments: [
      comment({ id: "order", body: "Hey clanker: why?", reactionGroups: EYES }),
      comment({ id: "reply", body: `${AGENT_REPLY_PREFIX} ${PR}#order\n\nBecause.`, createdAt: LATER })
    ] }),
    answered: true
  },
  {
    name: "a top-level comment whose later agent PR comment links another comment",
    pr: pullRequest({ comments: [
      comment({ id: "order", body: "Hey clanker: why?", reactionGroups: EYES }),
      comment({ id: "reply", body: `${AGENT_REPLY_PREFIX} ${PR}#order2\n\nBecause.`, createdAt: LATER })
    ] }),
    answered: false
  },
  {
    name: "a top-level comment whose agent PR comment links it but came before it",
    pr: pullRequest({ comments: [
      comment({ id: "reply", body: `${AGENT_REPLY_PREFIX} ${PR}#order\n\nBecause.` }),
      comment({ id: "order", body: "Hey clanker: why?", reactionGroups: EYES, createdAt: LATER })
    ] }),
    answered: false
  },
  {
    name: "a review summary with a later agent PR comment linking it",
    pr: pullRequest({
      comments: [comment({ id: "reply", body: `${AGENT_REPLY_PREFIX} ${PR}#order Done.`, createdAt: LATER })],
      reviews: [review({ id: "order", body: "Hey clanker: tidy this up", state: "CHANGES_REQUESTED", reactionGroups: EYES })]
    }),
    answered: true
  }
])("an order is answered: $name", ({ pr, answered }) => {
  const conversations = read(pr)
  expect(conversations.answeredOrderIds.has("order")).toBe(answered)
  expect(conversations.eyesToRemove).toEqual(answered ? ["order"] : [])
})

test("an answered order without the daemon's 👀 has nothing to remove", () => {
  const conversations = read(pullRequest({ comments: [
    comment({ id: "order", body: "Hey clanker: why?", reactionGroups: [{ content: "EYES", viewerHasReacted: false }] }),
    comment({ id: "reply", body: `${AGENT_REPLY_PREFIX} ${PR}#order Because.`, createdAt: LATER })
  ] }))
  expect(conversations.answeredOrderIds.has("order")).toBe(true)
  expect(conversations.eyesToRemove).toEqual([])
})

test("a plan is open until you react 👍 or 👎, whether it is a line reply or a top-level reply opening with a link", () => {
  const conversations = read(pullRequest({ comments: [
    comment({ id: "top-plan", body: `${AGENT_REPLY_PREFIX} ${PR}#x\n\n${PLAN_MARKER}\nDo it.` }),
    comment({ id: "decided-plan", body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}\nDo it.`, reactions: [reaction({ id: "up", content: "THUMBS_UP", login: ME })] }),
    comment({ id: "teammate-reacted", body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}\nDo it.`, reactions: [reaction({ id: "up2", content: "THUMBS_UP", login: "a-teammate" })] }),
    comment({ id: "answer", body: `${AGENT_REPLY_PREFIX} ${PR}#x Because.` }),
    comment({ id: "old-plan", body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}`, createdAt: "2026-11-03T14:00:00Z" })
  ] }))
  expect(conversations.openPlanIds).toEqual(["top-plan", "teammate-reacted"])
})

test("a reply with a **Plan** line after a Done in or an answer is a plan, and your 👍 on it is delivered", () => {
  const conversations = read(pullRequest({ reviews: [review({ id: "r", comments: [
    reviewComment({ id: "order", rootId: null, body: "Hey clanker: simplify this" }),
    reviewComment({
      id: "done-then-plan",
      rootId: "order-rest",
      body: `${AGENT_REPLY_PREFIX} Done in [5a838d1](${PR}/commits/5a838d1): renamed it.\n\nOn point 3: here is the path.\n\n${PLAN_MARKER} to make it simpler: write export lines.`,
      reactions: [reaction({ id: "combined-up", content: "THUMBS_UP", login: ME })]
    }),
    reviewComment({ id: "open-combined", rootId: "order-rest", body: `${AGENT_REPLY_PREFIX} It runs on Linux.\n${PLAN_MARKER}\nMove it.` }),
    reviewComment({ id: "mentions-plan", rootId: "order-rest", body: `${AGENT_REPLY_PREFIX} Done in abc: as the ${PLAN_MARKER} said.` })
  ] })] }))
  expect(conversations.events.filter((e) => e.id === "combined-up").map((e) => e.detail.kind)).toEqual(["plan approved"])
  expect(conversations.openPlanIds).toEqual(["open-combined"])
})

test("the delivery tells agents a plan is its own reply, never combined with a Done in or an answer", () => {
  const message = new PrCommentsSource(unusedGitHub, ME, 30_000).render(read(mixedPr).events)
  expect(message).toContain(
    `A plan is always its own reply, starting "${AGENT_REPLY_PREFIX} ${PLAN_MARKER}" (after the comment's link, for a top-level comment or review), ` +
      `and never shares a reply with an answer or goes into a "Done in". A turn that has an answer and a plan posts two replies`
  )
})

/** A review thread whose plan has your 👍, plus anything else the test puts in the thread. */
const threadWithApprovedPlan = (more: Array<ReturnType<typeof reviewComment>> = []) =>
  pullRequest({ reviews: [review({ id: "r", comments: [
    reviewComment({ id: "order", rootId: null, body: "Hey clanker: simplify this" }),
    reviewComment({
      id: "plan",
      rootId: "order-rest",
      body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}\nInline it.`,
      createdAt: "2026-11-03T15:12:00Z",
      reactions: [reaction({ id: "up", content: "THUMBS_UP", login: ME })]
    }),
    ...more
  ] })] })

const acknowledgement = ({ id, approvalId, createdAt = LATER, text = ACKNOWLEDGEMENT_TEXT }: {
  id: string
  approvalId: string
  createdAt?: string
  text?: string
}) => reviewComment({ id, rootId: "order-rest", body: `${AGENT_REPLY_PREFIX} ${text}\n\n${acknowledgementMarker(approvalId)}`, createdAt })

test.each([
  { name: "before the agent's edit", text: ACKNOWLEDGEMENT_TEXT },
  { name: `after the agent's edit into a "Done in"`, text: `Done in [5a838d1](${PR}/commits/5a838d1): inlined it.` }
])("the daemon's acknowledgement of your 👍 is found on GitHub $name", ({ text }) => {
  const approval = read(threadWithApprovedPlan([acknowledgement({ id: "ack", approvalId: "up", text })])).events.find((e) => e.id === "up")
  expect(approval?.detail.maybeAcknowledgementId).toEqual(Option.some("ack-rest"))
})

test("an acknowledgement of another 👍 is not this one's", () => {
  const conversations = read(threadWithApprovedPlan([acknowledgement({ id: "ack", approvalId: "up2" })]))
  expect(conversations.events.find((e) => e.id === "up")?.detail.maybeAcknowledgementId).toEqual(Option.none())
})

test.each([
  { name: "before the agent's edit", text: `${ACKNOWLEDGEMENT_TEXT}\n${PLAN_MARKER} lookalike line` },
  { name: `after the agent's edit into a "Done in"`, text: `Done in abc: inlined it.\n${PLAN_MARKER} lookalike line` }
])("the acknowledgement $name is never a plan, and answers no order", ({ text }) => {
  const conversations = read(threadWithApprovedPlan([
    // Your follow-up after your 👍, which no agent has answered yet.
    reviewComment({ id: "follow-up", rootId: "order-rest", body: "Hey clanker: and rename it", reactionGroups: EYES, createdAt: "2026-11-03T15:30:00Z" }),
    { ...acknowledgement({ id: "ack", approvalId: "up", text }), reactions: { nodes: [reaction({ id: "up-on-ack", content: "THUMBS_UP", login: ME })] } }
  ]))
  expect(conversations.openPlanIds).toEqual([])
  expect(conversations.events.map((e) => e.id)).toEqual(["order", "up", "follow-up"])
  expect(conversations.answeredOrderIds.has("follow-up")).toBe(false)
  expect(conversations.eyesToRemove).toEqual([])
})

test.each([
  {
    name: "in a review thread, under the thread's first comment",
    pr: threadWithApprovedPlan(),
    post: {
      path: "repos/octo-org/octo-repo/pulls/228/comments/order-rest/replies",
      body: `${AGENT_REPLY_PREFIX} ${ACKNOWLEDGEMENT_TEXT}\n\n${acknowledgementMarker("up")}`
    },
    edit: "gh api -X PATCH repos/octo-org/octo-repo/pulls/comments/9001 -F body=@<edit file>"
  },
  {
    name: "in a top-level conversation, as a PR comment opening with the plan's link",
    pr: pullRequest({ comments: [
      comment({ id: "order", body: "Hey clanker: simplify this" }),
      comment({
        id: "plan",
        body: `${AGENT_REPLY_PREFIX} ${PR}#order ${PLAN_MARKER}\nInline it.`,
        createdAt: "2026-11-03T15:12:00Z",
        reactions: [reaction({ id: "up", content: "THUMBS_UP", login: ME })]
      })
    ] }),
    post: {
      path: "repos/octo-org/octo-repo/issues/228/comments",
      body: `${AGENT_REPLY_PREFIX} ${PR}#plan ${ACKNOWLEDGEMENT_TEXT}\n\n${acknowledgementMarker("up")}`
    },
    edit: "gh api -X PATCH repos/octo-org/octo-repo/issues/comments/9001 -F body=@<edit file>"
  }
])("your 👍 is acknowledged once $name, before it is delivered with the edit command", async ({ pr, post, edit }) => {
  const state = { updatedAt: "2026-11-03T15:30:00Z", pr, planReactions: {} }
  const { github, calls } = fakeGitHub(state)
  const source = new PrCommentsSource(github, ME, 30_000)
  const delivered = new Set<string>()

  const first = await pollAndDeliver(source, delivered)
  expect(calls.filter((c) => c.kind === "post")).toEqual([{ kind: "post", variables: post }])
  // The order already has its plan as an answer, so only the 👍 needs anything, and it gets no 👀.
  expect(calls.filter((c) => c.kind === "add 👀")).toEqual([])
  const approval = first.find((e) => e.id === "up")
  expect(approval?.detail.maybeAcknowledgementId).toEqual(Option.some("9001"))
  const message = source.render(first.filter((e) => e.id === "up"))
  expect(message).toContain(`Acknowledgement: comment 9001\nEdit it with: ${edit}\nEnd the edit with this line, unchanged: ${acknowledgementMarker("up")}`)
  expect(message).toContain(`so its whole text becomes "${AGENT_REPLY_PREFIX} Done in <commit link>" plus one sentence on what changed`)
  expect(message).toContain(`Post no new "Done in" reply.`)
  expect(message).not.toContain("Reply with:")

  // The next poll reads the PR again and finds the acknowledgement: it is neither posted again nor a plan.
  calls.length = 0
  expect(await poll(source, delivered)).toEqual([])
  expect(calls.map((c) => c.kind)).toEqual(["poll", "details"])
  expect(calls[0]?.variables["planIds"]).toEqual([])

  // A restart forgets what was delivered and posted, until Convex says otherwise; GitHub still shows the
  // acknowledgement, so it isn't posted again.
  calls.length = 0
  const restarted = await pollAndDeliver(new PrCommentsSource(github, ME, 30_000), new Set())
  expect(calls.filter((c) => c.kind === "post")).toEqual([])
  expect(restarted.find((e) => e.id === "up")?.detail.maybeAcknowledgementId).toEqual(Option.some("9001"))
})

test("a 👍 whose acknowledgement failed to post is held back, and acknowledged on the next poll", async () => {
  const state: Parameters<typeof fakeGitHub>[0] = { updatedAt: "2026-11-03T15:30:00Z", pr: threadWithApprovedPlan(), planReactions: {}, failPosts: "before posting" }
  const { github, calls } = fakeGitHub(state)
  const source = new PrCommentsSource(github, ME, 30_000)
  const delivered = new Set<string>()

  expect(await poll(source, delivered)).toEqual(["order"])
  expect(calls.filter((c) => c.kind === "post")).toHaveLength(1)

  calls.length = 0
  state.failPosts = undefined
  expect(await poll(source, delivered)).toEqual(["up"])
  expect(calls.filter((c) => c.kind === "post")).toHaveLength(1)
})

test("a 👍 whose acknowledgement posted but whose response was lost is acknowledged only once", async () => {
  const state: Parameters<typeof fakeGitHub>[0] = { updatedAt: "2026-11-03T15:30:00Z", pr: threadWithApprovedPlan(), planReactions: {}, failPosts: "after posting" }
  const { github, calls } = fakeGitHub(state)
  const source = new PrCommentsSource(github, ME, 30_000)
  const delivered = new Set<string>()

  expect(await poll(source, delivered)).toEqual(["order"])

  calls.length = 0
  const next = await pollAndDeliver(source, delivered)
  expect(calls.filter((c) => c.kind === "post")).toEqual([])
  expect(next.map((e) => ({ id: e.id, acknowledgementId: e.detail.maybeAcknowledgementId }))).toEqual([
    { id: "up", acknowledgementId: Option.some("9001") }
  ])
})

test("your 👎 gets no acknowledgement, and is delivered with the reply command as before", async () => {
  const state = {
    updatedAt: "2026-11-03T15:30:00Z",
    pr: pullRequest({ reviews: [review({ id: "r", comments: [
      reviewComment({ id: "order", rootId: null, body: "Hey clanker: simplify this" }),
      reviewComment({
        id: "plan",
        rootId: "order-rest",
        body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}\nInline it.`,
        reactions: [reaction({ id: "down", content: "THUMBS_DOWN", login: ME })]
      })
    ] })] }),
    planReactions: {}
  }
  const { github, calls } = fakeGitHub(state)
  const source = new PrCommentsSource(github, ME, 30_000)
  const events = await pollAndDeliver(source, new Set())
  expect(events.map((e) => ({ id: e.id, kind: e.detail.kind }))).toEqual([{ id: "order", kind: "review comment" }, { id: "down", kind: "plan rejected" }])
  expect(calls.filter((c) => c.kind === "post")).toEqual([])
  expect(source.render(events.filter((e) => e.id === "down"))).toContain(
    "Reply with: gh api -X POST repos/octo-org/octo-repo/pulls/228/comments/order-rest/replies -F body=@<reply file>"
  )
})

const unusedGitHub: typeof GitHub.Service = {
  graphql: () => Effect.die("unused"),
  diff: () => Effect.die("unused"),
  restPost: () => Effect.die("unused")
}

/**
 * A GitHub whose PRs and plan reactions a test sets, recording every query, mutation and REST post it is sent. A REST
 * post adds the comment to the PR but leaves its updatedAt, so a test doesn't rely on GitHub changing it; `failPosts`
 * makes a post fail before GitHub acts, or after it (a lost response).
 */
const fakeGitHub = (state: {
  updatedAt: string
  pr: ReturnType<typeof pullRequest>
  planReactions: Record<string, Array<ReturnType<typeof reaction>>>
  failPosts?: "before posting" | "after posting"
}) => {
  const calls: Array<{ kind: "poll" | "details" | "add 👀" | "remove 👀" | "post"; variables: Record<string, unknown> }> = []
  let postedCount = 0
  const post = ({ path, body }: { path: string; body: string }) => {
    postedCount += 1
    const restId = 9000 + postedCount
    const posted = { id: `posted-${restId}`, fullDatabaseId: String(restId), body, createdAt: "2026-11-03T15:50:00Z" }
    const replyTo = /comments\/([^/]+)\/replies$/.exec(path)?.[1]
    const pr = state.pr
    // GitHub wraps each review thread reply in a review of its own.
    const reply = { ...reviewComment({ ...posted, rootId: replyTo ?? null }), fullDatabaseId: posted.fullDatabaseId }
    state.pr = Schema.decodeUnknownSync(PullRequest)(replyTo !== undefined
      ? { ...pr, reviews: { nodes: [...pr.reviews.nodes, review({ id: `review-${restId}`, comments: [reply] })] } }
      : { ...pr, comments: { nodes: [...pr.comments.nodes, comment(posted)] } })
    return { id: restId }
  }
  const respond = (query: string, variables: Record<string, unknown>): unknown => {
    if (query.includes("addReaction")) return (calls.push({ kind: "add 👀", variables }), {})
    if (query.includes("removeReaction")) return (calls.push({ kind: "remove 👀", variables }), {})
    if (query.includes("search(")) {
      calls.push({ kind: "poll", variables })
      const planIds = variables["planIds"] as Array<string>
      return {
        rateLimit: { cost: 1, remaining: 4999 },
        search: { nodes: [{ id: state.pr.id, url: state.pr.url, updatedAt: state.updatedAt }] },
        plans: planIds.map((id) => ({ id, reactions: { nodes: state.planReactions[id] ?? [] } }))
      }
    }
    calls.push({ kind: "details", variables })
    return { rateLimit: { cost: 16, remaining: 4983 }, nodes: [state.pr] }
  }
  const github: typeof GitHub.Service = {
    graphql: <A>(schema: Schema.Decoder<A>, query: string, variables: Record<string, unknown> = {}) =>
      Schema.decodeUnknownEffect(schema)(respond(query, variables)).pipe(Effect.orDie),
    diff: () => Effect.die("unused"),
    restPost: <A>({ schema, path, body }: { schema: Schema.Decoder<A>; path: string; body: Record<string, unknown> }) => {
      calls.push({ kind: "post", variables: { path, ...body } })
      if (state.failPosts === "before posting") return Effect.fail(new GitHubError({ message: "GitHub returned 502" }))
      const posted = post({ path, body: body["body"] as string })
      if (state.failPosts === "after posting") return Effect.fail(new GitHubError({ message: "connection reset" }))
      return Schema.decodeUnknownEffect(schema)(posted).pipe(Effect.orDie)
    }
  }
  return { github, calls }
}

/** One poll as the delivery loop runs it: read the events, then mark the undelivered ones received and deliver them. */
const pollAndDeliver = (source: PrCommentsSource, delivered: Set<string>) =>
  Effect.runPromise(Effect.gen(function*() {
    const fresh = yield* source.markReceived((yield* source.events(SINCE)).filter((event) => !delivered.has(event.id)))
    for (const event of fresh) delivered.add(event.id)
    return fresh
  }))

const poll = async (source: PrCommentsSource, delivered: Set<string>) =>
  (await pollAndDeliver(source, delivered)).map((event) => event.id)

test("a poll reads a PR in full only when its updatedAt changed, and reads open plans' reactions every poll", async () => {
  const state = {
    updatedAt: "2026-11-03T15:30:00Z",
    pr: pullRequest({ comments: [comment({ id: "plan", body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}\nDo it.` })] }),
    planReactions: {} as Record<string, Array<ReturnType<typeof reaction>>>
  }
  const { github, calls } = fakeGitHub(state)
  const source = new PrCommentsSource(github, ME, 30_000)
  const delivered = new Set<string>()

  expect(await poll(source, delivered)).toEqual([])
  expect(calls.map((c) => c.kind)).toEqual(["poll", "details"])

  calls.length = 0
  expect(await poll(source, delivered)).toEqual([])
  expect(calls).toEqual([{ kind: "poll", variables: { q: `is:pr is:open archived:false author:${ME}`, planIds: ["plan"] } }])

  // A reaction doesn't change updatedAt, so your 👎 arrives through the open-plan read.
  calls.length = 0
  state.planReactions["plan"] = [reaction({ id: "down", content: "THUMBS_DOWN", login: ME })]
  expect(await poll(source, delivered)).toEqual(["down"])
  expect(calls.map((c) => c.kind)).toEqual(["poll"])

  // Once decided, the plan is no longer read.
  calls.length = 0
  await poll(source, delivered)
  expect(calls).toEqual([{ kind: "poll", variables: { q: `is:pr is:open archived:false author:${ME}`, planIds: [] } }])

  calls.length = 0
  state.updatedAt = "2026-11-03T15:50:00Z"
  await poll(source, delivered)
  expect(calls.map((c) => c.kind)).toEqual(["poll", "details"])
})

test("👀 goes on each new order before it is delivered, and comes off once an agent has replied", async () => {
  const order = comment({ id: "order", body: "Hey clanker: why?" })
  const state = {
    updatedAt: "2026-11-03T15:30:00Z",
    pr: pullRequest({ comments: [order] }),
    planReactions: {}
  }
  const { github, calls } = fakeGitHub(state)
  const source = new PrCommentsSource(github, ME, 30_000)
  const delivered = new Set<string>()

  expect(await poll(source, delivered)).toEqual(["order"])
  expect(calls.filter((c) => c.kind === "add 👀")).toEqual([{ kind: "add 👀", variables: { id: "order" } }])

  // Nothing new: no 👀 is added again.
  calls.length = 0
  await poll(source, delivered)
  expect(calls.map((c) => c.kind)).toEqual(["poll"])

  // The agent's reply changes updatedAt; GitHub now shows the daemon's 👀 on the order.
  calls.length = 0
  state.updatedAt = "2026-11-03T15:45:00Z"
  state.pr = pullRequest({ comments: [
    comment({ id: "order", body: "Hey clanker: why?", reactionGroups: EYES }),
    comment({ id: "reply", body: `${AGENT_REPLY_PREFIX} ${PR}#order Because.`, createdAt: LATER })
  ] })
  expect(await poll(source, delivered)).toEqual([])
  expect(calls.map((c) => c.kind)).toEqual(["poll", "details", "remove 👀"])
  expect(calls.at(-1)).toEqual({ kind: "remove 👀", variables: { id: "order" } })

  // Removed once: the next poll, with the PR unchanged, removes nothing.
  calls.length = 0
  await poll(source, delivered)
  expect(calls.map((c) => c.kind)).toEqual(["poll"])
})

test("a new order an agent has already answered, and a plan verdict, get no 👀", async () => {
  const state = {
    updatedAt: "2026-11-03T15:30:00Z",
    pr: pullRequest({ comments: [
      comment({ id: "order", body: "Hey clanker: why?" }),
      comment({ id: "reply", body: `${AGENT_REPLY_PREFIX} ${PR}#order Because.`, createdAt: LATER }),
      comment({ id: "plan", body: `${AGENT_REPLY_PREFIX} ${PLAN_MARKER}`, reactions: [reaction({ id: "up", content: "THUMBS_UP", login: ME })] })
    ] }),
    planReactions: {}
  }
  const { github, calls } = fakeGitHub(state)
  expect(await poll(new PrCommentsSource(github, ME, 30_000), new Set())).toEqual(["order", "up"])
  expect(calls.map((c) => c.kind)).toEqual(["poll", "details", "post"])
})
