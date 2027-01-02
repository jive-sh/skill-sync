import { Effect, Option, Schema } from 'effect';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { accountReading } from '../agents';
import type { AccountReading } from '../agents/agent-tool';
import { codex, extensionBinaries } from '../agents/codex';
import { findCommand, runCommand } from '../agents/command';
import { ACP_ADAPTERS, acpAdapterLaunch } from './acp-adapter';
import { WRITER_AVAILABILITY_DEFAULTS, WriterError, type AcpLaunch, type InferenceSubscription, type WriterAvailability, type WriterInput, type WriterSpend } from './interface';
import { isUsageLimit } from './limit';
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
type CodexUsage = typeof Usage.Type;
const parseUsage = Schema.decodeUnknownOption(Usage);

const CodexEvent = Schema.Struct({
  type: Schema.String,
  item: Schema.optionalKey(Schema.Unknown),
  message: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
  usage: Schema.optionalKey(Schema.Unknown),
});
const parseCodexEvent = Schema.decodeUnknownOption(Schema.fromJsonString(CodexEvent));
const parseAgentMessage = Schema.decodeUnknownOption(Schema.Struct({
  type: Schema.Literal('agent_message'),
  text: Schema.String,
}));
const isReasoningItem = Schema.is(Schema.Struct({ type: Schema.Literal('reasoning') }));
const parseErrorMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));

/** Reads the JSONL events emitted by `codex exec --json`. Pure. */
export function parseCodexOutput(stdout: string): {
  readonly maybeText: Option.Option<string>;
  readonly maybeError: Option.Option<string>;
  readonly maybeUsage: Option.Option<CodexUsage>;
  readonly usedTool: boolean;
} {
  let maybeText: Option.Option<string> = Option.none();
  let maybeError: Option.Option<string> = Option.none();
  let maybeUsage: Option.Option<CodexUsage> = Option.none();
  let usedTool = false;
  for (const line of stdout.split('\n')) {
    const maybeEvent = parseCodexEvent(line);
    if (Option.isNone(maybeEvent)) continue;
    const event = maybeEvent.value;
    if (event.type === 'item.completed') {
      const maybeItem = Option.fromUndefinedOr(event.item);
      const maybeMessage = Option.flatMap(maybeItem, parseAgentMessage);
      if (Option.isSome(maybeMessage)) maybeText = Option.some(maybeMessage.value.text);
      else if (!Option.exists(maybeItem, isReasoningItem)) usedTool = true;
    }
    if (event.type === 'error' && typeof event.message === 'string') maybeError = Option.some(event.message);
    if (event.type === 'turn.failed') {
      const maybeTurnError = Option.flatMap(Option.fromUndefinedOr(event.error), parseErrorMessage);
      if (Option.isSome(maybeTurnError)) maybeError = Option.some(maybeTurnError.value.message);
    }
    if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      const decoded = Option.flatMap(Option.fromUndefinedOr(event.usage), parseUsage);
      if (Option.isSome(decoded)) maybeUsage = decoded;
    }
  }
  return { maybeText, maybeError, maybeUsage, usedTool };
}

/** Codex's own words where it could not do the work for a reason other than a usage limit (`isUsageLimit`). */
const CODEX_CANNOT = /at capacity|not logged in|\bunauthorized\b/i;

