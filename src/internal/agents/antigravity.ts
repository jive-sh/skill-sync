import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result, Schema } from "effect";
import type { AccountLimits, LocalUse, UsageWindow } from "../wire";
import { CLI_TIMEOUT_MS, SIGNED_OUT, isDirectory, parseJson, unknownShape, windowName, type AccountContext, type AccountReading, type AgentTool } from "./agent-tool";
import { runCommand } from "./command";

/**
 * Antigravity, Google's agent, through its command line `agy`. Its account is the command line's own sign-in,
 * kept in `~/.gemini/antigravity-cli`, which `agy` creates the first time it runs.
 *
 * - Account: `agy usage --json`, which agy's changelog documents as checking "account quota from the command line
 *   without starting a conversation" (added in 1.5.22), prints each quota group's buckets: the share left and when
 *   it resets. It names no account, so the account shows by its folder.
 * - This machine: not read; Antigravity keeps no per-session cost a published command reports.
 *
 * `agy` runs only when that folder already exists: run in a home without it, `agy` creates it, which would make an
 * account appear that nobody set up. skill-sync syncs no Antigravity skills folder.
 */
export const antigravity: AgentTool = {
  tool: "antigravity",
  skillsFolders: () => [],
  globalInstructions: () => [],
  accounts: (home) => isDirectory(join(home, ".gemini", "antigravity-cli")) ? [join(home, ".gemini")] : [],
  readAccount: (account, context) => readAntigravityAccount(account, context),
  readLocalUse: () => NOT_READ,
};

const NOT_READ: LocalUse = { state: "unknown", reason: "Antigravity's use on this computer is not read" };

async function readAntigravityAccount(_account: string, { home, now, findCommand }: AccountContext): Promise<AccountReading> {
  const command = findCommand({ name: "agy", also: [join(home, ".local", "bin", "agy")] });
  if (command === undefined) return { identity: null, limits: { state: "unknown", reason: "`agy` was not found" } };
  // `agy` reads `~/.gemini` from HOME; GEMINI_HOME, inherited, would point it at another sign-in than this folder's.
  const { GEMINI_HOME: _inherited, ...env } = process.env;
  const run = await runCommand({
    command,
    // `--no-server` keeps it from starting the shared CLI server, which would outlive the call.
    args: ["--no-server", "usage", "--json"],
    env: { ...env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    cwd: tmpdir(),
    timeoutMs: CLI_TIMEOUT_MS,
  });
  if (run.failure !== undefined) return { identity: null, limits: { state: "unknown", reason: `\`agy usage\` failed: ${run.failure}` } };
  if (run.status !== 0) {
    if (/please sign in/i.test(run.stderr)) return { identity: null, limits: SIGNED_OUT };
    if (/unexpected argument "usage"/.test(run.stderr)) return { identity: null, limits: { state: "unknown", reason: "`agy` is older than 1.5.22, which added `agy usage`" } };
    return { identity: null, limits: { state: "unknown", reason: `\`agy usage\` failed: ${run.stderr.trim().slice(0, 160) || `exit ${run.status}`}` } };
  }
  return { identity: null, limits: parseAgyUsage({ stdout: run.stdout, now }) };
}

/** `agy usage --json`'s answer, as agy 1.6 prints it: quota groups, each with buckets for its windows. */
const AgyUsage = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        buckets: Schema.optionalKey(Schema.Array(Schema.Struct({
          id: Schema.String,
          name: Schema.optionalKey(Schema.String),
          window: Schema.optionalKey(Schema.String),
          remaining_fraction: Schema.optionalKey(Schema.Finite),
          reset_time: Schema.optionalKey(Schema.String),
        }))),
      })),
    }),
  }),
});

/** The windows agy names, by length. */
const WINDOW_MINUTES: Readonly<Record<string, number>> = { "5h": 300, weekly: 7 * 24 * 60 };

/**
 * Each bucket with a share left is one limit, named by its window (`5-hour`, `weekly`) and, when there is more than
 * one quota group, by its group, as Claude's per-model limits are (`weekly Gemini Pro`). A bucket with no share left
 * reported (agy omits it when it does not know) is left out rather than shown as used up.
 */
export function parseAgyUsage(input: { readonly stdout: string; readonly now: number }): AccountLimits {
  const decoded = Schema.decodeUnknownResult(AgyUsage)(parseJson(input.stdout.trim()));
  if (Result.isFailure(decoded)) return unknownShape("`agy usage --json` output", decoded.failure.issue);
  if (decoded.success.status !== "SUCCESS") return { state: "unknown", reason: `\`agy usage\` answered ${decoded.success.status.slice(0, 40)}` };
  const groups = decoded.success.command.data.groups.filter((group) => (group.buckets ?? []).length > 0);
  const windows: UsageWindow[] = [];
  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.remaining_fraction === undefined) continue;
      const known = bucket.window === undefined ? undefined : WINDOW_MINUTES[bucket.window];
      const minutes = known === undefined ? null : known;
      const base = minutes === null && bucket.name !== undefined ? bucket.name.trim().toLowerCase() : windowName(minutes);
      const scope = groups.length > 1 && group.name !== undefined && group.name.trim() !== "" ? ` ${group.name.trim()}` : "";
      const resetsAt = bucket.reset_time === undefined ? NaN : Date.parse(bucket.reset_time);
      windows.push({
        name: base + scope,
        minutes,
        usedPercent: Math.round((1 - bucket.remaining_fraction) * 1000) / 10,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
      });
    }
  }
  if (windows.length === 0) return { state: "none", reason: "Antigravity reported no quota for this plan" };
  return { state: "reading", asOf: input.now, source: "account", windows };
}
