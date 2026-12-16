import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { claudeWriter } from './claude';
import { meetsActionBar } from '../skill-refinement/workflow/skill-refinement';
import { canRetryWithAlternate, retryAt, retryInput } from '../skill-refinement/workflow/retry';
import { codexWriter } from './codex';
import { liveWriters } from './live';
import { accountAvailability, selectWriter } from './selection';

const prompt = { system: 'system', prompt: 'reply' };
const now = Date.parse('2026-12-01T19:00:00Z') / 1000;
const utc = (s: string) => Date.parse(s) / 1000;

function fixture(options: { claude?: 'ready' | 'limited' | 'partial' | 'signed out' | 'full' | 'failing'; codex?: 'ready' | 'limited' | 'signed out'; first?: 'claude' | 'codex' }) {
  const home = mkdtempSync(join(tmpdir(), 'writer-fake-'));
  const scratch = join(home, 'scratch');
  mkdirSync(scratch);
  const writeCommand = (tool: string, source: string) => {
    const executable = join(home, tool);
    writeFileSync(executable, '#!/bin/sh\n' + source);
    chmodSync(executable, 0o700);
    return executable;
  };
  const claude = options.claude === undefined ? undefined : claudeWriter({
    claudeCommand: writeCommand('claude', `
if [ "$1" = auth ]; then printf '%s\\n' '${options.claude === 'signed out' ? '{"loggedIn":false}' : '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org"}'}'; exit 0; fi
if [ "$2" = /usage ]; then printf '%s\\n' '${options.claude === 'full' ? 'Current week (all models): 100% used · resets 6am (UTC)' : 'Current session: 2% used'}'; exit 0; fi
if [ '${options.claude}' = 'partial' ] && [ "$(cat)" = candidate ]; then
printf '%s\\n' '{"is_error":true,"result":"You hit your weekly limit · resets 6am (UTC)","total_cost_usd":0,"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}'
exit 0
fi
printf '%s\\n' '${JSON.stringify({
  is_error: options.claude === 'limited' || options.claude === 'failing',
  result: options.claude === 'limited' ? 'You hit your weekly limit · resets 6am (UTC)' : options.claude === 'failing' ? 'API Error: 500 Internal server error' : 'claude',
  total_cost_usd: 0.01, usage: { input_tokens: 3, cache_creation_input_tokens: 4, cache_read_input_tokens: 5, output_tokens: 6 },
})}'`),
    claudeConfigDir: home, model: 'claude-opus-test', scratch,
  });
  const codex = options.codex === undefined ? undefined : codexWriter({
    home, scratch, command: writeCommand('codex', `
if [ "$1" = app-server ]; then exit 1; fi
if [ "$1" = login ]; then exit ${options.codex === 'signed out' ? '1' : '0'}; fi
case " $* " in *' --ephemeral --json '*) ;; *) exit 4;; esac
if [ '${options.codex}' = 'limited' ]; then
printf '%s\\n' '{"type":"turn.failed","error":{"message":"You hit your usage limit. Try again at 10:00 PM."}}'
exit 1
fi
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"codex"}}' '{"type":"turn.completed","usage":{"input_tokens":11,"cached_input_tokens":4,"cache_write_input_tokens":2,"output_tokens":3}}'
`),
  });
  const backends = options.first === 'codex' ? [codex, claude] : [claude, codex];
  return { ...selectWriter(backends.filter(backend => backend !== undefined), () => now), home };
}

test.skipIf(process.platform === 'win32')('Claude is preferred, an absent or signed-out tool does not prevent using the other', async () => {
  const write = (config: Parameters<typeof fixture>[0]) => Effect.runPromise(Effect.gen(() => fixture(config).writer.write(prompt)));
  expect((await write({ claude: 'ready', codex: 'ready' })).text).toBe('claude');
  expect((await write({ claude: 'ready' })).text).toBe('claude');
  expect((await write({ codex: 'ready' })).text).toBe('codex');
  expect((await write({ claude: 'signed out', codex: 'ready' })).text).toBe('codex');
});

test.skipIf(process.platform === 'win32')('a mid-call limit switches tool and reports both attempts', async () => {
  const pool = fixture({ claude: 'limited', codex: 'ready' });
  const result = await Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)));
  expect(result.text).toBe('codex');
  expect(result.spend).toMatchObject({ tool: 'codex', model: 'gpt-6.2-sol', inputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 });
  expect(result.earlierAttempts).toMatchObject([{ tool: 'claude', inputTokens: 3, costUsd: 0.01 }]);
});

test.skipIf(process.platform === 'win32')('a failed tool never contributes replies to a comparison retried on another tool', async () => {
  const pool = fixture({ claude: 'partial', codex: 'ready' });
  const result = await Effect.runPromise(pool.run(backend => Effect.forEach(['baseline', 'candidate'], text =>
    Effect.map(Effect.gen(() => backend.write({ ...prompt, prompt: text })), result => result.text))));
  expect(result).toEqual(['codex', 'codex']);
});

test.skipIf(process.platform === 'win32').each([
  { first: 'claude', next: 'codex' },
  { first: 'codex', next: 'claude' },
])('a $first CLI that cannot be started passes the call to $next', async ({ first, next }) => {
  const pool = fixture({ claude: 'ready', codex: 'ready', first });
  // Both read as signed in, and the reading is kept; then the first one's CLI is gone when the call starts it.
  expect(await pool.available()).toEqual([first, next]);
  rmSync(join(pool.home, first));
  const written = await Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)));
  expect(written.text).toBe(next);
});

