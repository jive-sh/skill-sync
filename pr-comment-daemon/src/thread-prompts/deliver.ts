/**
 * Delivers each event source's new events to T3 threads, exactly once.
 *
 * A T3 webhook task can only wake the thread it is bound to, so a delivery is a POST to a webhook URL:
 * the target thread's own webhook when `.t3-webhooks.json` lists one, otherwise the router's, whose thread
 * forwards it with t3_thread_send (to the PR's owner, or to a named thread). The file is gitignored because
 * a webhook URL is its own credential.
 *
 * Exactly once: a delivery is written to Convex before it is posted and marked posted after. One that a
 * crash or a failed post left unposted is posted again with the same deliveryId, which the webhook's
 * replay key (`{{body.deliveryId}}`) drops if the first post did arrive.
 */
import { Array as Arr, Context, Effect, FileSystem, Layer, Ref, Schedule, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { api } from "../../convex/_generated/api.js"
import { Convex } from "../convex.ts"
import { ToolFolder } from "../tool-folder.ts"
import { type EventSource, Target } from "./event-source.ts"

const WEBHOOKS_FILE = ".t3-webhooks.json"

const Webhooks = Schema.Struct({
  /** The thread bound to the "Thread prompt router" webhook task, and that task's URL. */
  router: Schema.Struct({ threadId: Schema.String, url: Schema.String }),
  /** Thread id → URL of a webhook task bound to that thread, for targets that need no router turn. */
  threads: Schema.Record(Schema.String, Schema.String)
})

interface Delivery {
  readonly deliveryId: string
  readonly target: Target
  readonly eventIds: ReadonlyArray<string>
  readonly message: string
}

export interface IThreadWebhooks {
  /** The router's own thread: it is woken by every routed delivery, so its runs are never events. */
  readonly routerThreadId: string
  post(delivery: Delivery): Effect.fn.Return<void, string>
}

export class ThreadWebhooks extends Context.Service<ThreadWebhooks, IThreadWebhooks>()("ThreadWebhooks") {
  static layer = Layer.effect(
    ThreadWebhooks,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const file = (yield* ToolFolder).file(WEBHOOKS_FILE)
      const webhooks = yield* fs.readFileString(file).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Webhooks))),
        Effect.mapError((e) => `Cannot read ${file}: ${e.message}`)
      )
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
      return new ThreadWebhooksImpl(webhooks, client)
    })
  )
}

class ThreadWebhooksImpl implements IThreadWebhooks {
  constructor(
    private readonly webhooks: typeof Webhooks.Type,
    private readonly client: HttpClient.HttpClient
  ) {}

  get routerThreadId() {
    return this.webhooks.router.threadId
  }

  *post(delivery: Delivery): Effect.fn.Return<void, string> {
    const direct = Target.$match(delivery.target, {
      PrOwner: () => undefined,
      Thread: ({ threadId }) => this.webhooks.threads[threadId]
    })
    const url = direct !== undefined ? direct : this.webhooks.router.url
    yield* this.client.execute(
      HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe({
        kind: "thread-prompt",
        deliveryId: delivery.deliveryId,
        prUrl: Target.$is("PrOwner")(delivery.target) ? delivery.target.prUrl : "",
        threadId: Target.$is("Thread")(delivery.target) ? delivery.target.threadId : "",
        message: delivery.message
      }))
    ).pipe(
      Effect.flatMap((response) => response.text),
      Effect.mapError((e) => `Posting delivery ${delivery.deliveryId} failed: ${e.message}`)
    )
  }
}

const targetKey = (target: Target) =>
  Target.$match(target, { PrOwner: ({ prUrl }) => `pr:${prUrl}`, Thread: ({ threadId }) => `thread:${threadId}` })

const deliveryIdFor = (source: string, eventIds: ReadonlyArray<string>) =>
  new Bun.CryptoHasher("sha256").update(`${source}\n${[...eventIds].sort().join("\n")}`).digest("hex").slice(0, 32)

/** Polls one source forever, delivering each target's new events as one message per poll. */
export const promptOnEvents = <Detail>(source: EventSource<Detail>) =>
  Effect.gen(function*() {
    const convex = yield* Convex
    const webhooks = yield* ThreadWebhooks

    const since = yield* convex.mutation(api.threadPrompts.startWatch, { source: source.name, now: new Date().toISOString() })
    const records = yield* convex.query(api.threadPrompts.deliveries, { source: source.name })
    const delivered = new Set(records.flatMap((record) => record.eventIds))
    const unposted = yield* Ref.make<ReadonlyArray<Delivery>>(
      records.filter((record) => !record.posted).map((record) => ({
        deliveryId: record.deliveryId,
        target: record.threadId !== undefined ? Target.Thread({ threadId: record.threadId }) : Target.PrOwner({ prUrl: record.prUrl ?? "" }),
        eventIds: record.eventIds,
        message: record.message
      }))
    )
    yield* Effect.log(`${source.name}: delivering events since ${since}; ${delivered.size} delivered earlier`)

    const postUnposted = Effect.gen(function*() {
      for (const delivery of yield* Ref.get(unposted)) {
        yield* webhooks.post(delivery)
        yield* convex.mutation(api.threadPrompts.markPosted, { deliveryId: delivery.deliveryId })
        yield* Ref.update(unposted, Arr.filter((d) => d.deliveryId !== delivery.deliveryId))
        yield* Effect.log(`${source.name}: delivered ${delivery.deliveryId} (${delivery.eventIds.length} event(s)) to ${targetKey(delivery.target)}`)
      }
    })

    const poll = Effect.gen(function*() {
      const fresh = yield* source.markReceived((yield* source.events(since)).filter((event) => !delivered.has(event.id)))
      for (const events of Object.values(Arr.groupBy(fresh, (event) => targetKey(event.target)))) {
        const eventIds = events.map((event) => event.id)
        const delivery: Delivery = {
          deliveryId: deliveryIdFor(source.name, eventIds),
          target: events[0].target,
          eventIds,
          message: source.render(events)
        }
        yield* convex.mutation(api.threadPrompts.prepare, {
          source: source.name,
          deliveryId: delivery.deliveryId,
          eventIds,
          message: delivery.message,
          ...Target.$match(delivery.target, { PrOwner: ({ prUrl }) => ({ prUrl }), Thread: ({ threadId }) => ({ threadId }) })
        })
        for (const id of eventIds) delivered.add(id)
        yield* Ref.update(unposted, Arr.append(delivery))
      }
      yield* postUnposted
    }).pipe(
      // A failed poll or post is retried on the next one; unposted deliveries stay queued until then.
      Effect.catchTag("ConvexError", (e) => Effect.logWarning(`${source.name}: ${e.message}`)),
      Effect.catch((message) => Effect.logWarning(`${source.name}: ${message}`))
    )

    yield* poll.pipe(Effect.repeat(Schedule.spaced(source.pollEvery)))
  })
