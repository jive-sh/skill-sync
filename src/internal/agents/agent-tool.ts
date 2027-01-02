import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { Array as EffectArray, Option, SchemaIssue } from "effect";
import { isLock } from "../config";
import type { AccountIdentity, AccountLimits, AccountUsage, LocalUse, SessionUse, UsageWindow } from "../wire";

export const noneIdentity: AccountUsage["identity"] = Option.getOrNull(Option.none<AccountIdentity>());
export const noneString: AccountIdentity["plan"] = Option.getOrNull(Option.none<string>());

export const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> =>
  Option.fromUndefinedOr(map.get(key));

export const recordGet = <V>(record: Readonly<Record<string, V>>, key: string): Option.Option<V> =>
  Option.fromUndefinedOr(record[key]);

export const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr);

/**
 * Where one coding agent skill-sync syncs skills for (Claude Code, Codex, Grok, Antigravity) reads a user's skills.
 *
 * Everything skill-sync knows about where one agent finds skills lives in that agent's implementation, so supporting
 * an agent is one new file and one line in `AGENT_SKILLS`, and no other code tests a folder name to tell agents apart.
 */
export interface AgentSkills {
  /**
   * The skills folders this agent reads a user's skills from on this machine, whether or not they exist
   * yet: a folder that is ticked on the dashboard and missing is created.
   */
  skillsFolders(home: string): string[];
  /**
   * The global instruction files, one per account, in which skill-sync keeps pointers to the skills synced into a
   * skills folder (`global-instructions.ts`). Empty for an agent that finds skills without them, or whose user
   * writes that file themselves.
   */
  globalInstructions(home: string): ReadonlyArray<GlobalInstructions>;
}

/**
 * An agent whose accounts skill-sync also reads (Claude Code, Codex, Grok): which of them are on this machine, and how
 * much each has used. Such an agent is also one line in `AGENT_TOOLS`.
 */
export interface AgentTool extends AgentSkills {
  readonly tool: AccountUsage["tool"];
  /** This tool's account folders in `home`, as absolute paths. */
  accounts(home: string): string[];
  /**
   * Who the account is and its plan limits, asked of the tool's own CLI, which makes the authenticated
   * call to its service; from the tool's saved record of its last fetch when the CLI cannot be run. Each
   * call runs the CLI, so callers cache the result (`readUsage`).
   */
  readAccount(account: string, context: AccountContext): Promise<AccountReading>;
  /** What this machine's sessions of the account used, from the files the tool writes for itself. */
  readLocalUse(account: string, home: string, now: number): LocalUse;
}

/** One account's global instruction file, read at the start of every session, and the skills folder its pointers name. */
export interface GlobalInstructions {
  readonly file: string;
  readonly skillsFolder: string;
  /** Files the tool reads instead of `file` while one of them is not empty. */
  readonly overriddenBy: ReadonlyArray<string>;
}

/** What reading an account needs: the home it is in, the time, and where a CLI is (`findCommand` outside tests). */
export interface AccountContext {
  readonly home: string;
  readonly now: number;
  /** A report must contact the provider. Never fall back to session files for this read. */
  readonly liveOnly?: { readonly signal: AbortSignal };
  /** The path of a command, or undefined when it is not installed; `also` lists paths to try after the usual ones. */
  readonly findCommand: (input: { readonly name: string; readonly also?: ReadonlyArray<string> }) => string | undefined;
}

/** What a tool's CLI says about one account. */
export interface AccountReading {
  readonly identity: AccountUsage["identity"];
  readonly limits: AccountLimits;
}

/** Sessions are counted over this many days: Claude Code deletes session files older than 30 days by default. */
export const PERIOD_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Each session's cost goes out in millionths of a dollar: rounded to cents one by one, a few hundred sessions
 * would add up to a total off by dollars.
 */
export const USD_MICROS = { currency: "USD", exponent: 6 } as const;

/**
 * Sessions in one order whatever order their files were listed in: the daemon sends usage again only when its text
 * changes, so an order that varies between readings would resend unchanged figures.
 */
export const inSessionOrder = (sessions: ReadonlyArray<SessionUse>): ReadonlyArray<SessionUse> =>
  [...sessions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** A CLI asked for an account's limits gets this long to answer. */
export const CLI_TIMEOUT_MS = 30_000;

const formatIssue = SchemaIssue.makeFormatterDefault();

/** A record that failed to decode: what failed, on one line, so the dashboard can say why it shows nothing. */
export const unknownShape = (what: string, issue: SchemaIssue.Issue): { readonly state: "unknown"; readonly reason: string } =>
  ({ state: "unknown", reason: `${what} changed shape: ${formatIssue(issue).replace(/\s+/g, " ").slice(0, 160)}` });

/** A limit's name from its length, the same for every tool: `5-hour`, `weekly`. */
export const windowName = (minutes: UsageWindow["minutes"]): string =>
  Option.match(Option.fromNullOr(minutes), {
    onNone: () => "limit",
    onSome: (value) =>
      value === 7 * 24 * 60 ? "weekly"
        : value === 24 * 60 ? "daily"
        : value % (24 * 60) === 0 ? `${value / (24 * 60)}-day`
        : value % 60 === 0 ? `${value / 60}-hour`
        : `${value}-minute`,
  });

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export const parseJson = (line: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(line));
  } catch {
    return Option.none();
  }
};

/**
 * A file's whole lines, last first, reading at most `limit` bytes back from its end. Lines longer than
 * `maxLine` bytes are skipped: holding a multi-megabyte line while reading backwards would copy it once
 * per chunk read, and the lines wanted here are a few hundred bytes.
 */
export function* linesFromEnd(path: string, limit: number, maxLine = 1024 * 1024): Generator<string> {
  const CHUNK = 64 * 1024;
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const stop = Math.max(0, size - limit);
    let position = size;
    // The start of a line whose line break has not been read yet, since reading goes backwards.
    let carry = Buffer.alloc(0);
    // The line being read is longer than `maxLine`; its bytes are dropped until its start is found.
    let oversized = false;
    while (position > stop) {
      const length = Math.min(CHUNK, position - stop);
      position -= length;
      const chunk = Buffer.alloc(length);
      readSync(fd, chunk, 0, length, position);
      const buffer = Buffer.concat([chunk, carry]);
      // Splitting on the newline byte is safe in UTF-8: it never occurs inside a multi-byte character.
      let end = buffer.length;
      for (let index = buffer.length - 1; index >= 0; index--) {
        if (buffer.readUInt8(index) !== 0x0a) continue;
        const line = buffer.subarray(index + 1, end).toString("utf-8").trim();
        if (!oversized && line !== "") yield line;
        oversized = false;
        end = index;
      }
      carry = buffer.subarray(0, end);
      if (carry.length > maxLine) {
        carry = Buffer.alloc(0);
        oversized = true;
      }
    }
    // The file's first line. When the search stopped short of the start, what is left is part of a line.
    const first = carry.toString("utf-8").trim();
    if (stop === 0 && !oversized && first !== "") yield first;
  } finally {
    closeSync(fd);
  }
}

/** The directories in `home` named `.<name>` or `.<name>-<suffix>`, never a lock: one tool's account folders. */
export function homesNamed(home: string, name: string): string[] {
  return readdirSync(home)
    .filter((entry) => (entry === `.${name}` || entry.startsWith(`.${name}-`)) && !isLock(entry))
    .map((entry) => join(home, entry))
    .filter(isDirectory)
    .sort();
}
