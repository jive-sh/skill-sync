import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { ThreadRunsSource } from "./thread-runs.ts"

const PROJECT = "project"
const SINCE = "2026-11-03T15:00:00Z"

/** The columns of T3's three tables that the queries read, filled with one row per case. */
const seededDatabase = () => {
  const database = new Database(":memory:")
  database.run(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, deleted_at TEXT)`)
  database.run(`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT)`)
  database.run(`CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT, thread_id TEXT, kind TEXT, status TEXT, created_at TEXT)`)
  const threads = [
    { id: "worker", title: "Worker" },
    { id: "command", title: "Command Thread" },
    { id: "daemon", title: "PR comment daemon" },
    { id: "router", title: "Thread prompt router" }
  ]
  for (const { id, title } of threads) {
    database.run(`INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)`, [id, PROJECT, title])
  }
  const runs = [
    { id: "done", thread: "worker", ordinal: 5, status: "completed", completedAt: "2026-11-03T15:10:00Z" },
    { id: "broke", thread: "worker", ordinal: 6, status: "failed", completedAt: "2026-11-03T15:11:00Z" },
    { id: "steered", thread: "worker", ordinal: 7, status: "interrupted", completedAt: "2026-11-03T15:12:00Z" },
    { id: "dropped", thread: "worker", ordinal: 8, status: "cancelled", completedAt: "2026-11-03T15:13:00Z" },
    { id: "asking", thread: "worker", ordinal: 9, status: "waiting", completedAt: null },
    { id: "running", thread: "worker", ordinal: 10, status: "running", completedAt: null },
    { id: "old", thread: "worker", ordinal: 4, status: "completed", completedAt: "2026-11-03T14:00:00Z" },
    { id: "own", thread: "daemon", ordinal: 3, status: "completed", completedAt: "2026-11-03T15:14:00Z" },
    { id: "relay", thread: "router", ordinal: 2, status: "completed", completedAt: "2026-11-03T15:15:00Z" },
    { id: "told", thread: "command", ordinal: 30, status: "completed", completedAt: "2026-11-03T15:16:00Z" }
  ]
  for (const run of runs) {
    database.run(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?)`, [
      run.id, run.thread, run.ordinal, run.status, "2026-11-03T15:05:00Z", run.completedAt
    ])
  }
  database.run(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('approval', 'worker', 'command', 'pending', '2026-11-03T15:17:00Z')`)
  database.run(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('answered', 'worker', 'command', 'resolved', '2026-11-03T15:18:00Z')`)
  return database
}

test("reports completed, failed and waiting runs and pending requests, never the daemon's own threads", async () => {
  const source = new ThreadRunsSource(seededDatabase(), {
    projectId: PROJECT,
    notifyThreadId: "command",
    ignoredThreadIds: ["daemon", "router"]
  }, 20_000)
  const events = await Effect.runPromise(Effect.gen(function*() {
    return yield* source.events(SINCE)
  }))
  expect(source.render(events)).toBe([
    "Worker | run 9 waiting",
    "Worker | run 5 completed",
    "Worker | run 6 failed",
    "Worker | pending command"
  ].join("\n"))
})
