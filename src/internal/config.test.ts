import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectFolders } from "./agents";
import { isLock, isNeverUploaded, listLocalFiles, stateFor, type States } from "./config";

test("lock names are recognised by their .lock suffix only", () => {
  expect(isLock(".claude-alex.lock")).toBe(true);
  expect(isLock("x.lock")).toBe(true);
  expect(isLock(".claude-alex")).toBe(false);
  expect(isLock("lockfile.md")).toBe(false);
});

test("a skills folder's listing skips lock files and lock folders at any depth", () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    for (const path of ["jive/SKILL.md", "jive/notes.lock", "jive/held.lock/inner.md", "stale.lock/SKILL.md", "effect/SKILL.md"]) {
      mkdirSync(join(folder, path, ".."), { recursive: true });
      writeFileSync(join(folder, path), "x");
    }
    expect(listLocalFiles(folder, [])).toEqual(["effect/SKILL.md", "jive/SKILL.md"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("agent homes are Claude's and Grok's homes, Codex's ~/.agents and Antigravity's ~/.gemini/config, never locks, files or look-alikes", () => {
  const home = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    for (const dir of [".claude", ".claude-work", ".claude-work.lock", ".grok", ".grok-team", ".grokish", ".codex", ".codexish", ".config", ".gemini", ".geminiish"]) {
      mkdirSync(join(home, dir));
    }
    writeFileSync(join(home, ".grok-file"), "x");
    expect(detectFolders(home)).toEqual([
      join(home, ".agents/skills"),
      join(home, ".claude-work/skills"),
      join(home, ".claude/skills"),
      join(home, ".gemini/config/skills"),
      join(home, ".grok-team/skills"),
      join(home, ".grok/skills"),
    ].sort());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("stateFor initializes missing folder state once and reuses existing state", () => {
  const states: States = {};
  const first = stateFor(states, "/tmp/skills");
  expect(first).toEqual({ cursor: 0, known: {} });
  first.cursor = 7;
  expect(stateFor(states, "/tmp/skills")).toBe(first);
  expect(stateFor(states, "/tmp/skills").cursor).toBe(7);
});

test("isNeverUploaded skips hidden entries, lock names, and top-level excluded folders only", () => {
  expect(isNeverUploaded({ relativePath: "alpha/.local/state.db", exclude: ["synced"] })).toBe(true);
  expect(isNeverUploaded({ relativePath: "synced/cloud/SKILL.md", exclude: ["synced"] })).toBe(true);
  expect(isNeverUploaded({ relativePath: "alpha/synced/file.md", exclude: ["synced"] })).toBe(false);
  expect(isNeverUploaded({ relativePath: "alpha/file.lock", exclude: ["synced"] })).toBe(true);
  expect(isNeverUploaded({ relativePath: "alpha/SKILL.md", exclude: ["synced"] })).toBe(false);
});
