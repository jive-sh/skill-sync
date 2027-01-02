import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Option, Result, Schema } from "effect";
import type { AccountLimits, LocalUse, UsageWindow } from "../wire";
import {
  CLI_TIMEOUT_MS, DAY_MS, PERIOD_DAYS, homesNamed, inSessionOrder, isDirectory, linesFromEnd, mapGet, noneIdentity, noneString, parseJson, recordGet, unknownShape, windowName,
  type AccountContext, type AccountReading, type AgentTool,
} from "./agent-tool";
import { askJsonRpc, isFile, type RpcResponse } from "./command";

/**
 * Codex. Each account is a `CODEX_HOME` (`~/.codex`, `~/.codex-<name>`). Every account reads a user's
 * skills from `~/.agents/skills`, offered when any Codex account or `~/.agents` exists, because a
 * machine with Codex installed may have no `~/.agents` yet.
 *
 * Codex lists each skill's name, description and path in its context, but nothing tells it to load one at the start
 * of a session, so skill-sync keeps pointers to the synced skills in each account's global instruction file,
 * `AGENTS.md` in its `CODEX_HOME`, which Codex reads unless `AGENTS.override.md` beside it is not empty
 * (learn.chatgpt.com/docs/agent-configuration/agents-md, "Create global guidance").
 *
 * - Account: `codex app-server` speaks JSON-RPC over stdio, the protocol Codex's own editors and desktop
 *   app use (openai/codex, codex-rs/app-server-protocol). `account/read` says who is signed in and
 *   `account/rateLimits/read` fetches the account's limits from OpenAI. The `codex` binary is looked for
 *   on PATH, in the folders npm, bun and Homebrew install to, in Codex's editor extension, and inside the ChatGPT and Codex desktop
 *   apps, which ship one. Without one, the limits are the ones Codex recorded with its latest turn, as a
 *   `token_count` event in that turn's session file under `sessions/` (Codex's `RateLimitSnapshot`,
 *   codex-rs/protocol/src/protocol.rs).
 * - This machine: each session's running token total, from the same events, summed over sessions active
 *   in the last `PERIOD_DAYS` days.
 */
export const codex: AgentTool = {
  tool: "codex",
  skillsFolders: (home) =>
    homesNamed(home, "codex").length > 0 || isDirectory(join(home, ".agents")) ? [join(home, ".agents", "skills")] : [],
  globalInstructions: (home) => homesNamed(home, "codex").map((account) => ({
    file: join(account, "AGENTS.md"),
    skillsFolder: join(home, ".agents", "skills"),
    overriddenBy: [join(account, "AGENTS.override.md")],
  })),
  accounts: (home) => homesNamed(home, "codex"),
  readAccount: (account, context) => readCodexAccount(account, context),
  readLocalUse: (account, _home, now) => localTokens(account, now),
};

// ── The account ─────────────────────────────────────────────────────────────────────────────────────

/** The desktop apps that ship a `codex` binary, on macOS. */
const appBundles = (home: string): string[] => ["/Applications", join(home, "Applications")]
  .flatMap((folder) => ["ChatGPT.app", "Codex.app"].map((app) => join(folder, app, "Contents", "Resources", "codex")));

/**
 * The editors whose extension folders can hold Codex's extension (`openai.chatgpt`), which ships a `codex` binary at
 * `bin/<platform>/codex`: VS Code and its Insiders build, Cursor and Windsurf, each with the `-server` folder
 * their remote (SSH) mode installs extensions into on the remote machine.
 */
const EDITOR_FOLDERS = [".vscode", ".vscode-insiders", ".cursor", ".windsurf"].flatMap((editor) => [editor, `${editor}-server`]);

/** Every `codex` binary in an installed Codex extension, the most recently installed first. */
export function extensionBinaries(home: string): string[] {
  const file = process.platform === "win32" ? "codex.exe" : "codex";
  return EDITOR_FOLDERS.flatMap((editor) => {
    const extensions = join(home, editor, "extensions");
    if (!isDirectory(extensions)) return [];
    return readdirSync(extensions)
      .filter((entry) => entry.startsWith("openai.chatgpt-"))
      .flatMap((entry) => {
        const bin = join(extensions, entry, "bin");
        if (!isDirectory(bin)) return [];
        return readdirSync(bin).map((platform) => join(bin, platform, file)).filter(isFile);
      });
  }).map((path) => ({ path, modifiedAt: statSync(path).mtimeMs }))
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .map((binary) => binary.path);
}

