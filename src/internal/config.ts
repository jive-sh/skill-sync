import { Option, String as EffectString } from "effect";
import { parseSettings } from "./machine-jsonc";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, relative, sep } from "node:path";
import type { ServiceBackoff } from "./service-backoff";

/**
 * Per-machine settings, sync state and the sync token, all under `~/.jive/`.
 *
 * A file rather than environment variables: the endpoint differs per computer
 * and have to survive a login, which is exactly what a config file is for and exactly what an environment
 * variable is not. Which folders to sync is not in here: they are detected, and the choice to leave one
 * out is kept on the server so the dashboard can change it and a reinstalled daemon still remembers it.
 */

const JIVE_HOME = join(homedir(), ".jive");
export function settingsPath(home: string): string {
  const jsonc = join(home, "skill-sync.jsonc");
  const legacy = join(home, "skill-sync.json");
  return existsSync(jsonc) || !existsSync(legacy) ? jsonc : legacy;
}
export const CONFIG_PATH = settingsPath(JIVE_HOME);
const STATE_PATH = join(JIVE_HOME, "skill-sync-state.json");
/**
 * The device token, written at sign-in so the daemon is still signed in after a restart, a reboot or an
 * upgrade. An ordinary file that anything reading the home directory can copy, but by itself it only starts a session,
 * which takes this computer's Jive machine key to sign (`MachineSessionRequest`); the dashboard can revoke it.
 */
export const TOKEN_PATH = join(JIVE_HOME, "skill-sync-token.json");
/** Where skill-sync 0.32 and 0.33 kept the key they made (`readRetiredMachineKey`); deleted once the machine moved to its Jive machine key. */
export const RETIRED_MACHINE_KEY_PATH = join(JIVE_HOME, "skill-sync-machine-key.pem");
/**
 * How the CLI reaches the running daemon: a Unix socket in `~/.jive/`, or a named pipe on Windows. Only
 * this user can open either, which is what lets the CLI hand the daemon work that involves the token.
 */
export const CONTROL_SOCKET = process.platform === "win32"
  ? `\\\\.\\pipe\\jive-skill-sync-${userInfo().username}`
  : join(JIVE_HOME, "skill-sync.sock");

/**
 * Where the daemon keeps its clone of the skills repository the service names, one folder per `<owner>/<name>`: outside
 * every skills folder, so the clone is never itself synced.
 */
export const SKILLS_REPOSITORY_CLONES = join(JIVE_HOME, "skill-sync-repositories");

/** Managed by Claude's own cloud sync; see `Settings.exclude`. */
const DEFAULT_EXCLUDE = ["synced"] as const;

/** What `~/.jive/skill-sync.jsonc` holds: nothing secret, so it can live in a file. */
export interface Settings {
  readonly endpoint: string;
  /**
   * Top-level directory names under each synced folder to leave alone.
   *
   * `synced` holds the skills Claude already pulls from the cloud itself. Syncing them here would mean
   * two systems writing the same files, each undoing the other, and none of them are yours to edit.
   * The list applies to every detected folder, so in Codex's and Grok's skills folders it keeps a skill
   * named `synced` from syncing.
   */
  readonly exclude: ReadonlyArray<string>;
}

/**
 * Settings plus the session token, which the daemon has once a session started, the machine key every request names
 * (`MACHINE_KEY_HEADER`), and the daemon's one record of the service's refusals, which every request checks first.
 */
export interface Config extends Settings {
  readonly token: string;
  readonly machineKey: string;
  readonly serviceBackoff: ServiceBackoff;
}

/**
 * The settings file still names the machine (`"machine"`), as before machines had keys. The machine is now its key, and
 * its ID is set on the dashboard, so the field would only mislead; the daemon refuses to start until it is removed.
 */
export class RetiredMachineSetting extends Error {
  constructor(readonly file: string, readonly machine: unknown) {
    super(`${file} still has "machine": ${JSON.stringify(machine)}. A machine is now named by its key and its ID is set on the `
      + `dashboard (https://skill-sync.jive.sh/#computers), so delete the "machine" line from ${file}. Until then the daemon only keeps itself up to date; it syncs once the line is gone.`);
  }
}

