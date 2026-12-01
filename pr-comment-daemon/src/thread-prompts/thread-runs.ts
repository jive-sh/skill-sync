/**
 * Event source: runs finishing, and approvals or questions pending, in the other threads of one
 * T3 project, delivered to one thread (the Event loop thread) as one line per event.
 *
 * It reads T3's own state database, read-only. T3's MCP tools also list threads, but T3 hands their endpoint and
 * authorization only to agent sessions, so calling them from here would need a new T3 bearer credential.
 * The tables are undocumented, so `thread-runs.test.ts` prepares these statements against the live
 * database, and a T3 schema change fails that test instead of this daemon.
 */
import { Database } from "bun:sqlite"
import { homedir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { type EventSource, type SourceEvent, Target } from "./event-source.ts"

export const T3_STATE_DATABASE = join(homedir(), ".t3", "userdata", "statev2.sqlite")

/**
 * Runs that completed or failed since the watch started, and runs waiting on a request now. Interrupted and
 * cancelled runs are left out: they are almost always a steer, which whoever steered already knows about.
 */
export const RUNS_SQL = `
  SELECT r.run_id AS runId, r.thread_id AS threadId, t.title AS title, r.ordinal AS ordinal,
         r.status AS status, coalesce(r.completed_at, r.requested_at) AS at
  FROM orchestration_v2_projection_runs r
  JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
  WHERE t.project_id = $projectId AND t.deleted_at IS NULL
    AND ((r.status IN ('completed', 'failed') AND r.completed_at >= $since) OR r.status = 'waiting')`

export const PENDING_REQUESTS_SQL = `
  SELECT q.runtime_request_id AS requestId, q.thread_id AS threadId, t.title AS title, q.kind AS kind,
         q.created_at AS createdAt
  FROM orchestration_v2_projection_runtime_requests q
  JOIN orchestration_v2_projection_threads t ON t.thread_id = q.thread_id
  WHERE t.project_id = $projectId AND t.deleted_at IS NULL AND q.status = 'pending' AND q.created_at >= $since`

const RunRow = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  ordinal: Schema.Number,
  status: Schema.String,
  at: Schema.String
})

const PendingRequestRow = Schema.Struct({
  requestId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  kind: Schema.String,
  createdAt: Schema.String
})

/** One line of the Event loop thread's message: `<thread title> | run <n> <status>` or `<title> | pending <kind>`. */
export interface ThreadRunEvent {
  readonly at: string
  readonly line: string
}

export class ThreadRunsSource implements EventSource<ThreadRunEvent> {
  readonly name = "thread-runs"

  constructor(
    private readonly database: Database,
    private readonly watch: {
      readonly projectId: string
      /** The thread told about the others; its own runs are not events. */
      readonly notifyThreadId: string
      /** Threads that are this daemon's own machinery (the router, the thread that builds it); reporting them is the daemon reporting on itself. */
      readonly ignoredThreadIds: ReadonlyArray<string>
    },
    readonly pollEvery: number
  ) {}

  *events(since: string): Effect.fn.Return<ReadonlyArray<SourceEvent<ThreadRunEvent>>, string> {
    const params = { $projectId: this.watch.projectId, $since: since }
    const runs = yield* this.select(RunRow, RUNS_SQL, params)
    const requests = yield* this.select(PendingRequestRow, PENDING_REQUESTS_SQL, params)

    const ignored = new Set([this.watch.notifyThreadId, ...this.watch.ignoredThreadIds])
    const target = Target.Thread({ threadId: this.watch.notifyThreadId })
    const events: Array<SourceEvent<ThreadRunEvent>> = []
    for (const run of runs) {
      if (ignored.has(run.threadId)) continue
      events.push({ id: `run:${run.runId}:${run.status}`, target, detail: { at: run.at, line: `${run.title} | run ${run.ordinal} ${run.status}` } })
    }
    for (const request of requests) {
      if (ignored.has(request.threadId)) continue
      events.push({ id: `request:${request.requestId}`, target, detail: { at: request.createdAt, line: `${request.title} | pending ${request.kind}` } })
    }
    return events.sort((a, b) => a.detail.at.localeCompare(b.detail.at))
  }

  /** A run has nowhere to show that its event was received. */
  *markReceived(newEvents: ReadonlyArray<SourceEvent<ThreadRunEvent>>): Effect.fn.Return<ReadonlyArray<SourceEvent<ThreadRunEvent>>> {
    return newEvents
  }

  render(events: ReadonlyArray<SourceEvent<ThreadRunEvent>>): string {
    return events.map((event) => event.detail.line).join("\n")
  }

  private select<A>(row: Schema.Decoder<A>, sql: string, params: Record<string, string>) {
    return Effect.try({
      try: () => this.database.query(sql).all(params),
      catch: (e) => `Reading T3's state database failed: ${e instanceof Error ? e.message : String(e)}`
    }).pipe(
      Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Array(row))(rows)),
      Effect.mapError((e) => (typeof e === "string" ? e : `T3's state database returned an unexpected row: ${e.message}`))
    )
  }
}

/** Opens T3's state database read-only for as long as the daemon runs. */
export const makeThreadRunsSource = (watch: ConstructorParameters<typeof ThreadRunsSource>[1], pollEverySeconds: number) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => new Database(T3_STATE_DATABASE, { readonly: true }),
      catch: (e) => `Cannot open ${T3_STATE_DATABASE} read-only: ${e instanceof Error ? e.message : String(e)}`
    }),
    (database) => Effect.sync(() => database.close())
  ).pipe(Effect.map((database) => new ThreadRunsSource(database, watch, pollEverySeconds * 1000)))