test.skipIf(process.platform === 'win32')('a Claude error that is not a refusal still fails the call, and Codex is not tried', async () => {
  const pool = fixture({ claude: 'failing', codex: 'ready' });
  const failure = await Effect.runPromise(Effect.flip(Effect.gen(() => pool.writer.write(prompt))));
  expect(failure).toMatchObject({ _tag: 'WriterError', reason: 'claude failed: API Error: 500 Internal server error' });
});

test.skipIf(process.platform === 'win32')('two limited tools report the earlier reset', async () => {
  const pool = fixture({ claude: 'limited', codex: 'limited' });
  const failure = await Effect.runPromise(Effect.flip(Effect.gen(() => pool.writer.write(prompt))));
  expect(failure).toMatchObject({ reason: expect.stringContaining('retry at 2026-12-01T22:00:00.000Z') });
});

test('the action judge must meet the complete original bar, and a missing calibration cannot pass', () => {
  expect(meetsActionBar({ rejected: 66, total: 68, expected: 67, baseline: 68 })).toBe(false);
  expect(meetsActionBar({ rejected: 67, total: 68, expected: 67, baseline: 68 })).toBe(true);
  expect(meetsActionBar({ rejected: 0, total: 0, expected: 0, baseline: 0 })).toBe(false);
});

test('a parked Claude limit is due on an available alternate with the same retry input after completion', () => {
  const old = { why: 'failed: OutsideServiceUnavailable: service=claude reason=You hit your weekly limit · resets 6am (UTC)', at: now };
  const reset = utc('2026-12-02T06:00:00Z');
  expect(canRetryWithAlternate(old, ['claude'])).toBe(false);
  expect(canRetryWithAlternate(old, ['codex'])).toBe(true);
  expect(retryInput({ outcomes: [old], now })).toBeNull();
  expect(retryInput({ outcomes: [old], now, unlocked: [old.at] })).toBe(reset);
  expect(retryInput({ outcomes: [old, { why: 'no candidate wins', at: now + 1 }], now: now + 2, unlocked: [old.at] })).toBe(reset);
  expect(retryAt({ why: 'failed: OutsideServiceUnavailable: service=codex reason=You hit your usage limit. Try again at Dec 3rd, 2026 11:00 PM.', at: now }))
    .toBe(utc('2026-12-03T23:00:00Z'));
});

test.skipIf(process.platform === 'win32')('a limit /usage reads as used up does not keep Claude from being tried: only its refusal does', async () => {
  const write = (config: Parameters<typeof fixture>[0]) => Effect.runPromise(Effect.gen(() => fixture(config).writer.write(prompt)));
  expect((await write({ claude: 'full' })).text).toBe('claude');
  expect((await write({ claude: 'full', codex: 'ready' })).text).toBe('claude');
});

test('an account is kept out only when its sign-in cannot be verified', () => {
  const week = { name: 'weekly', minutes: 7 * 24 * 60, usedPercent: 100, resetsAt: Date.parse('2026-12-15T06:00:00Z') };
  const full = { state: 'reading' as const, asOf: 0, source: 'account' as const, windows: [week] };
  expect(accountAvailability({ identity: { id: 'org', email: 'fixture@example.org', plan: 'max' }, limits: full })).toEqual({ available: true });
  expect(accountAvailability({ identity: null, limits: full })).toEqual({ available: false, reason: 'signed out or sign-in could not be verified' });
});

test.skipIf(process.platform === 'win32')('a Claude account that refuses passes the call to the machine\'s next Claude account', async () => {
  const home = mkdtempSync(join(tmpdir(), 'writer-accounts-'));
  const scratch = join(home, 'scratch');
  const first = join(home, '.claude-first');
  const second = join(home, '.claude-second');
  for (const dir of [scratch, first, second]) mkdirSync(dir);
  const command = join(home, 'claude');
  const result = (input: { readonly isError: boolean; readonly result: string }) => JSON.stringify({
    is_error: input.isError, result: input.result, total_cost_usd: 0.01, usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
  });
  writeFileSync(command, `#!/bin/sh
if [ "$1" = auth ]; then printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org"}'; exit 0; fi
if [ "$2" = /usage ]; then printf '%s\\n' 'Current session: 2% used'; exit 0; fi
if [ "$CLAUDE_CONFIG_DIR" = '${first}' ]; then printf '%s\\n' '${result({ isError: true, result: 'You hit your weekly limit · resets 6am (UTC)' })}'; exit 0; fi
printf '%s\\n' '${result({ isError: false, result: 'second account' })}'
`);
  chmodSync(command, 0o700);
  const writers = liveWriters({ home, scratch, claudeCommand: command, claudeConfigDir: first, otherClaudeConfigDirs: [first, second], claudeModel: 'claude-opus-test' })!;
  expect(writers.tools.slice(0, 2)).toEqual(['claude', 'claude:.claude-second']);
  const written = await Effect.runPromise(Effect.gen(() => writers.writer.write(prompt)));
  expect(written.text).toBe('second account');
  expect(written.spend.tool).toBe('claude:.claude-second');
  expect(written.earlierAttempts).toMatchObject([{ tool: 'claude' }]);
});
