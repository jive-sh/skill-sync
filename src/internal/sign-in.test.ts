import { expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandSignIn, FileSignIn, firstLineRedacted } from './sign-in';

test.each([
  { name: 'only its first line is kept', stderr: 'gcloud failed\nTraceback: line 2\nline 3\n', kept: 'gcloud failed' },
  { name: 'what could be a token is taken out', stderr: 'refreshed ya29.a0AfB_byC-token_part.Q9 for you, then failed\n', kept: 'refreshed [redacted] for you, then failed' },
  { name: 'a GitHub token too', stderr: 'bad credentials for ghp_16C7e42F292c6912E7710c838347Ae178B4a\n', kept: 'bad credentials for [redacted]' },
  { name: 'nothing said is nothing', stderr: '\n', kept: '' },
])('what a failed token command said: $name', ({ stderr, kept }) => {
  expect(firstLineRedacted(stderr)).toBe(kept);
});

test('a token command that fails is known by its exit and its first line, never by a token it printed', async () => {
  const signIn = new CommandSignIn({
    service: 'Google Docs', home: import.meta.dir,
    command: ['/bin/sh', '-c', 'echo ya29.a0AfB_byC-printed-on-stdout-0123456789; echo "could not refresh ya29.a0AfB_byC-token_part.Q9" >&2; echo "the rest of it" >&2; exit 3'],
  });
  const got = await Effect.runPromise(Effect.result(Effect.gen(() => signIn.token({ fresh: true }))));
  expect(Result.isFailure(got) && got.failure.reason).toBe('its token command gave no token (exit 3): could not refresh [redacted]');
});

test('an empty token command fails cleanly with SignInExpired', async () => {
  const signIn = new CommandSignIn({ service: 'Google Docs', home: import.meta.dir, command: [] });
  const got = await Effect.runPromise(Effect.result(Effect.gen(() => signIn.token({ fresh: true }))));
  expect(Result.isFailure(got) && got.failure.reason).toBe('its token command is empty');
});

test('FileSignIn reads a token file and fails when missing or blank', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-sync-sign-in-'));
  try {
    const file = join(dir, 'token');
    const signIn = new FileSignIn({ service: 'Discord', file, missing: 'missing token' });
    const missing = await Effect.runPromise(Effect.result(Effect.gen(() => signIn.token())));
    expect(Result.isFailure(missing) && missing.failure.plain).toBe('missing token');

    writeFileSync(file, '  \n');
    const blank = await Effect.runPromise(Effect.result(Effect.gen(() => signIn.token())));
    expect(Result.isFailure(blank) && blank.failure.plain).toBe('missing token');

    writeFileSync(file, '  secret-token-value \n');
    const ok = await Effect.runPromise(Effect.result(Effect.gen(() => signIn.token())));
    expect(Result.isSuccess(ok) && ok.success).toBe('secret-token-value');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
