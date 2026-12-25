import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNeverUploaded, listLocalFiles } from "./config";
import { watchSyncedFiles } from "./synced-files-watch";

const SETTLE_MS = 50;
/** Long enough for a change's event and its settle delay to have run. */
const QUIET_MS = 600;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.each([
  { relativePath: "jive/SKILL.md", never: false },
  { relativePath: "jive", never: false },
  { relativePath: "autonomous-skill-refinement/.local/skill-refinement-engine.db-wal", never: true },
  { relativePath: "autonomous-skill-refinement\\.local\\skill-refinement-engine.db", never: true },
  { relativePath: "synced/some-skill/SKILL.md", never: true },
  { relativePath: "jive/synced/SKILL.md", never: false },
  { relativePath: ".DS_Store", never: true },
  { relativePath: "jive/held.lock/inner.md", never: true },
])("$relativePath is never uploaded: $never, as the sync's own listing says", ({ relativePath, never }) => {
  expect(isNeverUploaded({ relativePath, exclude: ["synced"] })).toBe(never);
});

test("the listing and the watcher share one rule: every file the listing skips is never uploaded, and every file it lists is", () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const paths = ["jive/SKILL.md", "jive/.local/a.db", "synced/x/SKILL.md", "jive/synced/SKILL.md", "jive/held.lock/a.md", ".hidden/SKILL.md"];
    for (const path of paths) {
      mkdirSync(join(folder, path, ".."), { recursive: true });
      writeFileSync(join(folder, path), "x");
    }
    const listed = listLocalFiles(folder, ["synced"]);
    expect(listed).toEqual(["jive/SKILL.md", "jive/synced/SKILL.md"]);
    for (const path of paths) expect(isNeverUploaded({ relativePath: path, exclude: ["synced"] })).toBe(!listed.includes(path));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a change the sync never uploads starts no cycle, and a change to a file it uploads starts one after the settle delay", async () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  let cycles = 0;
  for (const dir of ["autonomous-skill-refinement/.local", "synced/other", "jive/held.lock"]) mkdirSync(join(folder, dir), { recursive: true });
  const watcher = watchSyncedFiles({ folder, exclude: ["synced"], settleMs: SETTLE_MS, onSettled: () => { cycles++; } });
  try {
    // Skill refinement's database, Claude's own synced skills and a lock: written again and again, never uploaded.
    for (let write = 0; write < 5; write++) {
      writeFileSync(join(folder, "autonomous-skill-refinement/.local/skill-refinement-engine.db-wal"), `page ${write}`);
      writeFileSync(join(folder, "synced/other/SKILL.md"), `version ${write}`);
      writeFileSync(join(folder, "jive/held.lock/inner.md"), `held ${write}`);
      await sleep(20);
    }
    await sleep(QUIET_MS);
    expect(cycles).toBe(0);

    writeFileSync(join(folder, "autonomous-skill-refinement/SKILL.md"), "an edit the sync uploads");
    await sleep(QUIET_MS);
    expect(cycles).toBe(1);
  } finally {
    watcher.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
