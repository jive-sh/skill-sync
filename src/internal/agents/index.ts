import { homedir } from "node:os";
import type { AccountUsage, LocalUse } from "../wire";
import type { AccountContext, AccountReading, AgentSkills, AgentTool } from "./agent-tool";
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
 * (about two seconds of CPU for `claude`) and calls its service, so it happens at most this often per
 * account, while this machine's use, read from local files, is read on every call.
 */
export const ACCOUNT_READ_MS = 5 * 60_000;

/** Each account's latest reading, by its folder: one read at a time, which callers asking while it runs share. */
const accountCache = new Map<string, { expiresAt: number; readonly reading: Promise<AccountReading> }>();

/**
 * Every account of every agent tool on this machine: who it is and its plan limits (from the tool's CLI,
 * at most every `ACCOUNT_READ_MS`), and this machine's use of it. One account's failure never hides another's.
 */
export async function readUsage(input: Partial<AccountContext> = {}): Promise<AccountUsage[]> {
  const home = input.home ?? homedir();
  const context: AccountContext = {
    home,
    now: input.now ?? Date.now(),
    findCommand: input.findCommand ?? ((command) => findCommand({ ...command, home })),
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
 * The account's reading, from the tool's CLI at most every `ACCOUNT_READ_MS`, and again from the first reset of a limit
 * it shows, so a used-up limit reads as free from its reset on. The dashboard's usage (`readUsage`) and the writers'
 * availability both read it here, so one reading per account serves both.
 */
export async function accountReading(input: { readonly tool: AgentTool; readonly account: string; readonly context: AccountContext }): Promise<AccountReading> {
  const { tool, account, context } = input;
  const now = context.now;
  const cached = accountCache.get(account);
  if (cached !== undefined && now < cached.expiresAt) return cached.reading;
  const entry = {
    expiresAt: now + ACCOUNT_READ_MS,
    reading: tool.readAccount(account, context).catch((cause: unknown): AccountReading =>
      ({ identity: null, limits: { state: "unknown", reason: `could not read: ${describe(cause)}` } })),
  };
  accountCache.set(account, entry);
  const reading = await entry.reading;
  entry.expiresAt = Math.min(entry.expiresAt, firstResetAfter({ reading, now }));
  return reading;
}

/** When the first limit the reading shows resets after `now`, in milliseconds; never when none does. Pure. */
const firstResetAfter = (input: { readonly reading: AccountReading; readonly now: number }): number =>
  input.reading.limits.state !== "reading" ? Infinity
    : Math.min(...input.reading.limits.windows.flatMap((window) => window.resetsAt !== null && window.resetsAt > input.now ? [window.resetsAt] : []));

const describe = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
