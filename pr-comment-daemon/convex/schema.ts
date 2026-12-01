import { defineSchema, defineTable } from "convex/server"
import { v } from "convex/values"

export const person = v.object({ login: v.string(), name: v.string(), url: v.string() })

export const reviewState = v.union(
  v.literal("APPROVED"),
  v.literal("CHANGES_REQUESTED"),
  v.literal("COMMENTED"),
  v.literal("DISMISSED"),
  v.literal("PENDING")
)

export const teamRef = v.object({ slug: v.string(), url: v.string() })

export const assessment = v.object({ intendedForReview: v.number(), readyForReview: v.number() })

export const pr = v.object({
  url: v.string(),
  repo: v.string(),
  number: v.number(),
  title: v.string(),
  isDraft: v.boolean(),
  createdAt: v.string(),
  revisions: v.number(),
  author: v.union(person, v.null()),
  reviews: v.array(v.object({ state: reviewState, reviewer: person })),
  /** Deprecated: replaced by requestedPeople / requestedTeams. Kept optional so older rows still validate. */
  assignedTo: v.optional(v.array(person)),
  /** People asked to review by name, plus assignees. */
  requestedPeople: v.optional(v.array(person)),
  /** GitHub teams asked to review (e.g. my-team). */
  requestedTeams: v.optional(v.array(teamRef)),
  reviewable: v.optional(assessment)
})

/** `pr.text` is the substring of `message` that refers to the PR; the page renders it as a link. Optional for older events. */
export const event = v.object({
  message: v.string(),
  pr: v.optional(v.object({ url: v.string(), text: v.string() }))
})

export default defineSchema({
  /** Open PRs as of the last poll; the poller replaces the whole set each time. */
  prs: defineTable(pr).index("by_url", ["url"]),

  /** Jev results per PR version: `${url}@${headSha}:${sha256(title + description)}`. */
  jevAssessments: defineTable({
    key: v.string(),
    url: v.string(),
    headSha: v.string(),
    summaryHash: v.string(),
    intendedForReview: v.number(),
    readyForReview: v.number(),
    assessedAt: v.string()
  }).index("by_key", ["key"]),

  /** Change feed: opened, merged, approved, ready for review, … */
  events: defineTable(event),

  /**
   * One row per message sent to a T3 thread: one event source's new events for one target in one poll.
   * Written before the post, so one a crash left unposted is posted again under the same deliveryId.
   * The target is the thread owning `prUrl`, or `threadId`.
   */
  threadPrompts: defineTable({
    source: v.string(),
    deliveryId: v.string(),
    prUrl: v.optional(v.string()),
    threadId: v.optional(v.string()),
    eventIds: v.array(v.string()),
    message: v.string(),
    preparedAt: v.string(),
    postedAt: v.optional(v.string()),
    /** Set by the router when no T3 thread has `prUrl` linked, so the message reached no thread. */
    unownedAt: v.optional(v.string())
  }).index("by_deliveryId", ["deliveryId"]).index("by_source", ["source"]),

  /** Per event source: only events at or after `since` are delivered, so starting a watch replays no history. */
  eventWatches: defineTable({ source: v.string(), since: v.string() }).index("by_source", ["source"]),

  /** Singleton describing the poller's state. */
  status: defineTable({
    tracking: v.array(person),
    /** The signed-in user, so the page can highlight what's assigned to them. */
    me: v.optional(person),
    /** Teams from githubTeams; review requests to these count as "requested from the team". */
    teams: v.optional(v.array(teamRef)),
    lastPollAt: v.string(),
    nextPollAt: v.string(),
    error: v.optional(v.string())
  })
})
