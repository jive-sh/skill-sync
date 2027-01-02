import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Option, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { WriterError, type AcpLaunch, type InferenceSubscription, type UsageObservation, type Written } from './interface';
import { isUsageLimit } from './limit';
import { accountAvailability, unavailable } from './selection';
import { accountReading } from '../agents';
import { claude, claudeConfigDirEnv } from '../agents/claude';
import { homedir } from 'node:os';
import { ACP_ADAPTERS, acpAdapterLaunch } from './acp-adapter';

/**
 * Claude's own words where it could not do the work for a reason other than a usage limit (`isUsageLimit`): a 529, or "Not
 * logged in · Please run /login" from an account signed out. Read as the item's own failure, the 435 signed-out runs up to
 * 2026-12-09 each counted as a try and sent their item to the back of the queue.
 */
const CLAUDE_CANNOT = /overloaded|not logged in/i;
/** Claude's failure `text`: an outside one where its words say it could not do the work, else `WriterError` with `reason`. */
export const claudeFailure = (input: { readonly text: string; readonly reason: string }): WriterError | OutsideServiceUnavailable =>
  isUsageLimit(input.text) || CLAUDE_CANNOT.test(input.text) ? new OutsideServiceUnavailable({ service: 'claude', reason: input.text.slice(0, 600) }) : new WriterError({ reason: input.reason });

/** Which Claude account and model the calls run on, and where each call's system prompt file is written. */
export interface WriterConfig {
  /** The `claude` CLI to run: found where its installers put it, since the daemon runs with the service manager's PATH. */
  readonly claudeCommand: string;
  /** The Claude Code config folder whose sign-in the calls use (`CLAUDE_CONFIG_DIR`): it decides which account pays. */
  readonly claudeConfigDir: string;
  readonly model: string;
  readonly scratch: string;
  /** The name its calls and refusals are recorded under (`subscriptionName`). */
  readonly tool: string;
}

/** `claude -p --output-format json`'s result, the fields this module reads. */
const ClaudeResult = Schema.Struct({
  is_error: Schema.Boolean,
  result: Schema.String,
  total_cost_usd: Schema.Finite,
  usage: Schema.Struct({
    input_tokens: Schema.Finite,
    cache_read_input_tokens: Schema.Finite,
    cache_creation_input_tokens: Schema.Finite,
    output_tokens: Schema.Finite,
  }),
});
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeResult));

class ClaudeCliWriter implements InferenceSubscription {
  readonly provider = 'claude';
  get tool() { return this.config.tool; }
  get model() { return this.config.model; }

  async available(observation?: UsageObservation) {
    const maybeObservation = Option.fromUndefinedOr(observation);
    const now = Option.match(maybeObservation, { onNone: () => Date.now(), onSome: (obs) => obs.observedAt });
    const context = Option.match(maybeObservation, {
      onNone: () => ({ home: homedir(), now, findCommand: () => this.config.claudeCommand }),
      onSome: (obs) => ({ home: homedir(), now, findCommand: () => this.config.claudeCommand, liveOnly: obs }),
    });
    const account = await accountReading({
      tool: claude, account: this.config.claudeConfigDir,
      context,
    });
    return accountAvailability({ account, model: this.config.model, now });
  }
  constructor(private readonly config: WriterConfig) {}

  /** Looked for once: finding node can start the login shell. */
  private acpAgentCache: Option.Option<Option.Option<AcpLaunch>> = Option.none();

  /**
   * Claude Code's adapter, on the same account and the same Claude Code. It gets only what it needs to run (`HOME`, and a
   * `PATH`), never the daemon's other variables, as `ClaudeSession` gives a native turn.
   */
  acpAgent(): Option.Option<AcpLaunch> {
    if (Option.isSome(this.acpAgentCache)) return this.acpAgentCache.value;
    const { claudeCommand, claudeConfigDir } = this.config;
    const homeEnv = Option.match(Option.fromUndefinedOr(process.env['HOME']), {
      onNone: () => ({}),
      onSome: (HOME) => ({ HOME }),
    });
    const launch = acpAdapterLaunch({
      adapter: ACP_ADAPTERS.claude, home: homedir(),
      env: {
        ...homeEnv,
        ...claudeConfigDirEnv(claudeConfigDir, homedir()),
        CLAUDE_CODE_EXECUTABLE: claudeCommand,
      },
    });
    this.acpAgentCache = Option.some(launch);
    return launch;
  }

  *write(input: { readonly system: string; readonly prompt: string }): Effect.fn.Return<Written, WriterError | OutsideServiceUnavailable> {
    const { config } = this;
    // The system prompt goes in a file and the request on standard input, which `claude -p` reads
    // (https://code.claude.com/docs/en/headless#pipe-data-through-claude): the OS caps an argument's length, and Draft's
    // request, which carries every synced skill, failed to start with E2BIG from 2026-12-14.
    const systemFile = path.join(config.scratch, `system-${Bun.hash(input.system).toString(36)}.md`);
    yield* Effect.try({
      try: () => { fs.mkdirSync(config.scratch, { recursive: true }); if (!fs.existsSync(systemFile)) fs.writeFileSync(systemFile, input.system); },
      catch: (e) => new WriterError({ reason: `the system prompt file could not be written: ${String(e)}` }),
    });
    const out = yield* Effect.tryPromise({
      try: async () => {
        const proc = Bun.spawn(
          [config.claudeCommand, '-p', '--model', config.model, '--setting-sources', '', '--tools', '', '--no-session-persistence', '--output-format', 'json', '--system-prompt-file', systemFile],
          { cwd: config.scratch, stdin: new Blob([input.prompt]), stdout: 'pipe', stderr: 'pipe', env: childEnv(config.claudeConfigDir) },
        );
        const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { stdout, stderr, code };
      },
      // A CLI that cannot be started could not do the work: the next writer is tried (`selectWriter`).
      catch: (e) => unavailable(this.tool, `could not start: ${String(e)}`),
    });
    const parsed = yield* Effect.mapError(decodeResult(out.stdout), () => claudeFailure({ text: out.stdout + out.stderr, reason: `claude exited ${out.code}: ${(out.stdout + out.stderr).slice(0, 600)}` }));
    const spend = {
        tool: this.tool,
        model: config.model,
        inputTokens: parsed.usage.input_tokens,
        cacheReadTokens: parsed.usage.cache_read_input_tokens,
        cacheWriteTokens: parsed.usage.cache_creation_input_tokens,
        outputTokens: parsed.usage.output_tokens,
        costUsd: parsed.total_cost_usd,
    };
    if (parsed.is_error) {
      const error = claudeFailure({ text: parsed.result, reason: `claude failed: ${parsed.result.slice(0, 600)}` });
      return yield* Effect.fail(error instanceof OutsideServiceUnavailable ? unavailable(this.tool, error.reason, spend) : error);
    }
    return { text: parsed.result, spend };
  }
}

export const claudeWriter = (config: WriterConfig): InferenceSubscription => new ClaudeCliWriter(config);

/**
 * The service's own environment with the account set, and none of the variables a running Claude Code session gives the
 * processes it starts: a call made from inside a session would otherwise act as part of it.
 */
export const childEnv = (claudeConfigDir: string, home = homedir()): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    const maybeValue = Option.fromUndefinedOr(v);
    if (Option.isSome(maybeValue) && !k.startsWith('CLAUDE_CODE') && k !== 'CLAUDECODE' && k !== 'CLAUDE_CONFIG_DIR') {
      env[k] = maybeValue.value;
    }
  }
  return { ...env, ...claudeConfigDirEnv(claudeConfigDir, home) };
};
