import { existsSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Option, Result, Schema } from "effect";
import type { AccountLimits, LocalUse } from "../wire";
import { CLI_TIMEOUT_MS, DAY_MS, PERIOD_DAYS, USD_MICROS, homesNamed, inSessionOrder, isDirectory, mapGet, noneIdentity, parseJson, unknownShape, windowName, type AgentTool } from "./agent-tool";
import { askJsonRpc, type RpcResponse } from "./command";

/**
 * Grok. Each account is a `GROK_HOME` (`~/.grok`, `~/.grok-<name>`), and Grok's docs name its `skills`
 * folder as where it reads a user's skills. Grok also reads `~/.agents/skills`, undocumented; a skill in
 * both loads once, from the Grok home (checked with `grok inspect`, Grok 1.0.70).
 *
 * - Account: the plan allowance comes from `grok agent stdio`, the same way Grok's `/usage` screen gets it
 *   (`readGrokLimits`). `grok` has no command that says who is signed in, so no account is shown.
 * - This machine: what `grok usage <session-id>` prints, the command Grok's docs say to use instead of
 *   reading session files: each session's token and cost totals (`costUsdTicks`, 10^10 per US dollar),
 *   summed over sessions active in the last `PERIOD_DAYS` days. A session's totals include history it
 *   inherited by resume or fork, so a fork counts that part twice.
 */
export const grok: AgentTool = {
  tool: "grok",
  skillsFolders: (home) => homesNamed(home, "grok").map((account) => join(account, "skills")),
  globalInstructions: () => [],
  accounts: (home) => homesNamed(home, "grok"),
  readAccount: async (account, { home, now }) => ({ identity: noneIdentity, limits: await readGrokLimits({ account, home, now }) }),
  readLocalUse: (account, _home, now) => readGrok(account, now),
};

// ── The account ─────────────────────────────────────────────────────────────────────────────────────

const REQUEST_BILLING = 2;

/**
 * `_x.ai/billing`'s answer, as Grok 1.0.70 gives it (its `extensions/billing.rs`): the share of the plan's
 * allowance used in the current period, which is a week on SuperGrok plans.
 */
const BillingAnswer = Schema.Struct({
  config: Schema.Struct({
    creditUsagePercent: Schema.Finite,
    currentPeriod: Schema.Struct({ start: Schema.String, end: Schema.String }),
  }),
});

/**
 * The plan allowance, as Grok's `/usage` screen shows it: that screen asks the agent `_x.ai/billing` over the
 * Agent Client Protocol, so this asks the same of `grok agent stdio`, which fetches it from grok.com with the
 * account's own sign-in. Undocumented, so a changed answer reads as unknown rather than as a guess.
 */
async function readGrokLimits(input: { readonly account: string; readonly home: string; readonly now: number }): Promise<AccountLimits> {
  const command = join(input.account, "bin", "grok");
  if (!existsSync(command)) return { state: "unknown", reason: `Grok's command is not at ${command}` };
  const asked = await askJsonRpc({
    name: "grok agent stdio",
    command,
    args: ["agent", "--no-leader", "stdio"],
    env: { ...process.env, GROK_HOME: input.account },
    cwd: input.home,
    timeoutMs: CLI_TIMEOUT_MS,
    messages: [
      { id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { id: REQUEST_BILLING, method: "_x.ai/billing", params: {} },
    ],
  });
  if (asked.kind === "failed") return { state: "unknown", reason: asked.reason };
  return Option.match(mapGet(asked.answers, REQUEST_BILLING), {
    onNone: () => ({ state: "unknown", reason: "`_x.ai/billing` answer was missing" }),
    onSome: (answer) => parseBillingAnswer(answer, input.now),
  });
}

export function parseBillingAnswer(answer: RpcResponse, now: number): AccountLimits {
  const maybeError = Option.fromUndefinedOr(answer.error);
  if (Option.isSome(maybeError)) return { state: "unknown", reason: `\`_x.ai/billing\` failed: ${maybeError.value.message.slice(0, 160)}` };
  const decoded = Schema.decodeUnknownResult(BillingAnswer)(answer.result);
  if (Result.isFailure(decoded)) return unknownShape("Grok's `_x.ai/billing` answer", decoded.failure.issue);
  const { creditUsagePercent, currentPeriod } = decoded.success.config;
  const start = Date.parse(currentPeriod.start);
  const end = Date.parse(currentPeriod.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { state: "unknown", reason: "Grok's `_x.ai/billing` answer changed shape: its period's start or end is not a time" };
  }
  const minutes = Math.round((end - start) / 60_000);
  return {
    state: "reading",
    asOf: now,
    source: "account",
    windows: [{ name: windowName(minutes), minutes, usedPercent: creditUsagePercent, resetsAt: end }],
  };
}

// ── This machine ────────────────────────────────────────────────────────────────────────────────────

const GrokUsage = Schema.Struct({
  sessionId: Schema.String,
  updatedAt: Schema.String,
  session: Schema.Struct({ costUsdTicks: Schema.Finite, totalTokens: Schema.Finite }),
});
const TICKS_PER_USD = 1e10;
/** `grok usage` reads one session's file and exits; this bounds a hung one. */
const COMMAND_TIMEOUT_MS = 10_000;

export type SessionTotals =
  | { readonly kind: "totals"; readonly usd: number; readonly updatedAt: number }
  /** A session with no turn yet: `grok usage` exits 1 saying "No usage recorded". */
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly reason: string };

