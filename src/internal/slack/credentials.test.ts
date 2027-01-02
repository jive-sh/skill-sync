import { expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { slackTokenFile } from './app';
import { INVALID_TOKENS, readSlackTokens, saveSlackTokens } from './credentials';
import { tokens } from './fake-slack.test';

test('slackTokenFile resolves default and custom installation token paths', () => {
  expect(slackTokenFile('/home/alice')).toBe(path.join('/home/alice', '.jive', 'comment-watch-slack-tokens'));
  expect(slackTokenFile('/home/alice', { appId: 'A1', teamId: 'T1', botUser: 'U1' })).toBe(
    path.join('/home/alice', '.jive', 'comment-watch-slack-tokens'),
  );
  expect(slackTokenFile('/home/alice', { appId: 'A1', teamId: 'T1', botUser: 'U1', tokenFile: 'comment-watch-slack-tokens-work' })).toBe(
    path.join('/home/alice', '.jive', 'comment-watch-slack-tokens-work'),
  );
});

test('saveSlackTokens and readSlackTokens round-trip valid private files and reject weak permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-creds-'));
  try {
    const file = path.join(dir, 'nested', 'tokens.json');
    Effect.runSync(saveSlackTokens({ file, tokens }));
    expect(Effect.runSync(readSlackTokens(file))).toEqual(tokens);

    if (process.platform !== 'win32') {
      fs.chmodSync(file, 0o644);
      const insecure = Effect.runSync(Effect.result(readSlackTokens(file)));
      expect(Result.isFailure(insecure)).toBe(true);
      if (Result.isFailure(insecure)) {
        expect(insecure.failure._tag).toBe('SignInExpired');
        expect(insecure.failure.reason).toBe(INVALID_TOKENS);
      }
    }

    const missing = Effect.runSync(Effect.result(readSlackTokens(path.join(dir, 'missing.json'))));
    expect(Result.isFailure(missing)).toBe(true);
    if (Result.isFailure(missing)) {
      expect(missing.failure._tag).toBe('SignInExpired');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
