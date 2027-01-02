import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Option, String as EffectString } from "effect";
import { AGENT_SKILLS } from "./agents";
import type { GlobalInstructions } from "./agents/agent-tool";

/**
 * The pointers to the synced skills that skill-sync keeps in the global instruction file of an agent tool whose
 * skills folder holds no instruction to load them (Codex's `AGENTS.md`).
 *
 * The block names each synced skill and where its `SKILL.md` is, and says to read one whenever its description says
 * to. It holds no rule: what a skill requires is in the skill, and when to load it is its description. skill-sync
 * owns only the text between its two marker lines, so whatever else the file holds is the user's and stays as it is.
 */

const START = "<!-- skill-sync: start. skill-sync rewrites this block whenever the synced skills change; edit outside it. -->";
const END = "<!-- skill-sync: end -->";

/** The block for the skills synced into `skillsFolder`, sorted by name. */
export function pointerBlock(input: { readonly skillsFolder: string; readonly skills: ReadonlyArray<string> }): string {
  return [
    START,
    "# Synced skills",
    "",
    "skill-sync keeps these skills the same on every machine. Read a skill's SKILL.md, and follow it, whenever its",
    "description in your skills list says to load it: several say to load them at the start of every session.",
    "",
    ...[...input.skills].sort().map((skill) => `- ${skill}: ${join(input.skillsFolder, skill, "SKILL.md")}`),
    END,
  ].join("\n");
}

/**
 * `text` with skill-sync's block replaced by `block`, added at the end when it has none, or taken out when `block` is
 * empty. Everything outside the block is kept, but for the blank lines around it.
 */
export function replaceBlock(input: { readonly text: string; readonly block: string }): string {
  const start = input.text.indexOf(START);
  const end = start === -1 ? -1 : input.text.indexOf(END, start);
  if (start === -1 || end === -1) {
    if (EffectString.isEmpty(input.block)) return input.text;
    if (EffectString.isEmpty(EffectString.trim(input.text))) return `${input.block}\n`;
    return `${input.text.replace(/\n*$/, "")}\n\n${input.block}\n`;
  }
  const before = input.text.slice(0, start);
  const after = input.text.slice(end + END.length);
  if (!EffectString.isEmpty(input.block)) return `${before}${input.block}${after}`;
  // Taking the block out also takes out the blank lines that set it apart from the user's text.
  const kept = [before.replace(/\s+$/, ""), after.replace(/^\s+/, "")].filter((part) => !EffectString.isEmpty(part));
  return kept.length === 0 ? "" : `${kept.join("\n\n").replace(/\n*$/, "")}\n`;
}

/** What writing one file did, for the daemon's log. */
export interface InstructionsChange {
  readonly file: string;
  readonly change: "written" | "removed" | "unchanged";
  /** A file the tool reads instead of `file` while it is not empty, so the pointers are not read: say so. */
  readonly overriddenBy: ReadonlyArray<string>;
}

/**
 * Keeps skill-sync's block in every global instruction file on this machine: the skills on the synced list that are
 * in the file's skills folder, when that folder syncs (a key of `synced`), and no block when it does not, so no file
 * points at skills that are not kept up to date. A file left empty is deleted, since skill-sync made it.
 */
export function writeGlobalInstructions(input: {
  readonly synced: ReadonlyMap<string, ReadonlySet<string>>;
  readonly home?: string;
}): ReadonlyArray<InstructionsChange> {
  const home = Option.getOrElse(Option.fromUndefinedOr(input.home), homedir);
  return AGENT_SKILLS.flatMap((agent) => agent.globalInstructions(home)).map((target) => writeOne(target, input.synced));
}

function writeOne(target: GlobalInstructions, synced: ReadonlyMap<string, ReadonlySet<string>>): InstructionsChange {
  // A skill on the list that has not been pulled yet is named once it is there, on a later cycle.
  const folderSkills = Option.getOrElse(Option.fromUndefinedOr(synced.get(target.skillsFolder)), (): ReadonlySet<string> => new Set());
  const skills = [...folderSkills]
    .filter((skill) => existsSync(join(target.skillsFolder, skill, "SKILL.md")));
  const block = skills.length === 0 ? "" : pointerBlock({ skillsFolder: target.skillsFolder, skills });
  const present = existsSync(target.file);
  const text = present ? readFileSync(target.file, "utf-8") : "";
  const next = replaceBlock({ text, block });
  const overriddenBy = target.overriddenBy.filter((file) => existsSync(file) && !EffectString.isEmpty(EffectString.trim(readFileSync(file, "utf-8"))));
  if (next === text) return { file: target.file, change: "unchanged", overriddenBy };
  if (EffectString.isEmpty(EffectString.trim(next))) {
    rmSync(target.file, { force: true });
    return { file: target.file, change: "removed", overriddenBy };
  }
  mkdirSync(dirname(target.file), { recursive: true });
  writeFileSync(target.file, next);
  return { file: target.file, change: EffectString.isEmpty(block) ? "removed" : "written", overriddenBy };
}
