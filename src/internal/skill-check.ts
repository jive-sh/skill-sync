import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Array, Option, String } from "effect";
import { isSkillName } from "./wire";

/**
 * Whether a skill on this machine may go on the synced list, checked before `skill-sync add` asks the
 * server to add it.
 *
 * The synced list is for skills meant for every project. A skill made for one project lives in that
 * project (its `.claude/skills`, `.agents/skills` or `.grok/skills`), which is never one of the folders
 * skill-sync detects, so a skill is accepted only from a detected folder. That is the one sign of a
 * project-specific skill that can be read from disk; a skill written into a home folder but about one
 * project is not caught here.
 */
export type SkillCheck =
  | { readonly ok: true; readonly folders: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string };

export function checkSkillToAdd(input: {
  readonly skill: string;
  /** The skills folders skill-sync detects on this machine (`detectFolders`). */
  readonly folders: ReadonlyArray<string>;
  /** Top-level names skill-sync never syncs (`Settings.exclude`). */
  readonly exclude: ReadonlyArray<string>;
}): SkillCheck {
  const { skill, folders, exclude } = input;
  if (!isSkillName(skill)) {
    return { ok: false, reason: `"${skill}" is not a skill name: lowercase letters and digits in hyphen-joined words, at most 64 characters` };
  }
  if (exclude.includes(skill)) {
    return { ok: false, reason: `"${skill}" is excluded from syncing in ~/.jive/skill-sync.json` };
  }
  const holding = folders.filter((folder) => isDirectory(join(folder, skill)));
  if (holding.length === 0) {
    return {
      ok: false,
      reason: `no skills folder skill-sync syncs has a "${skill}" folder; it looked in ${folders.join(", ") || "no folders"}. `
        + "Only skills meant for every project sync: write the skill into one of those folders. A skill inside a "
        + "project's own skills folder is specific to that project and stays there.",
    };
  }
  for (const folder of holding) {
    const maybeProblem = frontmatterProblem(skill, join(folder, skill, "SKILL.md"));
    if (Option.isSome(maybeProblem)) return { ok: false, reason: maybeProblem.value };
  }
  return { ok: true, folders: holding };
}

/** The first reason this skill cannot load, if any. */
function frontmatterProblem(skill: string, path: string): Option.Option<string> {
  if (!existsSync(path)) return Option.some(`${path} does not exist; every skill needs a SKILL.md`);
  const maybeFields = readFrontmatter(readFileSync(path, "utf8"));
  if (Option.isNone(maybeFields)) return Option.some(`${path} does not start with a frontmatter block between --- lines`);
  const maybeName = Option.fromUndefinedOr(maybeFields.value.get("name"));
  if (Option.isNone(maybeName) || maybeName.value === "") return Option.some(`${path}'s frontmatter has no name`);
  if (maybeName.value !== skill) {
    return Option.some(`${path}'s frontmatter name is "${maybeName.value}", but its folder is "${skill}"; they must match`);
  }
  const maybeDescription = Option.fromUndefinedOr(maybeFields.value.get("description"));
  if (Option.isNone(maybeDescription) || maybeDescription.value === "") {
    return Option.some(`${path}'s frontmatter has no description, which is how agents decide to load it`);
  }
  return Option.none();
}

/**
 * The top-level keys of a `SKILL.md`'s frontmatter, with their values as text. Covers what skills use: a
 * plain or quoted value on the key's line, or a block (`>` or `|`) on the indented lines after it.
 */
export function readFrontmatter(text: string): Option.Option<Map<string, string>> {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!Option.exists(Array.head(lines), (line) => line.trim() === "---")) return Option.none();
  const maybeEnd = Array.findFirstIndex(lines, (line, index) => index > 0 && line.trim() === "---");
  if (Option.isNone(maybeEnd)) return Option.none();
  const fields = new Map<string, string>();
  let maybeBlockKey = Option.none<string>();
  for (const line of lines.slice(1, maybeEnd.value)) {
    const maybeField = String.match(line, /^([A-Za-z0-9_-]+):\s*(.*)$/).pipe(
      Option.flatMap((match) => Option.all({ key: Array.get(match, 1), raw: Array.get(match, 2) })),
    );
    if (Option.isSome(maybeField)) {
      const { key, raw } = maybeField.value;
      const value = raw.trim();
      const isBlock = /^[>|][+-]?$/.test(value);
      maybeBlockKey = isBlock ? Option.some(key) : Option.none();
      fields.set(key, isBlock ? "" : unquote(value));
    } else if (Option.isSome(maybeBlockKey) && /^\s+\S/.test(line)) {
      const key = maybeBlockKey.value;
      const previous = Option.getOrElse(Option.fromUndefinedOr(fields.get(key)), () => "");
      fields.set(key, `${previous} ${line.trim()}`.trim());
    }
  }
  return Option.some(fields);
}

function unquote(value: string): string {
  return String.match(value, /^(["'])(.*)\1$/).pipe(
    Option.flatMap((match) => Array.get(match, 2)),
    Option.getOrElse(() => value),
  );
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
