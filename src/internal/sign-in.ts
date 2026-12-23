/** The signed-in account of one source: its token, from the command its settings name, kept a few minutes, or from a file of its own. */
import { Effect, Result } from 'effect';
import fs from 'node:fs';
import { findCommand, runCommand } from './agents/command';
import { type ServiceUnavailable, SignInExpired } from './service-failures';

/** Shorter than any token's life, so a token is asked for again before it runs out. */
const KEPT_MS = 10 * 60_000;
const COMMAND_LIMIT_MS = 30_000;

/**
 * What a failed token command said, as far as it may be kept: its first line, with each run of characters a token is made of
 * that is long enough to be one taken out. It goes into logs, the database and `skill-sync watching`.
 */
export const firstLineRedacted = (stderr: string): string =>
  (stderr.trim().split('\n')[0] ?? '').trim().replace(/[A-Za-z0-9._~+/=-]{20,}/g, '[redacted]').slice(0, 200);

export interface ISignIn {
  /** The access token: the kept one, or a new one when `fresh` or it is old. */
  token(input: { readonly fresh: boolean }): Effect.fn.Return<string, SignInExpired | ServiceUnavailable>;
}

export class CommandSignIn implements ISignIn {
  private kept: { readonly token: string; readonly at: number } | null = null;

  constructor(private readonly input: { readonly service: string; readonly command: ReadonlyArray<string>; readonly home: string }) {}

  *token({ fresh }: { readonly fresh: boolean }): Effect.fn.Return<string, SignInExpired> {
    if (!fresh && this.kept !== null && Date.now() - this.kept.at < KEPT_MS) return this.kept.token;
    const { service, command, home } = this.input;
    const program = command[0]!;
    const failed = (reason: string) => new SignInExpired({ service, reason, plain: `${service} needs signing in again: ${reason}` });
    // The service manager's PATH is not the shell's, so a bare name is looked for where installers put it.
    const found = program.includes('/') ? program : findCommand({ name: program, home });
    if (found === undefined) return yield* Effect.fail(failed(`its token command, ${program}, was not found on this machine`));
    const ran = yield* Effect.promise(() => runCommand({ command: found, args: command.slice(1), env: process.env, cwd: home, timeoutMs: COMMAND_LIMIT_MS }));
    const token = ran.stdout.trim();
    // Its output is never in the reason: it is a credential where the command half worked.
    if (ran.failure !== undefined || ran.status !== 0 || token === '') {
      const said = firstLineRedacted(ran.stderr);
      return yield* Effect.fail(failed(`its token command gave no token (${ran.failure ?? `exit ${String(ran.status)}`})${said === '' ? '' : `: ${said}`}`));
    }
    this.kept = { token, at: Date.now() };
    return token;
  }
}

/**
 * A token kept in a file of its own on this machine, such as a Discord bot's, which no command prints: read on every request,
 * so a token written there is used from the next one, and never kept here.
 */
export class FileSignIn implements ISignIn {
  constructor(private readonly input: { readonly service: string; readonly file: string; readonly missing: string; readonly requirePrivate?: boolean }) {}

  *token(): Effect.fn.Return<string, SignInExpired> {
    const { service, file, missing } = this.input;
    const read = yield* Effect.result(Effect.try(() => {
      if (!this.input.requirePrivate) return fs.readFileSync(file, 'utf8').trim();
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) return '';
        return fs.readFileSync(fd, 'utf8').trim();
      } finally {
        fs.closeSync(fd);
      }
    }));
    if (Result.isFailure(read) || read.success === '') return yield* Effect.fail(new SignInExpired({ service, reason: `${file} holds no token`, plain: missing }));
    return read.success;
  }
}