async function readCodexAccount(account: string, { home, now, findCommand, liveOnly }: AccountContext): Promise<AccountReading> {
  const maybeLiveOnly = Option.fromUndefinedOr(liveOnly);
  const fallback = (reason: string): AccountReading => ({
    identity: noneIdentity, limits: Option.isSome(maybeLiveOnly) ? { state: "unknown", reason } : savedLimits(account, reason),
  });
  const maybeCommand = Option.fromUndefinedOr(findCommand({ name: "codex", also: [...appBundles(home), ...extensionBinaries(home)] }));
  if (Option.isNone(maybeCommand)) return fallback("`codex` was not found");
  // `account/rateLimits/read` is sent without params: older versions refuse any (`invalid type: map, expected unit`).
  const asked = await askJsonRpc({
    name: "codex app-server",
    command: maybeCommand.value,
    args: ["app-server"],
    env: { ...process.env, CODEX_HOME: account },
    cwd: tmpdir(),
    timeoutMs: CLI_TIMEOUT_MS,
    ...(Option.isSome(maybeLiveOnly) ? { signal: maybeLiveOnly.value.signal } : {}),
    messages: [
      { id: 1, method: "initialize", params: { clientInfo: { name: "skill-sync", title: noneString, version: "1" }, capabilities: Option.getOrNull(Option.none<never>()) } },
      { method: "initialized" },
      { id: REQUEST_ACCOUNT, method: "account/read", params: {} },
      { id: REQUEST_RATE_LIMITS, method: "account/rateLimits/read" },
    ],
  });
  if (asked.kind === "failed") return fallback(asked.reason);
  const maybeAnswers = Option.all({
    account: mapGet(asked.answers, REQUEST_ACCOUNT),
    rateLimits: mapGet(asked.answers, REQUEST_RATE_LIMITS),
  });
  return Option.match(maybeAnswers, {
    onNone: () => fallback("`codex app-server` answer was missing"),
    onSome: (answers) => parseAppServerAnswers({ account: answers.account, rateLimits: answers.rateLimits, now }),
  });
}

const REQUEST_ACCOUNT = 2;
const REQUEST_RATE_LIMITS = 3;

/** `account/read`'s answer (codex-rs/app-server-protocol/schema/typescript/v2/GetAccountResponse.ts). */
const AccountResponse = Schema.Struct({
  account: Schema.NullOr(Schema.Struct({
    type: Schema.String,
    email: Schema.optionalKey(Schema.NullOr(Schema.String)),
    planType: Schema.optionalKey(Schema.NullOr(Schema.String)),
  })),
});
const AppServerWindow = Schema.Struct({
  usedPercent: Schema.Finite,
  windowDurationMins: Schema.NullOr(Schema.Finite),
  resetsAt: Schema.NullOr(Schema.Finite),
});
const AppServerSnapshot = Schema.Struct({ primary: Schema.NullOr(AppServerWindow), secondary: Schema.NullOr(AppServerWindow) });
/** `account/rateLimits/read`'s answer (GetAccountRateLimitsResponse.ts): the main bucket is `codex`. */
const RateLimitsResponse = Schema.Struct({
  rateLimits: AppServerSnapshot,
  rateLimitsByLimitId: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, AppServerSnapshot))),
});

/** The account and its limits from the two answers `codex app-server` gave. */
export function parseAppServerAnswers(input: { readonly account: RpcResponse; readonly rateLimits: RpcResponse; readonly now: number }): AccountReading {
  const maybeAccountError = Option.fromUndefinedOr(input.account.error);
  if (Option.isSome(maybeAccountError)) {
    return { identity: noneIdentity, limits: { state: "unknown", reason: `\`account/read\` failed: ${maybeAccountError.value.message.slice(0, 160)}` } };
  }
  const decodedAccount = Schema.decodeUnknownResult(AccountResponse)(input.account.result);
  if (Result.isFailure(decodedAccount)) return { identity: noneIdentity, limits: unknownShape("Codex's `account/read` answer", decodedAccount.failure.issue) };
  const maybeSignedIn = Option.fromNullOr(decodedAccount.success.account);
  if (Option.isNone(maybeSignedIn)) return { identity: noneIdentity, limits: { state: "none", reason: "signed out" } };
  const signedIn = maybeSignedIn.value;
  const maybeEmail = Option.fromNullishOr(signedIn.email);
  if (signedIn.type !== "chatgpt" || Option.isNone(maybeEmail)) {
    return { identity: noneIdentity, limits: { state: "none", reason: `signed in with ${signedIn.type}: no plan limits` } };
  }
  const plan = Option.getOrNull(Option.filter(Option.fromNullishOr(signedIn.planType), (value) => value !== "unknown"));
  const identity = { id: maybeEmail.value, email: maybeEmail.value, plan };

  const maybeLimitsError = Option.fromUndefinedOr(input.rateLimits.error);
  if (Option.isSome(maybeLimitsError)) {
    return { identity, limits: { state: "unknown", reason: `\`account/rateLimits/read\` failed: ${maybeLimitsError.value.message.slice(0, 160)}` } };
  }
  const decodedLimits = Schema.decodeUnknownResult(RateLimitsResponse)(input.rateLimits.result);
  if (Result.isFailure(decodedLimits)) return { identity, limits: unknownShape("Codex's `account/rateLimits/read` answer", decodedLimits.failure.issue) };
  const maybeCodexSnapshot = Option.flatMap(
    Option.fromNullishOr(decodedLimits.success.rateLimitsByLimitId),
    (byId) => recordGet(byId, "codex"),
  );
  const snapshot = Option.getOrElse(maybeCodexSnapshot, () => decodedLimits.success.rateLimits);
  return {
    identity,
    limits: {
      state: "reading",
      asOf: input.now,
      source: "account",
      windows: [snapshot.primary, snapshot.secondary].flatMap((window) =>
        Option.toArray(Option.map(Option.fromNullOr(window), (item): UsageWindow => ({
          name: windowName(item.windowDurationMins),
          minutes: item.windowDurationMins,
          usedPercent: item.usedPercent,
          resetsAt: Option.getOrNull(Option.map(Option.fromNullOr(item.resetsAt), (seconds) => seconds * 1000)),
        }))),
      ),
    },
  };
}