/** A session's totals are fetched again only when its directory changed: each `grok usage` run takes most of a second. */
const sessionCache = new Map<string, { readonly modifiedAt: number; readonly totals: SessionTotals }>();

function readGrok(account: string, now: number): LocalUse {
  const command = join(account, "bin", "grok");
  const sessions = sessionDirs(join(account, "sessions"), now - PERIOD_DAYS * DAY_MS);
  if (sessions.length === 0) return { state: "none" };
  if (!existsSync(command)) return { state: "unknown", reason: `Grok's command is not at ${command}` };

  const totals: (Extract<SessionTotals, { kind: "totals" }> & { readonly id: string })[] = [];
  for (const session of sessions) {
    const maybeCached = Option.filter(mapGet(sessionCache, session.path), (entry) => entry.modifiedAt === session.modifiedAt);
    const result = Option.match(maybeCached, {
      onSome: (entry) => entry.totals,
      onNone: () => runGrokUsage(command, account, session.id),
    });
    // A failure is asked again next time rather than kept until the session changes.
    if (result.kind !== "failed") sessionCache.set(session.path, { modifiedAt: session.modifiedAt, totals: result });
    if (result.kind === "failed") return { state: "unknown", reason: result.reason };
    if (result.kind === "totals") totals.push({ ...result, id: session.id });
  }
  if (totals.length === 0) return { state: "none" };
  return {
    state: "spend",
    periodDays: PERIOD_DAYS,
    ...USD_MICROS,
    sessions: inSessionOrder(totals.map((session) => ({ id: session.id, amount: Math.round(session.usd * 10 ** USD_MICROS.exponent), lastActiveAt: session.updatedAt }))),
    partial: false,
    provider: Option.getOrNull(Option.none<"bedrock">()),
  };
}

/**
 * Sessions active since `since`: `sessions/<encoded working directory>/<session id>/`, whose modification
 * time moves whenever Grok writes the session's files.
 */
function sessionDirs(dir: string, since: number): { readonly id: string; readonly path: string; readonly modifiedAt: number }[] {
  if (!isDirectory(dir)) return [];
  return readdirSync(dir).flatMap((project) => {
    const projectDir = join(dir, project);
    if (!isDirectory(projectDir)) return [];
    return readdirSync(projectDir).flatMap((id) => {
      const path = join(projectDir, id);
      if (!/^[0-9a-f-]{36}$/i.test(id) || !isDirectory(path)) return [];
      const modifiedAt = statSync(path).mtimeMs;
      return modifiedAt >= since ? [{ id, path, modifiedAt }] : [];
    });
  });
}

export function runGrokUsage(command: string, account: string, sessionId: string): SessionTotals {
  const run = spawnSync(command, ["usage", sessionId], {
    env: { ...process.env, GROK_HOME: account },
    encoding: "utf-8",
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (run.status === 0) return parseGrokUsage(run.stdout);
  const stderr = Option.getOrElse(Option.fromNullishOr(run.stderr), () => "").trim();
  if (stderr.includes("No usage recorded")) return { kind: "empty" };
  const detail = Option.getOrElse(
    Option.map(Option.fromUndefinedOr(run.error), (error) => error.message),
    () => stderr.slice(0, 160) || `exit ${run.status}`,
  );
  return { kind: "failed", reason: `\`grok usage\` failed: ${detail}` };
}

export function parseGrokUsage(stdout: string): SessionTotals {
  const decoded = Schema.decodeUnknownResult(GrokUsage)(Option.getOrUndefined(parseJson(stdout)));
  if (Result.isFailure(decoded)) {
    const reading = unknownShape("`grok usage` output", decoded.failure.issue);
    return { kind: "failed", reason: reading.state === "unknown" ? reading.reason : "" };
  }
  const updatedAt = Date.parse(decoded.success.updatedAt);
  if (!Number.isFinite(updatedAt)) return { kind: "failed", reason: "`grok usage` output changed shape: updatedAt is not a time" };
  return { kind: "totals", usd: decoded.success.session.costUsdTicks / TICKS_PER_USD, updatedAt };
}