/** What a folder last agreed on with a skills repository (`gitFileSync`). */
export interface RepositoryState {
  readonly name: string;
  known: Record<string, string>;
  /**
   * Each synced path the service held as deleted when the folder moved to the repository, with when (milliseconds):
   * the folder's first sync through the repository settles each as a deletion made then, and forgets them.
   */
  deletedOnService?: Record<string, number>;
}

/** Sync progress for one folder. Each folder syncs with the server on its own, so each has its own. */
export interface State {
  /** Highest server sequence number already applied. */
  cursor: number;
  /** Last hash this machine agreed with the server on, per relative path. Absent means never synced. */
  known: Record<string, string>;
  /** The synced list as of last cycle, to notice a skill being added to it. */
  skills?: string[];
  /**
   * Set once the folder syncs through a skills repository (`gitFileSync`): which one, and the hash this folder last agreed
   * with it on, per relative path. Kept apart from `known`, which is what it agreed with the service on: a folder that has
   * never synced through the repository has agreed nothing with it, so nothing in it reads as deleted there.
   */
  repository?: RepositoryState;
}

/** Every folder's `State`, keyed by the folder's absolute path. */
export type States = Record<string, State>;

/**
 * The settings, writing a template on first run. None when the file lacks an endpoint, which only happens if
 * someone edited it. Throws `RetiredMachineSetting` while it still has the `machine` field.
 */
export function loadSettingsOption(): Option.Option<Settings> {
  if (!existsSync(CONFIG_PATH)) {
    mkdirSync(JIVE_HOME, { recursive: true });
    writeFileSync(CONFIG_PATH, `${JSON.stringify({
      endpoint: "https://skill-sync.jive.sh",
      exclude: DEFAULT_EXCLUDE,
    }, Option.getOrNull(Option.none<never>()), 2)}\n`);
  }
  const settings = readJson<Partial<Settings> & { readonly machine?: unknown }>(CONFIG_PATH);
  const maybeMachine = Option.fromUndefinedOr(settings.machine);
  if (Option.isSome(maybeMachine)) throw new RetiredMachineSetting(CONFIG_PATH, maybeMachine.value);
  const maybeEndpoint = Option.filter(Option.fromUndefinedOr(settings.endpoint), (endpoint) => !EffectString.isEmpty(endpoint));
  return Option.map(maybeEndpoint, (endpoint) => ({
    endpoint,
    exclude: Option.getOrElse(Option.fromUndefinedOr(settings.exclude), () => DEFAULT_EXCLUDE),
  }));
}

/**
 * The settings, writing a template on first run. Undefined when the file lacks an endpoint, which only happens if
 * someone edited it. Throws `RetiredMachineSetting` while it still has the `machine` field.
 */
export function loadSettings(): Settings | undefined {
  return Option.getOrUndefined(loadSettingsOption());
}

