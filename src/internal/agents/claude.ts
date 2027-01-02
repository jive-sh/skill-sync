import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Array as EffectArray, Option, Record, Result, Schema, SchemaIssue } from "effect";
import type { AccountIdentity, AccountLimits, AccountUsage, LocalUse, Money, UsageWindow } from "../wire";
import {
  CLI_TIMEOUT_MS, DAY_MS, PERIOD_DAYS, USD_MICROS, captureAt, homesNamed, inSessionOrder, isDirectory, linesFromEnd, mapGet, noneIdentity, noneString, parseJson, recordGet, unknownShape, windowName,
  type AccountContext, type AccountReading, type AgentTool,
} from "./agent-tool";
import { runCommand } from "./command";

/**
 * Claude Code. Each account is a `CLAUDE_CONFIG_DIR` (`~/.claude`, `~/.claude-<name>`), and reads its
 * user skills from the `skills` folder inside it.
 *
 * - Account: `claude auth status` says who is signed in (email, organization, plan), and `claude -p /usage`
 *   prints the plan limits Claude Code fetches from Anthropic for the account, which count every
 *   machine's use. Neither starts a model turn. When `claude` cannot be found or fails, the limits come
 *   from the plan usage Claude Code last fetched and keeps in the account's `.claude.json`
 *   (`cachedUsageUtilization`, refreshed about every five minutes while a session runs), and who is
 *   signed in from the same file's `oauthAccount`.
 * - This machine: Claude Code computes each session's cost locally from token counts at list price, the
 *   figure `/usage` shows as a session's total cost (https://code.claude.com/docs/en/costs), and saves it
 *   as a `cost-state` line in the session's file under `projects/`. The sum over recent sessions is the
 *   machine's use of the account, whatever the plan.
 *
 * No credential file is read: the CLI makes the authenticated calls. `/usage`'s text and both files are
 * not published formats, so a shape this code does not recognise is reported as `unknown`.
 */
export const claude: AgentTool = {
  tool: "claude",
  skillsFolders: (home) => homesNamed(home, "claude").map((account) => join(account, "skills")),
  // Each account's CLAUDE.md is the user's own, written by hand; skill-sync never writes it.
  globalInstructions: () => [],
  accounts: (home) => homesNamed(home, "claude"),
  readAccount: (account, context) => readClaudeAccount(account, context),
  readLocalUse: (account, home, now) => readClaudeLocalUse(account, home, now),
};

/**
 * The default account keeps its state in `~/.claude.json`, beside its folder rather than in it; an
 * account given its own `CLAUDE_CONFIG_DIR` keeps it inside that folder.
 */
export function claudeStatePath(accountPath: string, home: string): string {
  return accountPath === join(home, ".claude") ? join(home, ".claude.json") : join(accountPath, ".claude.json");
}

/**
 * The `CLAUDE_CONFIG_DIR` a `claude` call for the account needs: none for the default account. Setting it, even to
 * `~/.claude`, moves the account's state from `~/.claude.json` into the folder and makes Claude Code look for its
 * sign-in under a keychain entry named with a hash of the folder, which the default sign-in never wrote, so every
 * call answers "Not logged in".
 */
export function claudeConfigDirEnv(accountPath: string, home: string): { readonly CLAUDE_CONFIG_DIR?: string } {
  return accountPath === join(home, ".claude") ? {} : { CLAUDE_CONFIG_DIR: accountPath };
}

const accountUsesBedrock = (accountPath: string): boolean => {
  const settingsPath = join(accountPath, "settings.json");
  return existsSync(settingsPath) && settingsUseBedrock(readFileSync(settingsPath, "utf-8"));
};

// ── The account ─────────────────────────────────────────────────────────────────────────────────────

