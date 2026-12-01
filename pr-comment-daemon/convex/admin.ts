import { v } from "convex/values"
import { internalMutation } from "./_generated/server"

/**
 * Clears poller output (PRs, events, status) and optionally the Jev cache.
 * `bunx convex run admin:reset` or `bunx convex run admin:reset '{"jev": true}'`
 */
export const reset = internalMutation({
  args: { jev: v.optional(v.boolean()) },
  handler: async (ctx, { jev }) => {
    const tables = ["prs", "events", "status", ...(jev ? (["jevAssessments"] as const) : [])] as const
    for (const table of tables) {
      for (const doc of await ctx.db.query(table).collect()) await ctx.db.delete(doc._id)
    }
  }
})

/** Deletes events whose message exactly matches one of `messages`. */
export const deleteEvents = internalMutation({
  args: { messages: v.array(v.string()) },
  handler: async (ctx, { messages }) => {
    const targets = new Set(messages)
    let deleted = 0
    for (const doc of await ctx.db.query("events").collect()) {
      if (targets.has(doc.message)) {
        await ctx.db.delete(doc._id)
        deleted++
      }
    }
    return deleted
  }
})
