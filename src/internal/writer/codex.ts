import { Effect, Option, Schema } from 'effect';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { accountReading } from '../agents';
import type { AccountReading } from '../agents/agent-tool';
import { codex, extensionBinaries } from '../agents/codex';
import { findCommand, runCommand } from '../agents/command';
import { ACP_ADAPTERS, acpAdapterLaunch } from './acp-adapter';
import { WriterError, type AcpLaunch, type InferenceSubscription, type WriterAvailability, type WriterInput } from './interface';
import { billingRefusal, isBillingRefusal, isUsageLimit } from './limit';
import { accountAvailability, unavailable } from './selection';

const argsFor = (model: string) => [
  '-a', 'never', 'exec', '--model', model,
  '-c', 'model_reasoning_effort="high"', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
  '--sandbox', 'read-only', '--disable', 'shell_tool', '--disable', 'plugins', '--disable', 'multi_agent',
  '--disable', 'skill_search', '--disable', 'sleep_tool', '--skip-git-repo-check',
  '--ignore-user-config', '--ignore-rules', '--ephemeral', '--json', '-',
] as const;

const Usage = Schema.Struct({
  input_tokens: Schema.Finite,
  cached_input_tokens: Schema.Finite,
  cache_write_input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.Finite,
});
const parseUsage = Schema.decodeUnknownOption(Usage);
/** Codex's own words where it could not do the work for a reason other than a usage limit (`isUsageLimit`). */
const CODEX_CANNOT = /at capacity|not logged in|\bunauthorized\b/i;

export const codexWriter = ({ home, scratch, account, model, tool, command = findCommand({ name: 'codex', home, also: extensionBinaries(home) }) }: {
  readonly home: string; readonly scratch: string;
  /** The account's folder (`CODEX_HOME`), the model it asks for, and the name its calls are recorded under (`subscriptionName`). */
  readonly account: string; readonly model: string; readonly tool: string;
  readonly command?: string;
}): InferenceSubscription | undefined => {
  if (command === undefined) return undefined;
  const isolatedHome = join(scratch, 'codex-home');
  const env = { PATH: process.env['PATH'], HOME: isolatedHome, CODEX_HOME: account, TZ: 'UTC' };
  // Looked for once: finding node can start the login shell.
  let maybeAcpAgent: Option.Option<AcpLaunch> | undefined;
  /** `codex login status`'s answer for the reading it stood in for, so it runs no more often than the reading does. */
  let signInCheck: { readonly reading: AccountReading; readonly availability: Promise<WriterAvailability> } | undefined;
  return {
    tool,
    provider: 'codex',
    model,
    // The adapter runs the Codex its own package depends on, not `command`: it speaks that Codex's app-server protocol.
    acpAgent(): Option.Option<AcpLaunch> {
      maybeAcpAgent ??= acpAdapterLaunch({ adapter: ACP_ADAPTERS.codex, home, env: { HOME: isolatedHome, CODEX_HOME: account, TZ: 'UTC' } });
      if (Option.isSome(maybeAcpAgent)) mkdirSync(isolatedHome, { recursive: true });
      return maybeAcpAgent;
    },
    async available(observation) {
      mkdirSync(isolatedHome, { recursive: true });
      const now = observation?.observedAt ?? Date.now();
      const reading = await accountReading({
        tool: codex, account, context: { home, now, findCommand: () => command, ...(observation && { liveOnly: observation }) },
      });
      if (observation || reading.identity !== null || reading.limits.state !== 'unknown') return accountAvailability({ account: reading, model, now });
      if (signInCheck?.reading !== reading) {
        signInCheck = {
          reading,
          availability: runCommand({ command, args: ['login', 'status'], cwd: scratch, env, timeoutMs: 5_000 }).then((auth): WriterAvailability =>
            auth.status === 0 && auth.failure === undefined
              ? { available: true }
              : { available: false, unauthorized: true, reason: 'signed out or sign-in could not be verified' }),
        };
      }
      return signInCheck.availability;
    },
    *write(input: WriterInput) {
      const reply = yield* Effect.tryPromise({
        try: async (signal) => {
          mkdirSync(isolatedHome, { recursive: true });
          const proc = Bun.spawn([command, ...argsFor(model)], {
            cwd: scratch, env, stdin: new Blob([input.system, '\n\n', input.prompt]), stdout: 'pipe', stderr: 'pipe', signal,
          });
          const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          return { stdout, stderr, code };
        },
        // A CLI that cannot be started could not do the work: the next writer is tried (`selectWriter`).
        catch: (e) => unavailable(tool, `could not start: ${String(e)}`),
      });
      let text: string | undefined;
      let error: string | undefined;
      let usage: typeof Usage.Type | undefined;
      let usedTool = false;
      for (const line of reply.stdout.split('\n')) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event?.type === 'item.completed') {
          if (event.item?.type === 'agent_message' && typeof event.item.text === 'string') text = event.item.text;
          else if (event.item?.type !== 'reasoning') usedTool = true;
        }
        if (event?.type === 'error' && typeof event.message === 'string') error = event.message;
        if (event?.type === 'turn.failed' && typeof event.error?.message === 'string') error = event.error.message;
        if (event?.type === 'turn.completed' || event?.type === 'turn.failed') {
          const decoded = parseUsage(event.usage);
          if (decoded._tag === 'Some') usage = decoded.value;
        }
      }
      const spend = usage === undefined ? undefined : {
        tool, model, inputTokens: Math.max(0, usage.input_tokens - usage.cached_input_tokens),
        cacheReadTokens: usage.cached_input_tokens, cacheWriteTokens: usage.cache_write_input_tokens ?? 0,
        outputTokens: usage.output_tokens, costUsd: 0,
      };
      if (reply.code !== 0 || error !== undefined) {
        const reason = (error ?? reply.stderr).slice(0, 600);
        if (isUsageLimit(reason) || CODEX_CANNOT.test(reason)) return yield* Effect.fail(unavailable(tool, reason, spend));
        if (isBillingRefusal(reason)) return yield* Effect.fail(unavailable(tool, billingRefusal('codex'), spend));
        return yield* Effect.fail(new WriterError({ reason: 'codex exec failed: ' + reason }));
      }
      if (usedTool || text === undefined || spend === undefined) return yield* new WriterError({ reason: 'codex did not return a tool-free reply with usage' });
      return { text, spend };
    },
  };
};