/** Why the daemon cannot use the settings file (`loadSettingsOption` refused it or found no endpoint), or none when it can. */
export function settingsProblemOption(): Option.Option<string> {
  try {
    return Option.isNone(loadSettingsOption()) ? Option.some(`${CONFIG_PATH} needs an endpoint`) : Option.none();
  } catch (cause) {
    return Option.some(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Why the daemon cannot use the settings file (`loadSettings` refused it or found no endpoint), or undefined when it can. */
export function settingsProblem(): string | undefined {
  return Option.getOrUndefined(settingsProblemOption());
}

function readJson<T>(path: string): T {
  try {
    const text = readFileSync(path, "utf-8");
    return (path === CONFIG_PATH ? parseSettings(text) : JSON.parse(text)) as T;
  } catch (cause) {
    if (path === CONFIG_PATH) throw new Error(`${path}: ${String(cause)}`);
    return {} as T;
  }
}

/**
 * Every folder's sync state.
 *
 * Before folders were detected the file held one folder's `{ cursor, known }`, for the folder then named
 * by `skillsDir` in the settings. That state is carried over to that folder: dropping it would make the
 * folder look never-synced, and every file in it that differs from the server would become a conflict.
 */
export function loadStates(): States {
  const stored = readJson<Partial<State> & { folders?: States }>(STATE_PATH);
  const maybeFolders = Option.fromUndefinedOr(stored.folders);
  if (Option.isSome(maybeFolders)) return maybeFolders.value;
  const maybeLegacy = Option.all({
    folder: Option.fromUndefinedOr(readJson<{ skillsDir?: string }>(CONFIG_PATH).skillsDir),
    cursor: Option.fromUndefinedOr(stored.cursor),
    known: Option.fromUndefinedOr(stored.known),
  });
  return Option.match(maybeLegacy, {
    onNone: () => ({}),
    onSome: ({ folder, cursor, known }) => ({ [folder]: { cursor, known } }),
  });
}

/** The saved token, or none when this machine is signed out. */
export function loadTokenOption(): Option.Option<string> {
  return Option.fromUndefinedOr(readJson<{ token?: string }>(TOKEN_PATH).token);
}

/** The saved token, or undefined when this machine is signed out. */
export function loadToken(): string | undefined {
  return Option.getOrUndefined(loadTokenOption());
}

export function saveToken(token: string): void {
  mkdirSync(JIVE_HOME, { recursive: true });
  writeFileSync(TOKEN_PATH, `${JSON.stringify({ token }, Option.getOrNull(Option.none<never>()), 2)}\n`);
}

export function deleteToken(): void {
  rmSync(TOKEN_PATH, { force: true });
}

export function stateFor(states: States, folder: string): State {
  return Option.getOrElse(Option.fromUndefinedOr(states[folder]), () => {
    const created: State = { cursor: 0, known: {} };
    states[folder] = created;
    return created;
  });
}

export function saveStates(states: States): void {
  mkdirSync(JIVE_HOME, { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify({ folders: states }, Option.getOrNull(Option.none<never>()), 2)}\n`);
}

/**
 * A name ending in `.lock` is another program's lock, never an agent home, a skill or a skill's file.
 * Claude Code locks a path by creating an empty `<path>.lock` folder beside it and removing it when done;
 * counted as an agent home, `~/.claude-<name>.lock` was filled with skills and the lock could not be released.
 */
export const isLock = (name: string): boolean => name.endsWith(".lock");

export function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Whether the sync leaves a directory entry and everything under it alone: a hidden name, a lock, or a top-level name in `exclude`. */
const neverUploadedEntry = (input: { readonly entry: string; readonly top: boolean; readonly exclude: ReadonlyArray<string> }): boolean =>
  input.entry.startsWith(".") || isLock(input.entry) || (input.top && input.exclude.includes(input.entry));

/**
 * Whether the sync never uploads the file or folder at `relativePath` (relative to a synced folder, with either slash), by
 * the rule `listLocalFiles` walks by. The daemon's watcher asks it, so a change the sync would never upload, such as a
 * workflow's database under a skill's `.local`, starts no cycle. Pure.
 */
export const isNeverUploaded = (input: { readonly relativePath: string; readonly exclude: ReadonlyArray<string> }): boolean =>
  input.relativePath.split(/[\\/]/).filter((entry) => !EffectString.isEmpty(entry))
    .some((entry, depth) => neverUploadedEntry({ entry, top: depth === 0, exclude: input.exclude }));

/**
 * Every file under a synced folder, as paths relative to it with forward slashes.
 *
 * Normalised because the same skill synced from Windows and macOS must be one row, not two.
 */
export function listLocalFiles(folder: string, exclude: ReadonlyArray<string> = DEFAULT_EXCLUDE): string[] {
  if (!existsSync(folder)) return [];

  const found: string[] = [];
  const walk = (dir: string, top: boolean): void => {
    for (const entry of readdirSync(dir)) {
      if (neverUploadedEntry({ entry, top, exclude })) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, false);
      else found.push(relative(folder, full).split(sep).join("/"));
    }
  };
  walk(folder, true);
  return found.sort();
}
