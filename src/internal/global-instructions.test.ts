import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastSyncedSkills } from "./config";
import { pointerBlock, replaceBlock, writeGlobalInstructions } from "./global-instructions";

/**
 * Pins how skill-sync keeps its pointers in Codex's global instructions: one block per `AGENTS.md`, naming the synced
 * skills that are on disk, the user's own text kept, and nothing left behind when the folder stops syncing.
 */

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "skill-sync-instructions-test-"));
  homes.push(home);
  return home;
}
function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}
function skill(home: string, name: string): void {
  write(join(home, ".agents", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Read at the start of every session.\n---\n`);
}

const block = pointerBlock({ skillsFolder: "/h/.agents/skills", skills: ["senior-swe", "agentic-collaboration"] });

test("the block names each skill's SKILL.md, sorted, and holds no rule of its own", () => {
  expect(block.split("\n").filter((line) => line.startsWith("- "))).toEqual([
    "- agentic-collaboration: /h/.agents/skills/agentic-collaboration/SKILL.md",
    "- senior-swe: /h/.agents/skills/senior-swe/SKILL.md",
  ]);
  expect(block).toContain("whenever its\ndescription in your skills list says to load it");
});

test.each([
  { name: "an empty file gets only the block", text: "", expected: `${block}\n` },
  { name: "the user's text is kept and the block follows it", text: "# Mine\n\nKeep this.\n", expected: `# Mine\n\nKeep this.\n\n${block}\n` },
])("adding: $name", ({ text, expected }) => {
  expect(replaceBlock({ text, block })).toBe(expected);
});

test("replacing touches only the block, wherever it is", () => {
  const old = pointerBlock({ skillsFolder: "/h/.agents/skills", skills: ["jive"] });
  const text = `# Mine\n\n${old}\n\nAfter it.\n`;
  expect(replaceBlock({ text, block })).toBe(`# Mine\n\n${block}\n\nAfter it.\n`);
});

test.each([
  { name: "the user's text before it", text: `# Mine\n\n${block}\n`, expected: "# Mine\n" },
  { name: "the user's text around it", text: `# Mine\n\n${block}\n\nAfter it.\n`, expected: "# Mine\n\nAfter it.\n" },
  { name: "nothing else", text: `${block}\n`, expected: "" },
])("removing the block keeps $name", ({ text, expected }) => {
  expect(replaceBlock({ text, block: "" })).toBe(expected);
});

test("with no block to remove, a file is left as it is", () => {
  expect(replaceBlock({ text: "# Mine\n", block: "" })).toBe("# Mine\n");
});

test("every Codex account gets pointers to the synced skills that are on disk", () => {
  const home = makeHome();
  mkdirSync(join(home, ".codex"));
  mkdirSync(join(home, ".codex-work"));
  mkdirSync(join(home, ".claude"));
  skill(home, "jive");
  skill(home, "agentic-collaboration");
  const folder = join(home, ".agents", "skills");
  // `effect` is on the list but not pulled yet, and `mine` is on disk but not synced: neither is named.
  skill(home, "mine");
  const changes = writeGlobalInstructions({ home, synced: new Map([[folder, new Set(["jive", "agentic-collaboration", "effect"])]]) });

  const expected = `${pointerBlock({ skillsFolder: folder, skills: ["agentic-collaboration", "jive"] })}\n`;
  expect(changes.map((change) => ({ file: change.file, change: change.change }))).toEqual([
    { file: join(home, ".codex", "AGENTS.md"), change: "written" },
    { file: join(home, ".codex-work", "AGENTS.md"), change: "written" },
  ]);
  expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8")).toBe(expected);
  expect(readFileSync(join(home, ".codex-work", "AGENTS.md"), "utf-8")).toBe(expected);
  expect(existsSync(join(home, ".claude", "CLAUDE.md"))).toBe(false);

  // Nothing changed, so nothing is written.
  const again = writeGlobalInstructions({ home, synced: new Map([[folder, new Set(["jive", "agentic-collaboration"])]]) });
  expect(again.map((change) => change.change)).toEqual(["unchanged", "unchanged"]);
});

test("when the folder stops syncing, the block goes, the user's text stays and a file holding only the block is deleted", () => {
  const home = makeHome();
  skill(home, "jive");
  write(join(home, ".codex", "AGENTS.md"), "# Mine\n");
  mkdirSync(join(home, ".codex-work"));
  const folder = join(home, ".agents", "skills");
  writeGlobalInstructions({ home, synced: new Map([[folder, new Set(["jive"])]]) });
  expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8")).toContain("- jive: ");

  const changes = writeGlobalInstructions({ home, synced: new Map() });
  expect(changes.map((change) => change.change)).toEqual(["removed", "removed"]);
  expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8")).toBe("# Mine\n");
  expect(existsSync(join(home, ".codex-work", "AGENTS.md"))).toBe(false);
});

test("the pointers name what each folder last synced, so an empty list from the service keeps them; a folder that has not synced yet has the service's list", () => {
  const home = makeHome();
  mkdirSync(join(home, ".codex"));
  skill(home, "jive");
  skill(home, "effect");
  const folder = join(home, ".agents", "skills");
  // The service's list is empty once skills sync through the repository; the folder's last sync there kept `jive`.
  const synced = lastSyncedSkills({ enabled: new Map([[folder, new Set<string>()]]), states: { [folder]: { cursor: 0, known: {}, skills: ["jive"] } } });
  expect(writeGlobalInstructions({ home, synced }).map((change) => change.change)).toEqual(["written"]);
  expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8")).toBe(`${pointerBlock({ skillsFolder: folder, skills: ["jive"] })}\n`);

  const neverSynced = lastSyncedSkills({ enabled: new Map([[folder, new Set(["effect"])]]), states: {} });
  writeGlobalInstructions({ home, synced: neverSynced });
  expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8")).toBe(`${pointerBlock({ skillsFolder: folder, skills: ["effect"] })}\n`);
  // A folder no longer enabled is not pointed at, whatever it synced before.
  expect(lastSyncedSkills({ enabled: new Map(), states: { [folder]: { cursor: 0, known: {}, skills: ["jive"] } } })).toEqual(new Map());
});

test("a non-empty AGENTS.override.md is reported, since Codex reads it instead", () => {
  const home = makeHome();
  skill(home, "jive");
  write(join(home, ".codex", "AGENTS.override.md"), "Temporary.\n");
  const folder = join(home, ".agents", "skills");
  const [change] = writeGlobalInstructions({ home, synced: new Map([[folder, new Set(["jive"])]]) });
  expect(change?.overriddenBy).toEqual([join(home, ".codex", "AGENTS.override.md")]);
});

test("a machine without Codex gets no file", () => {
  const home = makeHome();
  mkdirSync(join(home, ".claude"));
  expect(writeGlobalInstructions({ home, synced: new Map() })).toEqual([]);
});
