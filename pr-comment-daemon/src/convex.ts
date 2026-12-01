/**
 * Effect wrapper around the Convex HTTP client. The deployment URL comes from
 * NEXT_PUBLIC_CONVEX_URL, which `convex dev` writes to `.env.local` (Bun loads it automatically).
 */
import { ConvexHttpClient } from "convex/browser"
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server"
import { Config, Context, Data, Effect, Layer } from "effect"

export class ConvexError extends Data.TaggedError("ConvexError")<{
  readonly message: string
  /** Couldn't reach Convex at all (no network / DNS). */
  readonly offline?: boolean
  readonly cause?: unknown
}> {}

export class Convex extends Context.Service<Convex, {
  readonly query: <Q extends FunctionReference<"query">>(
    fn: Q,
    args: FunctionArgs<Q>
  ) => Effect.Effect<FunctionReturnType<Q>, ConvexError>
  readonly mutation: <M extends FunctionReference<"mutation">>(
    fn: M,
    args: FunctionArgs<M>
  ) => Effect.Effect<FunctionReturnType<M>, ConvexError>
}>()("Convex") {
  static layer = Layer.effect(
    Convex,
    Effect.gen(function*() {
      const url = yield* Config.String("NEXT_PUBLIC_CONVEX_URL")
      const client = new ConvexHttpClient(url)
      const call = <A>(name: string, run: () => Promise<A>) =>
        Effect.tryPromise({
          try: run,
          catch: (cause) =>
            new ConvexError({
              message: `Convex ${name} failed: ${String(cause)}`,
              // fetch() rejects with a TypeError when the network is unreachable.
              offline: cause instanceof TypeError,
              cause
            })
        })
      return {
        query: (fn, args) => call("query", () => client.query(fn, args)),
        mutation: (fn, args) => call("mutation", () => client.mutation(fn, args))
      }
    })
  )
}
