import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { PENDING_REQUESTS_SQL, RUNS_SQL, T3_STATE_DATABASE } from "./thread-runs.ts"

// T3's tables are undocumented, so a T3 update can rename them. Preparing compiles each statement against
// the live schema without running it, so this fails on any table or column the daemon relies on.
test.skipIf(!existsSync(T3_STATE_DATABASE))("thread-run queries compile against T3's state database", () => {
  const database = new Database(T3_STATE_DATABASE, { readonly: true })
  try {
    for (const sql of [RUNS_SQL, PENDING_REQUESTS_SQL]) expect(() => database.prepare(sql)).not.toThrow()
  } finally {
    database.close()
  }
})