// ── Session files ───────────────────────────────────────────────────────────────────────────────────

const CodexWindow = Schema.Struct({
  used_percent: Schema.Finite,
  window_minutes: Schema.NullOr(Schema.Finite),
  resets_at: Schema.NullOr(Schema.Finite),
});
const CodexTokenCount = Schema.Struct({
  timestamp: Schema.String,
  payload: Schema.Struct({
    type: Schema.Literal("token_count"),
    info: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      total_token_usage: Schema.Struct({ total_tokens: Schema.Finite }),
    }))),
    rate_limits: Schema.NullOr(Schema.Struct({
      limit_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      primary: Schema.NullOr(CodexWindow),
      secondary: Schema.NullOr(CodexWindow),
    })),
  }),
});

/** Session files newest first; only this many are searched for a rate-limit reading before giving up. */
const CODEX_FILES_SEARCHED = 5;
/** How far back from its end a session file is searched. Each turn writes one event, so the last is near the end. */
const CODEX_TAIL_BYTES = 16 * 1024 * 1024;

/** What one session file's latest `token_count` events say. */
export interface SessionRecord {
  /** The newest rate-limit reading, or undefined when the file has none (a session run with an API key). */
  readonly limits: AccountLimits | undefined;
  /** The session's token total so far, or undefined when no event carries one. */
  readonly tokens: number | undefined;
}

interface ParsedSessionRecord {
  readonly maybeLimits: Option.Option<AccountLimits>;
  readonly maybeTokens: Option.Option<number>;
}

/** Session files keep growing while a session runs; one unchanged since it was last read is not read again. */
const sessionCache = new Map<string, { readonly modifiedAt: number; readonly record: ParsedSessionRecord }>();

/** The account's session files, newest first; files Codex deleted leave the cache. */
function sessionFilesNewestFirst(account: string): { readonly path: string; readonly modifiedAt: number }[] {
  const files = sessionFiles(join(account, "sessions"))
    .map((path) => ({ path, modifiedAt: statSync(path).mtimeMs }))
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
  const current = new Set(files.map((file) => file.path));
  for (const path of sessionCache.keys()) {
    if (path.startsWith(account) && !current.has(path)) sessionCache.delete(path);
  }
  return files;
}

/** The limits Codex recorded with its latest turn, for when `codex app-server` cannot be asked; `why` says why it could not. */
function savedLimits(account: string, why: string): AccountLimits {
  // The most recently written file holds the latest reading; an older one only matters when the newer
  // ones hold none.
  for (const file of sessionFilesNewestFirst(account).slice(0, CODEX_FILES_SEARCHED)) {
    const record = sessionRecord(file);
    if (Option.isSome(record.maybeLimits)) {
      return record.maybeLimits.value.state === "reading"
        ? { ...record.maybeLimits.value, cliFailure: why }
        : record.maybeLimits.value;
    }
  }
  return { state: "unknown", reason: why };
}

function localTokens(account: string, now: number): LocalUse {
  const since = now - PERIOD_DAYS * DAY_MS;
  const sessions = sessionFilesNewestFirst(account)
    .filter((file) => file.modifiedAt >= since)
    .flatMap((file) =>
      Option.toArray(Option.map(sessionRecord(file).maybeTokens, (tokens) => ({
        id: codexSessionId(file.path),
        amount: tokens,
        lastActiveAt: file.modifiedAt,
      }))),
    );
  return { state: "tokens", periodDays: PERIOD_DAYS, sessions: inSessionOrder(sessions) };
}

/** A session file's name (`rollout-<start time>-<session id>`) names its session, and stays the same when the file is copied to another machine. */
const codexSessionId = (path: string): string => basename(path, ".jsonl");

