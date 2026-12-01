import { v } from "convex/values"
import { mutation, query } from "./_generated/server"

/** Every cached Jev result; the poller loads these once at startup. */
export const all = query({
  args: {},
  handler: async (ctx) =>
    (await ctx.db.query("jevAssessments").collect()).map(({ key, intendedForReview, readyForReview }) => ({
      key,
      intendedForReview,
      readyForReview
    }))
})

export const save = mutation({
  args: {
    key: v.string(),
    url: v.string(),
    headSha: v.string(),
    summaryHash: v.string(),
    intendedForReview: v.number(),
    readyForReview: v.number()
  },
  handler: async (ctx, row) => {
    const doc = { ...row, assessedAt: new Date().toISOString() }
    const existing = await ctx.db.query("jevAssessments").withIndex("by_key", (q) => q.eq("key", row.key)).first()
    if (existing) await ctx.db.replace(existing._id, doc)
    else await ctx.db.insert("jevAssessments", doc)
  }
})
