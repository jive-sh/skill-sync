import { Effect, Option, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import type { WatchStoreError } from '../store/interface';
import type { ServiceUnavailable } from '../source/interface';
import { DRAFTING_INSTRUCTIONS, draftingUnavailable, type DraftingTurn, type IDraftingSession } from './drafting';

const Result = Schema.fromJsonString(Schema.Struct({
  type: Schema.Literal('result'), subtype: Schema.Literal('success'), is_error: Schema.Literal(false),
  // Empty text from a confirmed successful turn is a refused draft. A missing or malformed receipt is still uncertain.
  session_id: Schema.String, result: Schema.String,
}));

const SERVICE = 'Claude Code';
const unavailable = (reason: string) => draftingUnavailable({ service: SERVICE, reason });

/**
 * The `native` variant's session: Claude Code run directly, with no tools, resuming the conversation's own session for a
 * follow-up. Only a successful exit publishes a receipt. A restarted watch can consume that receipt but never repeat the turn.
 */
export class ClaudeSession implements IDraftingSession {
  readonly service = SERVICE;
  readonly resumes = true;

  constructor(private readonly config: {
    readonly folder: string;
    readonly command: string;
    readonly account: string;
    readonly timeoutMs?: number;
  }) {}

  private receipt(id: string) { return path.join(this.config.folder, `${id}.json`); }

  *turn({ id, run, message, beforeSend, wake }: DraftingTurn): Effect.fn.Return<Option.Option<string>, ServiceUnavailable | WatchStoreError> {
    const receipt = this.receipt(id);
    if (Option.isSome(Option.fromNullOr(run.dispatched))) {
      const result = yield* Effect.try({
        try: () => Schema.decodeUnknownOption(Result)(fs.readFileSync(receipt, 'utf8')),
        catch: () => unavailable('waiting for the original process or its exit is unknown'),
      });
      if (Option.isNone(result) || result.value.session_id !== run.session) {
        return yield* Effect.fail(unavailable('no valid result from the assigned session'));
      }
      return Option.some(result.value.result);
    }

    const { folder, command, account, timeoutMs } = this.config;
    const pending = `${receipt}.pending`;
    yield* Effect.try({
      try: () => fs.mkdirSync(folder, { recursive: true, mode: 0o700 }),
      catch: () => unavailable('cannot create the private output folder'),
    });
    yield* beforeSend;
    yield* Effect.try({
      try: () => {
        const fd = fs.openSync(pending, 'wx', 0o600);
        try {
          // Never pass the daemon environment, webhook credentials, tools, plugins or project settings to a comment.
          const env: Record<string, string> = { CLAUDE_CONFIG_DIR: account };
          const maybeHome = Option.fromUndefinedOr(process.env['HOME']);
          if (Option.isSome(maybeHome)) env['HOME'] = maybeHome.value;
          const maybePath = Option.fromUndefinedOr(process.env['PATH']);
          if (Option.isSome(maybePath)) env['PATH'] = maybePath.value;
          const child = Bun.spawn([
            command, '-p', '--output-format', 'json', run.resume ? '--resume' : '--session-id', run.session,
            '--restricted', '--safe-mode', '--tools', '', '--disallowedTools', 'mcp__*', '--strict-mcp-config',
            '--disable-slash-commands', '--permission-mode', 'dontAsk', '--setting-sources', '', '--system-prompt', DRAFTING_INSTRUCTIONS,
          ], {
            cwd: folder, stdin: new Blob([message]), stdout: fd, stderr: 'ignore',
            env,
            timeout: Option.getOrElse(Option.fromUndefinedOr(timeoutMs), () => 300_000), killSignal: 'SIGKILL',
          });
          void child.exited.then((code) => {
            if (code === 0) fs.renameSync(pending, receipt);
            else fs.rmSync(pending, { force: true });
          }).catch(() => { /* No receipt means unknown. The claim still prevents a second launch. */ }).finally(wake);
        } finally {
          fs.closeSync(fd);
        }
      },
      catch: () => unavailable('launch unconfirmed, holding the original claim'),
    });
    return Option.none();
  }

  release(id: string) { fs.rmSync(this.receipt(id), { force: true }); }
}