async function readClaudeAccount(accountPath: string, { home, now, findCommand, liveOnly }: AccountContext): Promise<AccountReading> {
  const maybeLiveOnly = Option.fromUndefinedOr(liveOnly);
  const fallback = (reason: string): AccountReading => Option.isSome(maybeLiveOnly)
    ? { identity: noneIdentity, limits: { state: "unknown", reason } }
    : savedAccount(accountPath, home, reason);
  if (accountUsesBedrock(accountPath)) {
    return { identity: noneIdentity, limits: { state: "none", reason: "Amazon Bedrock has no plan limits" } };
  }
  const maybeCommand = Option.fromUndefinedOr(findCommand({ name: "claude", also: [join(home, ".claude", "local", "claude")] }));
  if (Option.isNone(maybeCommand)) return fallback("`claude` was not found");
  const command = maybeCommand.value;
  const { CLAUDE_CONFIG_DIR: _inherited, ...env } = Record.getSomes(Record.map(process.env, Option.fromUndefinedOr));
  const run = (args: ReadonlyArray<string>) => runCommand({
    command,
    args,
    env: { ...env, ...claudeConfigDirEnv(accountPath, home), DISABLE_AUTOUPDATER: "1" },
    // Away from any project, so no project's settings or hooks apply.
    cwd: tmpdir(),
    timeoutMs: CLI_TIMEOUT_MS,
    ...(Option.isSome(maybeLiveOnly) ? { signal: maybeLiveOnly.value.signal } : {}),
  });
  const [auth, usage] = await Promise.all([
    run(["auth", "status"]),
    // Not saved as a session, so it adds nothing to the account's session files or to this machine's use.
    run(["-p", "/usage", "--no-session-persistence"]),
  ]);
  // Signed out, it still prints its JSON, and exits 1.
  const maybeAuthFailure = Option.fromUndefinedOr(auth.failure);
  const maybeStatus = Option.isNone(maybeAuthFailure) ? Option.some(parseAuthStatus(auth.stdout)) : Option.none<AuthStatus>();
  if (Option.isNone(maybeStatus) || (maybeStatus.value.kind === "changed" && auth.status !== 0)) {
    const detail = Option.getOrElse(maybeAuthFailure, () => auth.stderr.trim().slice(0, 160) || `exit ${auth.status}`);
    return fallback(`\`claude auth status\` failed: ${detail}`);
  }
  const status = maybeStatus.value;
  if (status.kind === "changed") return { identity: noneIdentity, limits: status.limits };
  if (status.kind === "signedOut") return { identity: noneIdentity, limits: { state: "none", reason: "signed out" } };
  if (status.kind === "noPlan") return { identity: status.identity, limits: { state: "none", reason: status.reason } };
  const maybeUsageFailure = Option.fromUndefinedOr(usage.failure);
  if (Option.isSome(maybeUsageFailure) || usage.status !== 0) {
    const detail = Option.getOrElse(maybeUsageFailure, () => usage.stderr.trim().slice(0, 160) || `exit ${usage.status}`);
    const saved = fallback(`\`claude -p /usage\` failed: ${detail}`);
    return { identity: status.identity, limits: saved.limits };
  }
  return { identity: status.identity, limits: parseUsageOutput(usage.stdout, now) };
}

