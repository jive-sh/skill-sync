import { Effect, Schema } from 'effect';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { codex, extensionBinaries } from '../agents/codex';
import { findCommand, runCommand } from '../agents/command';
import { WriterError, type WriterBackend, type WriterInput } from './interface';
import { accountAvailability, unavailable } from './selection';

const MODEL = 'gpt-6.2-sol';
const ARGS = [
  '-a', 'never', 'exec', '--model', MODEL,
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
const unavailableMessage = /usage limit|rate limit|at capacity|too many requests|not logged in|\bunauthorized\b/i;

export const codexWriter = ({ home, scratch, command = findCommand({ name: 'codex', home, also: extensionBinaries(home) }) }: {
  readonly home: string; readonly scratch: string; readonly command?: string;
}): WriterBackend | undefined => {
  if (command === undefined) return undefined;
  const account = join(home, '.codex');
  const isolatedHome = join(scratch, 'codex-home');
  const env = { PATH: process.env['PATH'], HOME: isolatedHome, CODEX_HOME: account, TZ: 'UTC' };
  return {
    tool: 'codex',
    model: MODEL,
    async available() {
      mkdirSync(isolatedHome, { recursive: true });
      const now = Date.now();
      const context = { home, now, findCommand: () => command };
      const reading = await codex.readAccount(account, context);
      if (reading.identity !== null || reading.limits.state !== 'unknown') return accountAvailability(reading);
      const auth = await runCommand({ command, args: ['login', 'status'], cwd: scratch, env, timeoutMs: 5_000 });
      return auth.status === 0 && auth.failure === undefined
        ? { available: true }
        : { available: false, reason: 'signed out or sign-in could not be verified' };
    },
    *write(input: WriterInput) {
      const reply = yield* Effect.tryPromise({
        try: async (signal) => {
          mkdirSync(isolatedHome, { recursive: true });
          const proc = Bun.spawn([command, ...ARGS], {
            cwd: scratch, env, stdin: new Blob([input.system, '\n\n', input.prompt]), stdout: 'pipe', stderr: 'pipe', signal,
          });
          const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          return { stdout, stderr, code };
        },
        // A CLI that cannot be started could not do the work: the next writer is tried (`selectWriter`).
        catch: (e) => unavailable('codex', `could not start: ${String(e)}`),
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
        tool: 'codex', model: MODEL, inputTokens: Math.max(0, usage.input_tokens - usage.cached_input_tokens),
        cacheReadTokens: usage.cached_input_tokens, cacheWriteTokens: usage.cache_write_input_tokens ?? 0,
        outputTokens: usage.output_tokens, costUsd: 0,
      };
      if (reply.code !== 0 || error !== undefined) {
        const reason = (error ?? reply.stderr).slice(0, 600);
        return yield* Effect.fail(unavailableMessage.test(reason)
          ? unavailable('codex', reason, spend)
          : new WriterError({ reason: 'codex exec failed: ' + reason }));
      }
      if (usedTool || text === undefined || spend === undefined) return yield* new WriterError({ reason: 'codex did not return a tool-free reply with usage' });
      return { text, spend };
    },
  };
};
