import { v } from "convex/values"
import { mutation, query } from "./_generated/server"
import { event, person, pr, teamRef } from "./schema"

export const list = query({
  args: {},
  handler: (ctx) => ctx.db.query("prs").collect()
})

/** Replaces the open PR set with the latest poll's results. */
export const sync = mutation({
  args: { prs: v.array(pr) },
  handler: async (ctx, { prs }) => {
    const incoming = new Map(prs.map((p) => [p.url, p]))
    for (const existing of await ctx.db.query("prs").collect()) {
      const next = incoming.get(existing.url)
      if (!next) await ctx.db.delete(existing._id)
      else {
        await ctx.db.replace(existing._id, next)
        incoming.delete(existing.url)
      }
    }
    for (const p of incoming.values()) await ctx.db.insert("prs", p)
  }
})

export const status = query({
  args: {},
  handler: (ctx) => ctx.db.query("status").first()
})

export const setStatus = mutation({
  args: {
    tracking: v.array(person),
    me: v.optional(person),
    teams: v.optional(v.array(teamRef)),
    lastPollAt: v.string(),
    nextPollAt: v.string(),
    error: v.optional(v.string())
  },
  handler: async (ctx, status) => {
    const existing = await ctx.db.query("status").first()
    if (existing) await ctx.db.replace(existing._id, status)
    else await ctx.db.insert("status", status)
  }
})

export const events = query({
  args: {},
  handler: (ctx) => ctx.db.query("events").order("desc").take(300)
})

export const addEvents = mutation({
  args: { events: v.array(event) },
  handler: async (ctx, { events }) => {
    for (const e of events) await ctx.db.insert("events", e)
  }
})