const AuthStatus = Schema.Struct({
  loggedIn: Schema.Boolean,
  authMethod: Schema.optionalKey(Schema.String),
  apiProvider: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  orgId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type AuthStatus =
  | { readonly kind: "subscription"; readonly identity: AccountIdentity }
  /** Signed in another way (an API key, a cloud provider): no plan limits to read. */
  | { readonly kind: "noPlan"; readonly identity: AccountUsage["identity"]; readonly reason: string }
  | { readonly kind: "signedOut" }
  | { readonly kind: "changed"; readonly limits: AccountLimits };

/** What `claude auth status` prints: JSON naming the sign-in method, and for claude.ai the account. */
export function parseAuthStatus(stdout: string): AuthStatus {
  const decoded = Schema.decodeUnknownResult(AuthStatus)(Option.getOrUndefined(parseJson(stdout.trim())));
  if (Result.isFailure(decoded)) return { kind: "changed", limits: unknownShape("`claude auth status` output", decoded.failure.issue) };
  const status = decoded.success;
  if (!status.loggedIn) return { kind: "signedOut" };
  const maybeIdentity = Option.flatMap(Option.fromNullishOr(status.orgId), (id) =>
    Option.map(Option.fromNullishOr(status.email), (email): AccountIdentity => ({
      id,
      email,
      plan: Option.getOrNull(Option.fromNullishOr(status.subscriptionType)),
    })),
  );
  if (status.authMethod !== "claude.ai" || Option.isNone(maybeIdentity)) {
    const method = Option.getOrElse(
      Option.orElse(Option.fromUndefinedOr(status.authMethod), () => Option.fromUndefinedOr(status.apiProvider)),
      () => "an API key",
    );
    return { kind: "noPlan", identity: Option.getOrNull(maybeIdentity), reason: `signed in with ${method}: no plan limits` };
  }
  return { kind: "subscription", identity: maybeIdentity.value };
}

/**
 * One limit line of `/usage`, as Claude Code 2.1.316 prints it:
 * `Current week (all models): 21% used · resets Nov 3 at 4pm (America/Los_Angeles)`, and 2.1.326:
 * `Current week (Fable): 0% used · resets Nov 18, 12am (UTC)`. 2.1.346 adds how far the window has run before
 * the reset: `Current session: 11% used · 19m of 5h · resets Dec 22 at 9am (America/Los_Angeles)` and
 * `Current week (all models): 53% used · day 1 of 7 · resets Dec 28 at 8am (America/Los_Angeles)`; that part is
 * skipped, since the reset time says the same. The zone is the machine's IANA zone. The reset part is absent while
 * no window is running.
 */
const USAGE_LINE = /^Current (session|day|week|month)(?: \(([^)]+)\))?: (\d+(?:\.\d+)?)% used(?: · (?!resets )[^·]+)*(?: · resets (.+) \(([^()]+)\))?$/;

/** The plan limits `claude -p /usage` prints, each line one limit. */
export function parseUsageOutput(stdout: string, now: number): AccountLimits {
  const windows: UsageWindow[] = [];
  for (const raw of stdout.split("\n")) {
    const maybeMatch = Option.fromNullOr(USAGE_LINE.exec(raw.trim()));
    if (Option.isNone(maybeMatch)) continue;
    const match = maybeMatch.value;
    const maybePeriod = captureAt(match, 1);
    const maybeUsed = captureAt(match, 3);
    if (Option.isNone(maybePeriod) || Option.isNone(maybeUsed)) continue;
    const period = maybePeriod.value;
    const maybeScope = captureAt(match, 2);
    const maybeResets = captureAt(match, 4);
    const maybeTimeZone = captureAt(match, 5);
    // A session is Claude's 5-hour limit.
    const maybeMinutes = period === "session" ? Option.some(300)
      : period === "day" ? Option.some(24 * 60)
      : period === "week" ? Option.some(7 * 24 * 60)
      : Option.none<number>();
    let maybeResetsAt: Option.Option<number> = Option.none();
    if (Option.isSome(maybeResets) && Option.isSome(maybeTimeZone)) {
      const maybeParsed = parseResetTimeOption({ text: maybeResets.value, timeZone: maybeTimeZone.value, now });
      if (Option.isNone(maybeParsed)) {
        return { state: "unknown", reason: `\`claude /usage\` changed shape: reset time "${maybeResets.value} (${maybeTimeZone.value})"` };
      }
      maybeResetsAt = maybeParsed;
    }
    const minutes = Option.getOrNull(maybeMinutes);
    const base = period === "month" ? "monthly" : windowName(minutes);
    const name = Option.match(Option.filter(maybeScope, (scope) => scope !== "all models"), {
      onNone: () => base,
      onSome: (scope) => `${base} ${scope}`,
    });
    windows.push({ name, minutes, usedPercent: Number(maybeUsed.value), resetsAt: Option.getOrNull(maybeResetsAt) });
  }
  if (windows.length === 0) {
    return { state: "unknown", reason: `\`claude /usage\` changed shape: no "Current …: N% used" line in "${stdout.trim().slice(0, 120)}"` };
  }
  return { state: "reading", asOf: now, source: "account", windows };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/**
 * `Nov 3 at 4pm`, `Nov 1 at 3:40am`, `Nov 3, 2027 at 4pm` (2.1.316), `Nov 18, 6am`, `Nov 17, 1:09pm`
 * (2.1.326), or a time alone for later today.
 */
const RESET_TIME = /^(?:([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))?(?: at |, ))?(\d{1,2})(?::(\d{2}))?(am|pm)$/;

function parseResetTimeOption(input: { readonly text: string; readonly timeZone: string; readonly now: number }): Option.Option<number> {
  const maybeMatch = Option.fromNullOr(RESET_TIME.exec(input.text.trim()));
  if (Option.isNone(maybeMatch)) return Option.none();
  const match = maybeMatch.value;
  const maybeMonthName = captureAt(match, 1);
  const maybeDay = captureAt(match, 2);
  const maybeYear = captureAt(match, 3);
  const maybeHour12 = captureAt(match, 4);
  const maybeMinute = captureAt(match, 5);
  const maybeMeridiem = captureAt(match, 6);
  if (Option.isNone(maybeHour12) || Option.isNone(maybeMeridiem)) return Option.none();
  const hour = (Number(maybeHour12.value) % 12) + (maybeMeridiem.value === "pm" ? 12 : 0);
  const minute = Number(Option.getOrElse(maybeMinute, () => "0"));
  const maybeToday = wallClock(input.now, input.timeZone);
  if (Option.isNone(maybeToday)) return Option.none();
  const today = maybeToday.value;
  const at = (y: number, m: number, d: number) => zonedTime({ year: y, month: m, day: d, hour, minute, timeZone: input.timeZone });
  if (Option.isNone(maybeMonthName)) {
    return Option.flatMap(at(today.year, today.month, today.day), (sameDay) =>
      sameDay >= input.now - 60_000 ? Option.some(sameDay) : at(today.year, today.month, today.day + 1),
    );
  }
  const month = MONTHS.indexOf(maybeMonthName.value);
  if (month === -1 || Option.isNone(maybeDay)) return Option.none();
  const day = Number(maybeDay.value);
  if (Option.isSome(maybeYear)) return at(Number(maybeYear.value), month, day);
  const candidates = [today.year - 1, today.year, today.year + 1].flatMap((y) => Option.toArray(at(y, month, day)));
  return Option.map(EffectArray.head(candidates), (first) =>
    candidates.reduce((best, candidate) => Math.abs(candidate - input.now) < Math.abs(best - input.now) ? candidate : best, first),
  );
}

/**
 * A reset time as `/usage` prints it, a wall-clock time in a named time zone, in milliseconds since the
 * epoch. Without a year, the year that puts it nearest to now; without a date, the next such time.
 * Undefined when it is not in that form or the zone is unknown.
 */
export function parseResetTime(input: { readonly text: string; readonly timeZone: string; readonly now: number }): number | undefined {
  return Option.getOrUndefined(parseResetTimeOption(input));
}

/** The date and time in a time zone at an instant; month counted from 0, as `Date.UTC` takes it. None for an unknown zone. */
function wallClock(at: number, timeZone: string): Option.Option<{ year: number; month: number; day: number; hour: number; minute: number; second: number }> {
  let formatted: Intl.DateTimeFormatPart[];
  try {
    formatted = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(new Date(at));
  } catch {
    return Option.none();
  }
  const parts = Object.fromEntries(formatted.map((part) => [part.type, Number(part.value)]));
  return Option.map(
    Option.all({
      year: recordGet(parts, "year"),
      month: recordGet(parts, "month"),
      day: recordGet(parts, "day"),
      hour: recordGet(parts, "hour"),
      minute: recordGet(parts, "minute"),
      second: recordGet(parts, "second"),
    }),
    (clock) => ({ ...clock, month: clock.month - 1 }),
  );
}

/** The instant a wall-clock time in a time zone names: its UTC reading, moved by the zone's offset at that instant. */
function zonedTime(input: { year: number; month: number; day: number; hour: number; minute: number; timeZone: string }): Option.Option<number> {
  const asUtc = Date.UTC(input.year, input.month, input.day, input.hour, input.minute);
  const offsetAt = (instant: number): Option.Option<number> =>
    Option.map(
      wallClock(instant, input.timeZone),
      (clock) => Date.UTC(clock.year, clock.month, clock.day, clock.hour, clock.minute, clock.second) - Math.floor(instant / 1000) * 1000,
    );
  return Option.flatMap(offsetAt(asUtc), (firstOffset) => {
    const guess = asUtc - firstOffset;
    // Across a daylight-saving change the offset at the guess can differ from the one first assumed.
    return Option.map(offsetAt(guess), (secondOffset) => asUtc - secondOffset);
  });
}

/** The account as the account's `.claude.json` last recorded it, for when the CLI cannot be asked. */
function savedAccount(accountPath: string, home: string, why: string): AccountReading {
  const statePath = claudeStatePath(accountPath, home);
  if (!existsSync(statePath)) return { identity: noneIdentity, limits: { state: "unknown", reason: why } };
  const saved = parseClaudeState(readFileSync(statePath, "utf-8"));
  const limits: AccountLimits = saved.limits.state === "reading" ? { ...saved.limits, cliFailure: why }
    : saved.limits.state === "none" ? { state: "unknown", reason: why }
    : saved.limits;
  return { identity: saved.identity, limits };
}

// ── This machine's use ──────────────────────────────────────────────────────────────────────────────

function readClaudeLocalUse(accountPath: string, _home: string, now: number): LocalUse {
  const projects = join(accountPath, "projects");
  const files = [...sessionFilesSince(projects, now - PERIOD_DAYS * DAY_MS)];
  forgetOtherSessionFiles(projects, new Set(files.map((file) => file.path)));
  return estimateSpend({ sessions: files.map(latestSessionCost), bedrockSetting: accountUsesBedrock(accountPath), now });
}

/** How far back from its end a session file is searched for its cost. Claude Code writes it last, on leaving the session. */
const CLAUDE_TAIL_BYTES = 16 * 1024 * 1024;

/**
 * True when the account's `settings.json` turns on Bedrock: the `/setup-bedrock` wizard writes
 * `CLAUDE_CODE_USE_BEDROCK` to its `env` block (https://code.claude.com/docs/en/amazon-bedrock), and
 * `CLAUDE_CODE_USE_MANTLE` selects Bedrock's Mantle endpoint. Set only in a shell, it is invisible here;
 * the model IDs in the account's sessions then say Bedrock instead.
 */
const decodeSettingsWithEnv = Schema.decodeUnknownOption(Schema.Struct({ env: Schema.Record(Schema.String, Schema.Unknown) }));

export function settingsUseBedrock(text: string): boolean {
  const maybeEnv = Option.flatMap(parseJson(text), decodeSettingsWithEnv);
  return Option.exists(maybeEnv, ({ env }) =>
    [recordGet(env, "CLAUDE_CODE_USE_BEDROCK"), recordGet(env, "CLAUDE_CODE_USE_MANTLE")].some((maybeValue) =>
      Option.exists(maybeValue, (value) => value === true || (typeof value === "string" && /^(1|true)$/i.test(value.trim()))),
    ),
  );
}

/**
 * Bedrock's model IDs: a cross-region inference profile (`us.anthropic.claude-opus-4-8`, with `us-gov.`, `eu.`,
 * `apac.`, `jp.`, `au.` or `global.`), a Mantle or foundation model ID (`anthropic.claude-haiku-4-5`), or an
 * application inference profile ARN (`arn:aws:bedrock:…`), per https://code.claude.com/docs/en/amazon-bedrock.
 * An Anthropic API model ID (`claude-opus-5-5`) has no `anthropic.` prefix.
 */
export const isBedrockModelId = (model: string): boolean =>
  /^(?:(?:us|us-gov|eu|apac|jp|au|global)\.)?anthropic\./.test(model) || /^arn:aws[a-z-]*:bedrock:/.test(model);

/** What one session file says the session cost, as of its last save. */
export type SessionCost =
  | { readonly kind: "cost"; readonly sessionId: string; readonly costUsd: number; readonly lastActiveAt: number; readonly partial: boolean; readonly models: ReadonlyArray<string> }
  | { readonly kind: "none" }
  | { readonly kind: "changed"; readonly issue: SchemaIssue.Issue };

/** Session files written to since `since`: `projects/<project>/<session id>.jsonl`. Subagents' files are a level deeper and hold no cost. */
function* sessionFilesSince(projects: string, since: number): Generator<{ readonly path: string; readonly modifiedAt: number }> {
  if (!isDirectory(projects)) return;
  for (const project of readdirSync(projects)) {
    const dir = join(projects, project);
    if (!isDirectory(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".jsonl")) continue;
      const path = join(dir, entry);
      const modifiedAt = statSync(path).mtimeMs;
      if (modifiedAt >= since) yield { path, modifiedAt };
    }
  }
}

const CostState = Schema.Struct({
  type: Schema.Literal("cost-state"),
  sessionId: Schema.String,
  totalCostUSD: Schema.Finite,
  modelUsage: Schema.Record(Schema.String, Schema.Unknown),
  hasUnknownModelCost: Schema.optionalKey(Schema.Boolean),
});

/** Session files keep growing while a session runs; one unchanged since it was last read is not read again. */
const sessionCostCache = new Map<string, { readonly modifiedAt: number; readonly cost: SessionCost }>();

/** The daemon runs for weeks; files Claude Code deleted, or that left the period, leave the cache too. */
function forgetOtherSessionFiles(projects: string, current: ReadonlySet<string>): void {
  for (const path of sessionCostCache.keys()) {
    if (path.startsWith(projects + sep) && !current.has(path)) sessionCostCache.delete(path);
  }
}

/**
 * The cost a session file last saved, and when the session was last active before that save: the time of the
 * nearest earlier line that has one, since the cost line itself carries no time.
 */
const isCostStateEntry = Schema.is(Schema.Struct({ type: Schema.Literal("cost-state") }));
const decodeTimestampEntry = Schema.decodeUnknownOption(Schema.Struct({ timestamp: Schema.String }));

export function latestSessionCost(file: { readonly path: string; readonly modifiedAt: number }): SessionCost {
  const maybeCached = Option.filter(mapGet(sessionCostCache, file.path), (entry) => entry.modifiedAt === file.modifiedAt);
  if (Option.isSome(maybeCached)) return maybeCached.value.cost;
  let maybeFound: Option.Option<Extract<SessionCost, { kind: "cost" }>> = Option.none();
  let cost: SessionCost = { kind: "none" };
  for (const line of linesFromEnd(file.path, CLAUDE_TAIL_BYTES)) {
    if (Option.isNone(maybeFound)) {
      // Cheap test first: only the cost line is worth parsing until it is found.
      if (!line.includes("\"cost-state\"")) continue;
      const maybeEntry = Option.filter(parseJson(line), isCostStateEntry);
      if (Option.isNone(maybeEntry)) continue;
      const decoded = Schema.decodeUnknownResult(CostState)(maybeEntry.value);
      if (Result.isFailure(decoded)) {
        cost = { kind: "changed", issue: decoded.failure.issue };
        break;
      }
      const state = decoded.success;
      const found: Extract<SessionCost, { kind: "cost" }> = {
        kind: "cost",
        sessionId: state.sessionId,
        costUsd: state.totalCostUSD,
        lastActiveAt: file.modifiedAt,
        partial: state.hasUnknownModelCost === true,
        models: Object.keys(state.modelUsage),
      };
      maybeFound = Option.some(found);
      cost = found;
      continue;
    }
    if (!line.includes("\"timestamp\"")) continue;
    const maybeAt = Option.filter(
      Option.map(Option.flatMap(parseJson(line), decodeTimestampEntry), (entry) => Date.parse(entry.timestamp)),
      Number.isFinite,
    );
    if (Option.isSome(maybeAt)) {
      cost = { ...maybeFound.value, lastActiveAt: maybeAt.value };
      break;
    }
  }
  sessionCostCache.set(file.path, { modifiedAt: file.modifiedAt, cost });
  return cost;
}


/**
 * Each session last active within the period, once. A session's saved cost covers the whole session, so
 * a resumed one counts once, at its latest save, and a session forked from another carries the cost it
 * started with, so the sum can count that part twice.
 */
export function estimateSpend(input: { readonly sessions: ReadonlyArray<SessionCost>; readonly bedrockSetting: boolean; readonly now: number }): LocalUse {
  const maybeChanged = EffectArray.findFirst(input.sessions, (session) => session.kind === "changed");
  if (Option.isSome(maybeChanged) && maybeChanged.value.kind === "changed") {
    return unknownShape("Claude Code's session cost record", maybeChanged.value.issue);
  }
  const since = input.now - PERIOD_DAYS * DAY_MS;
  const bySession = new Map<string, Extract<SessionCost, { kind: "cost" }>>();
  for (const session of input.sessions) {
    if (session.kind !== "cost" || session.lastActiveAt < since) continue;
    const maybeSeen = mapGet(bySession, session.sessionId);
    if (Option.isNone(maybeSeen) || session.costUsd > maybeSeen.value.costUsd) bySession.set(session.sessionId, session);
  }
  const counted = [...bySession.values()];
  if (counted.length === 0) return { state: "none" };
  return {
    state: "spend",
    periodDays: PERIOD_DAYS,
    ...USD_MICROS,
    sessions: inSessionOrder(counted.map((session) => ({ id: session.sessionId, amount: Math.round(session.costUsd * 10 ** USD_MICROS.exponent), lastActiveAt: session.lastActiveAt }))),
    partial: counted.some((session) => session.partial),
    provider: input.bedrockSetting || counted.some((session) => session.models.some(isBedrockModelId))
      ? "bedrock"
      : Option.getOrNull(Option.none<"bedrock">()),
  };
}

// ── The saved record, when the CLI cannot be asked ──────────────────────────────────────────────────

const ClaudeWindow = Schema.Struct({ utilization: Schema.Finite, resets_at: Schema.NullOr(Schema.String) });
const ClaudeMoney = Schema.Struct({ amount_minor: Schema.Finite, currency: Schema.String, exponent: Schema.Int });
const ClaudeUsageCache = Schema.Struct({
  fetchedAtMs: Schema.Finite,
  utilization: Schema.Struct({
    five_hour: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
    seven_day: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
    // Usage credits, the account's spend beyond its plan limits. `limit` has only been seen as null, so a
    // limit in another shape is left out rather than failing the whole reading.
    spend: Schema.optionalKey(Schema.NullOr(Schema.Struct({ enabled: Schema.Boolean, used: ClaudeMoney, limit: Schema.Unknown }))),
  }),
});
const OAuthAccount = Schema.Struct({ emailAddress: Schema.String, organizationUuid: Schema.String });

/** Claude's documented window lengths: its status line calls them the 5-hour and 7-day limits. */
const CLAUDE_WINDOWS = [["five_hour", 300], ["seven_day", 7 * 24 * 60]] as const;

const decodeStateRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const decodeOAuthAccount = Schema.decodeUnknownOption(OAuthAccount);
const decodeClaudeMoney = Schema.decodeUnknownOption(ClaudeMoney);

/**
 * The account and its plan usage as Claude Code last recorded them in the account's `.claude.json`: who
 * signed in under `oauthAccount`, the usage it last fetched under `cachedUsageUtilization`.
 */
export function parseClaudeState(text: string): AccountReading {
  const maybeParsed = parseJson(text);
  if (Option.isNone(maybeParsed)) {
    // Claude Code rewrites the file while it runs; a half-written one reads fine a moment later.
    return { identity: noneIdentity, limits: { state: "unknown", reason: "the account's .claude.json is not valid JSON" } };
  }
  const maybeState = decodeStateRecord(maybeParsed.value);
  if (Option.isNone(maybeState)) return { identity: noneIdentity, limits: { state: "none", reason: "no usage recorded" } };
  const state = maybeState.value;
  const maybeAccount = Option.flatMap(recordGet(state, "oauthAccount"), decodeOAuthAccount);
  const identity: AccountUsage["identity"] = Option.getOrNull(
    Option.map(maybeAccount, (account): AccountIdentity => ({
      id: account.organizationUuid,
      email: account.emailAddress,
      plan: noneString,
    })),
  );
  const maybeCache = recordGet(state, "cachedUsageUtilization");
  if (Option.isNone(maybeCache)) return { identity, limits: { state: "none", reason: "no usage recorded" } };
  const decoded = Schema.decodeUnknownResult(ClaudeUsageCache)(maybeCache.value);
  if (Result.isFailure(decoded)) return { identity, limits: unknownShape("Claude Code's usage cache", decoded.failure.issue) };
  const cache = decoded.success;

  const windows: UsageWindow[] = [];
  for (const [key, minutes] of CLAUDE_WINDOWS) {
    const maybeWindow = Option.fromNullishOr(cache.utilization[key]);
    if (Option.isNone(maybeWindow)) continue;
    const window = maybeWindow.value;
    const maybeResetsAt = Option.map(Option.fromNullOr(window.resets_at), Date.parse);
    if (Option.exists(maybeResetsAt, (resetsAt) => !Number.isFinite(resetsAt))) {
      return { identity, limits: { state: "unknown", reason: `Claude Code's usage cache changed shape: ${key}.resets_at is not a time` } };
    }
    windows.push({ name: windowName(minutes), minutes, usedPercent: window.utilization, resetsAt: Option.getOrNull(maybeResetsAt) });
  }

  const maybeEnabledSpend = Option.filter(Option.fromNullishOr(cache.utilization.spend), (spend) => spend.enabled === true);
  return {
    identity,
    limits: {
      state: "reading",
      asOf: cache.fetchedAtMs,
      source: "saved",
      windows,
      ...(Option.isSome(maybeEnabledSpend)
        ? {
          spent: {
            used: money(maybeEnabledSpend.value.used),
            limit: Option.getOrNull(Option.map(decodeClaudeMoney(maybeEnabledSpend.value.limit), money)),
          },
        }
        : {}),
    },
  };
}

const money = (value: Schema.Schema.Type<typeof ClaudeMoney>): Money =>
  ({ amountMinor: value.amount_minor, currency: value.currency, exponent: value.exponent });
