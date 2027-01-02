import { homedir } from "node:os";
import { Option } from "effect";
import type { AccountUsage, LocalUse } from "../wire";
import { mapGet, noneIdentity, type AccountContext, type AccountReading, type AgentSkills, type AgentTool } from "./agent-tool";
import { findCommand } from "./command";
import { antigravity } from "./antigravity";
import { claude } from "./claude";
import { codex } from "./codex";
import { grok } from "./grok";

/** Every coding agent whose accounts and usage skill-sync reads. */
export const AGENT_TOOLS: ReadonlyArray<AgentTool> = [claude, codex, grok];

/** Every coding agent skill-sync syncs skills for: those whose usage it reads, and Antigravity, whose usage it does not. */
export const AGENT_SKILLS: ReadonlyArray<AgentSkills> = [...AGENT_TOOLS, antigravity];

/**
 * Every skills folder any agent reads on this machine. Every one is a candidate, whether or not it
 * exists yet, so an account added later joins without anyone listing it. Which of them actually sync is
 * the user's choice on the dashboard; a folder that is synced and missing is created.
 */
export function detectFolders(home: string = homedir()): string[] {
  return [...new Set(AGENT_SKILLS.flatMap((agent) => agent.skillsFolders(home)))].sort();
}

/**
 * How long an account reading is kept before its CLI is asked again. Each ask starts the tool's CLI
 * (about two seconds of CPU for `claude`) and calls its service. Only an active long step needs a
 * newer observation between regular reads.
 */
export const ACCOUNT_READ_MS = 5 * 60_000;

/** Each account's latest reading, by its folder: one read at a time, which callers asking while it runs share. */
interface CachedAccount {
  readonly startedAt: number;
  expiresAt: number;
  readonly reading: Promise<AccountReading>;
  refreshable: boolean;
}
const accountCache = new Map<string, CachedAccount>();
const refreshing = new Map<string, { readonly reading: Promise<AccountReading>; expiresAt: number }>();

const live = ({ identity, limits }: AccountReading) =>
  Option.isSome(Option.fromNullOr(identity))
  && limits.state === "reading"
  && limits.source === "account"
  && Option.isNone(Option.fromUndefinedOr(limits.cliFailure));

/**
 * Every account of every agent tool on this machine: who it is and its plan limits (from the tool's CLI,
 * at most every `ACCOUNT_READ_MS`), and this machine's use of it. One account's failure never hides another's.
 */
export async function readUsage(input: Partial<AccountContext> = {}): Promise<AccountUsage[]> {
  const home = Option.getOrElse(Option.fromUndefinedOr(input.home), homedir);
  const context: AccountContext = {
    home,
    now: Option.getOrElse(Option.fromUndefinedOr(input.now), Date.now),
    findCommand: Option.getOrElse(
      Option.fromUndefinedOr(input.findCommand),
      () => (command: { readonly name: string; readonly also?: ReadonlyArray<string> }) => findCommand({ ...command, home }),
    ),
  };
  const now = context.now;
  const accounts = AGENT_TOOLS
    .flatMap((tool) => tool.accounts(home).map((account) => ({ tool, account })))
    .sort((a, b) => a.account.localeCompare(b.account));
  for (const account of accountCache.keys()) {
    if (!accounts.some((entry) => entry.account === account)) accountCache.delete(account);
  }
  return Promise.all(accounts.map(async ({ tool, account }): Promise<AccountUsage> => {
    const reading = await accountReading({ tool, account, context });
    let local: LocalUse;
    try {
      local = tool.readLocalUse(account, home, now);
    } catch (cause) {
      local = { state: "unknown", reason: `could not read: ${describe(cause)}` };
    }
    return { tool: tool.tool, home: account.slice(home.length).replace(/^[\\/]/, ""), ...reading, local };
  }));
}

/**
 * Ordinary polls need not wait for a probe, but must see its result once it succeeds. Keep failed
 * probes separate so their backoff cannot replace the last usable reading.
 */
export async function accountReading(input: {
  readonly tool: AgentTool; readonly account: string; readonly context: AccountContext;
}): Promise<AccountReading> {
  const { tool, account, context } = input;
  const now = context.now;
  const maybeLiveOnly = Option.fromUndefinedOr(context.liveOnly);
  const maybeCached = mapGet(accountCache, account);
  if (Option.isSome(maybeCached) && now < maybeCached.value.expiresAt
    && (Option.isNone(maybeLiveOnly) || !maybeCached.value.refreshable || now <= maybeCached.value.startedAt)) {
    return maybeCached.value.reading;
  }
  if (Option.isSome(maybeLiveOnly)) {
    if (maybeLiveOnly.value.signal.aborted) return { identity: noneIdentity, limits: { state: "unknown", reason: "cancelled" } };
    const maybePending = mapGet(refreshing, account);
    if (Option.isSome(maybePending) && now < maybePending.value.expiresAt) return maybePending.value.reading;
  }
  const entry = {
    startedAt: now,
    refreshable: false,
    expiresAt: now + ACCOUNT_READ_MS,
    reading: tool.readAccount(account, context).catch((cause: unknown): AccountReading =>
      ({ identity: noneIdentity, limits: { state: "unknown", reason: `could not read: ${describe(cause)}` } })),
  };
  const discard = () => {
    if (Option.exists(mapGet(refreshing, account), (current) => current === entry)) refreshing.delete(account);
  };
  if (Option.isSome(maybeLiveOnly)) {
    refreshing.set(account, entry);
    // A retry can arrive before the cancelled CLI has exited.
    maybeLiveOnly.value.signal.addEventListener("abort", discard, { once: true });
  } else accountCache.set(account, entry);
  const reading = await entry.reading;
  if (Option.isSome(maybeLiveOnly)) {
    maybeLiveOnly.value.signal.removeEventListener("abort", discard);
    const sameCached = Option.match(maybeCached, {
      onNone: () => Option.isNone(mapGet(accountCache, account)),
      onSome: (cached) => Option.exists(mapGet(accountCache, account), (current) => current === cached),
    });
    if (maybeLiveOnly.value.signal.aborted || !Option.exists(mapGet(refreshing, account), (current) => current === entry) || !sameCached) {
      discard();
      return { identity: noneIdentity, limits: { state: "unknown", reason: "cancelled or superseded" } };
    }
    if (!live(reading)) return reading;
    discard();
    if (reading.limits.state !== "reading" || reading.limits.asOf !== now) {
      return { identity: noneIdentity, limits: { state: "unknown", reason: "superseded" } };
    }
    accountCache.set(account, entry);
  }
  entry.refreshable = live(reading);
  entry.expiresAt = Math.min(entry.expiresAt, firstResetAfter({ reading, now }));
  return reading;
}

/** When the first limit the reading shows resets after `now`, in milliseconds; never when none does. Pure. */
const firstResetAfter = (input: { readonly reading: AccountReading; readonly now: number }): number =>
  input.reading.limits.state !== "reading" ? Infinity
    : Math.min(...input.reading.limits.windows.flatMap((window) =>
      Option.toArray(Option.filter(Option.fromNullOr(window.resetsAt), (resetsAt) => resetsAt > input.now)),
    ));

const describe = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