function sessionRecord(file: { readonly path: string; readonly modifiedAt: number }): ParsedSessionRecord {
  const maybeCached = Option.filter(mapGet(sessionCache, file.path), (entry) => entry.modifiedAt === file.modifiedAt);
  if (Option.isSome(maybeCached)) return maybeCached.value.record;
  const record = latestParsedSessionRecord(file.path);
  sessionCache.set(file.path, { modifiedAt: file.modifiedAt, record });
  return record;
}

/** Every `rollout-*.jsonl` under `sessions/`, which Codex files by date: `YYYY/MM/DD/rollout-….jsonl`. */
function sessionFiles(dir: string): string[] {
  if (!isDirectory(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .filter((path) => /(^|[\\/])rollout-[^\\/]*\.jsonl$/.test(path))
    .map((path) => join(dir, path));
}

function latestParsedSessionRecord(path: string): ParsedSessionRecord {
  let maybeLimits: Option.Option<AccountLimits> = Option.none();
  let maybeTokens: Option.Option<number> = Option.none();
  for (const line of linesFromEnd(path, CODEX_TAIL_BYTES)) {
    const maybeEvent = parseCodexLineOption(line);
    if (Option.isNone(maybeEvent)) continue;
    if (Option.isNone(maybeLimits)) maybeLimits = maybeEvent.value.maybeLimits;
    if (Option.isNone(maybeTokens)) maybeTokens = maybeEvent.value.maybeTokens;
    if (Option.isSome(maybeLimits) && Option.isSome(maybeTokens)) break;
  }
  return { maybeLimits, maybeTokens };
}

/** The newest rate-limit reading and token total in one session file, searched from the end, since files reach hundreds of MB. */
export function latestSessionRecord(path: string): SessionRecord {
  const record = latestParsedSessionRecord(path);
  return { limits: Option.getOrUndefined(record.maybeLimits), tokens: Option.getOrUndefined(record.maybeTokens) };
}

const isTokenCount = Schema.is(Schema.Struct({
  payload: Schema.Struct({ type: Schema.Literal("token_count") }),
}));

function parseCodexLineOption(line: string): Option.Option<ParsedSessionRecord> {
  // Cheap test first: only these lines are worth parsing, and the others can be megabytes.
  if (!line.includes("\"token_count\"")) return Option.none();
  const maybeEvent = Option.filter(parseJson(line), isTokenCount); // None for the last line of a file Codex is still writing.
  if (Option.isNone(maybeEvent)) return Option.none();
  const decoded = Schema.decodeUnknownResult(CodexTokenCount)(maybeEvent.value);
  if (Result.isFailure(decoded)) {
    return Option.some({
      maybeLimits: Option.some(unknownShape("Codex's rate-limit record", decoded.failure.issue)),
      maybeTokens: Option.none(),
    });
  }
  const { payload, timestamp } = decoded.success;
  const maybeTokens = Option.map(Option.fromNullishOr(payload.info), (info) => info.total_token_usage.total_tokens);
  const maybeLimits = Option.fromNullOr(payload.rate_limits);
  // Another metered bucket than the main one; the main one is `codex`, or unnamed in older versions.
  if (Option.isNone(maybeLimits) || Option.exists(Option.fromNullishOr(maybeLimits.value.limit_id), (id) => id !== "codex")) {
    return Option.some({ maybeLimits: Option.none(), maybeTokens });
  }
  const asOf = Date.parse(timestamp);
  if (!Number.isFinite(asOf)) {
    return Option.some({
      maybeLimits: Option.some({ state: "unknown", reason: "Codex's rate-limit record changed shape: timestamp is not a time" }),
      maybeTokens,
    });
  }
  const limits = maybeLimits.value;
  const windows: UsageWindow[] = [limits.primary, limits.secondary].flatMap((window) =>
    Option.toArray(Option.map(Option.fromNullOr(window), (item): UsageWindow => ({
      name: windowName(item.window_minutes),
      minutes: item.window_minutes,
      usedPercent: item.used_percent,
      resetsAt: Option.getOrNull(Option.map(Option.fromNullOr(item.resets_at), (seconds) => seconds * 1000)),
    }))),
  );
  return Option.some({ maybeLimits: Option.some({ state: "reading", asOf, source: "saved", windows }), maybeTokens });
}

/**
 * What one session-file line carries, or undefined when it is not a `token_count` event: most lines are
 * other events. A `token_count` from a session without plan limits has `rate_limits: null`.
 */
export function parseCodexLine(line: string): SessionRecord | undefined {
  return Option.getOrUndefined(
    Option.map(parseCodexLineOption(line), (record): SessionRecord => ({
      limits: Option.getOrUndefined(record.maybeLimits),
      tokens: Option.getOrUndefined(record.maybeTokens),
    })),
  );
}
