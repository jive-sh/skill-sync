import { v } from "convex/values"
import { internalMutation, mutation, query } from "./_generated/server"

/** When a source's watch started, set to `now` the first time, so starting it never replays history. */
export const startWatch = mutation({
  args: { source: v.string(), now: v.string() },
  handler: async (ctx, { source, now }) => {
    const existing = await ctx.db.query("eventWatches").withIndex("by_source", (q) => q.eq("source", source)).first()
    if (existing) return existing.since
    await ctx.db.insert("eventWatches", { source, since: now })
    return now
  }
})

/** Every delivery for one source; the daemon loads these once at startup. */
export const deliveries = query({
  args: { source: v.string() },
  handler: async (ctx, { source }) =>
    (await ctx.db.query("threadPrompts").withIndex("by_source", (q) => q.eq("source", source)).collect())
      .map(({ deliveryId, prUrl, threadId, eventIds, message, postedAt }) => ({
        deliveryId,
        prUrl,
        threadId,
        eventIds,
        message,
        posted: postedAt !== undefined
      }))
})

export const prepare = mutation({
  args: {
    source: v.string(),
    deliveryId: v.string(),
    prUrl: v.optional(v.string()),
    threadId: v.optional(v.string()),
    eventIds: v.array(v.string()),
    message: v.string()
  },
  handler: async (ctx, delivery) => {
    const existing = await ctx.db.query("threadPrompts").withIndex("by_deliveryId", (q) => q.eq("deliveryId", delivery.deliveryId)).first()
    if (!existing) await ctx.db.insert("threadPrompts", { ...delivery, preparedAt: new Date().toISOString() })
  }
})

export const markPosted = mutation({
  args: { deliveryId: v.string() },
  handler: async (ctx, { deliveryId }) => {
    const existing = await ctx.db.query("threadPrompts").withIndex("by_deliveryId", (q) => q.eq("deliveryId", deliveryId)).first()
    if (existing) await ctx.db.patch(existing._id, { postedAt: new Date().toISOString() })
  }
})

/** Run by the router thread through `bunx convex run` when no T3 thread has the delivery's PR linked. */
export const markUnowned = internalMutation({
  args: { deliveryId: v.string() },
  handler: async (ctx, { deliveryId }) => {
    const existing = await ctx.db.query("threadPrompts").withIndex("by_deliveryId", (q) => q.eq("deliveryId", deliveryId)).first()
    if (!existing) return `No delivery ${deliveryId}`
    await ctx.db.patch(existing._id, { unownedAt: new Date().toISOString() })
    return `Recorded delivery ${deliveryId} for ${existing.prUrl ?? existing.threadId} as unowned`
  }
})
