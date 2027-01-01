import { statSync } from "node:fs";
import { join } from "node:path";
import type { State } from "./config";
import { skillOf, type ListedSkill } from "./wire";

/** A directory in place of an agreed file is not a deletion to propagate to other computers. */
export class LocalFileConflict extends Error {
  constructor(path: string) {
    super(`A folder occupies the file path ${path}. Back up its contents, then replace the folder with the file you want to sync.`);
  }
}

export function checkFileTarget(folder: string, path: string): void {
  if (statSync(join(folder, path), { throwIfNoEntry: false })?.isDirectory()) throw new LocalFileConflict(path);
}

/**
 * How the enabled skills folders are kept identical across machines: through the GitHub repository the service names
 * (`gitFileSync`), or, while it names none, through the service's file routes (`serviceFileSync`). The daemon asks the
 * service which before each cycle (`currentFileSync` in the daemon); nothing else asks.
 */
export interface FileSync {
  /**
   * One sync of one folder. `serviceList` is the synced list the service sent for it: what syncs through the service, and
   * what the first sync through an empty repository seeds it with. Every skill not synced is local to the folder: never
   * sent, overwritten or deleted. Records what this folder last agreed on in `state`, which the caller saves.
   */
  readonly syncFolder: (input: { readonly folder: string; readonly state: State; readonly serviceList: ReadonlySet<string> }) => Promise<Report>;
  /** The synced list as `skill-sync list` shows it, with each skill's files, SKILL.md words and latest edit. */
  readonly listSkills: () => Promise<ReadonlyArray<ListedSkill>>;
  /** Puts `skill`, as `folder` holds it, on the synced list. `added` is false when it already was. */
  readonly addSkill: (input: { readonly skill: string; readonly folder: string }) => Promise<{ readonly added: boolean }>;
}

export interface Report {
  readonly pulled: string[];
  readonly pushed: string[];
  readonly deletedLocally: string[];
  /** Paths the server or the repository offered that this machine refused to write. */
  readonly rejected: string[];
}

export const emptyReport = (): Report => ({ pulled: [], pushed: [], deletedLocally: [], rejected: [] });

/** True when a report has nothing in it worth telling anyone. */
export function isQuiet(report: Report): boolean {
  return [report.pulled, report.pushed, report.deletedLocally, report.rejected].every((list) => list.length === 0);
}

/**
 * What a cycle changed, as the dashboard shows it under the folder: per direction, how many files in
 * which skills ("pulled 64 files: agentic-collaboration 52, senior-swe 12"), never the file paths, which
 * after a large pull fill the page. Empty when nothing changed.
 */
export function describeActivity(report: Report): string {
  const direction = (verb: string, paths: ReadonlyArray<string>): string => {
    if (paths.length === 0) return "";
    const perSkill = new Map<string, number>();
    for (const path of paths) perSkill.set(skillOf(path), (perSkill.get(skillOf(path)) ?? 0) + 1);
    const skills = [...perSkill].sort(([a], [b]) => a.localeCompare(b)).map(([skill, files]) => `${skill} ${files}`);
    return `${verb} ${paths.length} ${paths.length === 1 ? "file" : "files"}: ${skills.join(", ")}`;
  };
  return [
    direction("pulled", report.pulled),
    direction("pushed", report.pushed),
    direction("deleted", report.deletedLocally),
  ].filter(Boolean).join("; ");
}