export const codexWriter = ({ home, scratch, account, model, tool, command = findCommand({ name: 'codex', home, also: extensionBinaries(home) }) }: {
  readonly home: string; readonly scratch: string;
  /** The account's folder (`CODEX_HOME`), the model it asks for, and the name its calls are recorded under (`subscriptionName`). */
  readonly account: string; readonly model: string; readonly tool: string;
  readonly command?: string;
}): InferenceSubscription | undefined => {
  const maybeCommand = Option.fromUndefinedOr(command);
  if (Option.isNone(maybeCommand)) return undefined;
  const resolvedCommand = maybeCommand.value;
  const isolatedHome = join(scratch, 'codex-home');
  const env = { PATH: process.env['PATH'], HOME: isolatedHome, CODEX_HOME: account, TZ: 'UTC' };
  // Looked for once: finding node can start the login shell.
  let acpAgentCache: Option.Option<Option.Option<AcpLaunch>> = Option.none();
  /** `codex login status`'s answer for the reading it stood in for, so it runs no more often than the reading does. */
  let signInCheck: Option.Option<{ readonly reading: AccountReading; readonly availability: Promise<WriterAvailability> }> = Option.none();
  return {
    tool,
    provider: 'codex',
    model,
    // The adapter runs the Codex its own package depends on, not `command`: it speaks that Codex's app-server protocol.
    acpAgent(): Option.Option<AcpLaunch> {
      const launch = Option.isSome(acpAgentCache)
        ? acpAgentCache.value
        : acpAdapterLaunch({
            adapter: ACP_ADAPTERS.codex, home, env: { HOME: isolatedHome, CODEX_HOME: account, TZ: 'UTC' },
          });
      if (Option.isNone(acpAgentCache)) acpAgentCache = Option.some(launch);
      if (Option.isSome(launch)) mkdirSync(isolatedHome, { recursive: true });
      return launch;
    },
    async available(observation) {
      mkdirSync(isolatedHome, { recursive: true });
      const now = Option.match(observation, { onNone: () => Date.now(), onSome: (obs) => obs.observedAt });
      const context = Option.match(observation, {
        onNone: () => ({ home, now, findCommand: () => resolvedCommand }),
        onSome: (obs) => ({ home, now, findCommand: () => resolvedCommand, liveOnly: obs }),
      });
      const reading = await accountReading({ tool: codex, account, context });
      if (Option.isSome(observation) || Option.isSome(Option.fromNullOr(reading.identity)) || reading.limits.state !== 'unknown') {
        return accountAvailability({ account: reading, model, now });
      }
      if (Option.isSome(signInCheck) && signInCheck.value.reading === reading) return signInCheck.value.availability;
      const availability = runCommand({ command: resolvedCommand, args: ['login', 'status'], cwd: scratch, env, timeoutMs: 5_000 }).then((auth): WriterAvailability =>
        auth.status === 0 && Option.isNone(Option.fromUndefinedOr(auth.failure))
          ? { ...WRITER_AVAILABILITY_DEFAULTS, available: true }
          : { ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.none(), unauthorized: true, reason: 'signed out or sign-in could not be verified' });
      signInCheck = Option.some({ reading, availability });
      return availability;
    },
    *write(input: WriterInput) {
      const reply = yield* Effect.tryPromise({
        try: async (signal) => {
          mkdirSync(isolatedHome, { recursive: true });
          const proc = Bun.spawn([resolvedCommand, ...argsFor(model)], {
            cwd: scratch, env, stdin: new Blob([input.system, '\n\n', input.prompt]), stdout: 'pipe', stderr: 'pipe', signal,
          });
          const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          return { stdout, stderr, code };
        },
        // A CLI that cannot be started could not do the work: the next writer is tried (`selectWriter`).
        catch: (e) => unavailable(tool, `could not start: ${String(e)}`),
      });
      const { maybeText, maybeError, maybeUsage, usedTool } = parseCodexOutput(reply.stdout);
      const maybeSpend: Option.Option<WriterSpend> = Option.map(maybeUsage, (usage) => ({
        tool: Option.some(tool), model, inputTokens: Math.max(0, usage.input_tokens - usage.cached_input_tokens),
        cacheReadTokens: usage.cached_input_tokens,
        cacheWriteTokens: Option.getOrElse(Option.fromUndefinedOr(usage.cache_write_input_tokens), () => 0),
        outputTokens: usage.output_tokens, costUsd: 0,
      }));
      if (reply.code !== 0 || Option.isSome(maybeError)) {
        const reason = Option.getOrElse(maybeError, () => reply.stderr).slice(0, 600);
        if (isUsageLimit(reason) || CODEX_CANNOT.test(reason)) {
          return yield* Effect.fail(Option.match(maybeSpend, {
            onNone: () => unavailable(tool, reason),
            onSome: (spend) => unavailable(tool, reason, spend),
          }));
        }
        return yield* Effect.fail(new WriterError({ reason: 'codex exec failed: ' + reason }));
      }
      if (usedTool || Option.isNone(maybeText) || Option.isNone(maybeSpend)) {
        return yield* new WriterError({ reason: 'codex did not return a tool-free reply with usage' });
      }
      return { text: maybeText.value, spend: maybeSpend.value, earlierAttempts: [] };
    },
  };
};
