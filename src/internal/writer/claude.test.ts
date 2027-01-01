import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { childEnv, claudeFailure, claudeWriter } from './claude';
import { spendsOnFailure } from './selection';

const home = '/home/fixture';

/** Claude's own words for each kind of failure, from https://code.claude.com/docs/en/errors, and how each is read. */
test.each([
  { name: 'a Console credit balance used up is a billing refusal, recorded without its words', text: 'Credit balance is too low', failure: { _tag: 'OutsideServiceUnavailable', service: 'claude', reason: 'claude refused the request for billing' } },
  { name: 'a used-up credit balance naming its billing page is one too', text: 'Credit balance too low · Add funds: https://platform.claude.com/settings/billing', failure: { _tag: 'OutsideServiceUnavailable', service: 'claude', reason: 'claude refused the request for billing' } },
  { name: 'a plan limit keeps its words and their reset', text: "You've hit your weekly limit · resets 6am (UTC)", failure: { _tag: 'OutsideServiceUnavailable', service: 'claude', reason: "You've hit your weekly limit · resets 6am (UTC)" } },
  { name: 'a spend limit on usage credits stays a usage limit', text: "You've hit your monthly spend limit", failure: { _tag: 'OutsideServiceUnavailable', service: 'claude', reason: "You've hit your monthly spend limit" } },
  { name: "the server's own throttle stays a usage limit", text: 'API Error: Server is temporarily limiting requests (not your usage limit)', failure: { _tag: 'OutsideServiceUnavailable', service: 'claude', reason: 'API Error: Server is temporarily limiting requests (not your usage limit)' } },
  { name: 'a rejected 429 stays a failure of the call', text: 'Request rejected (429)', failure: { _tag: 'WriterError', reason: 'claude failed: Request rejected (429)' } },
  { name: 'an overload keeps its words', text: 'API Error: Repeated 529 Overloaded errors', failure: { _tag: 'OutsideServiceUnavailable', service: 'claude', reason: 'API Error: Repeated 529 Overloaded errors' } },
  { name: 'a signed-out account keeps its words', text: 'Not logged in · Please run /login', failure: { _tag: 'OutsideServiceUnavailable', service: 'claude', reason: 'Not logged in · Please run /login' } },
  { name: 'credentials the API rejects stay a failure of the call', text: 'Please run /login · API Error: 401 Invalid authentication credentials', failure: { _tag: 'WriterError', reason: 'claude failed: Please run /login · API Error: 401 Invalid authentication credentials' } },
  { name: 'an organization the API refuses stays a failure of the call', text: 'API Error: 400 ... This organization has been disabled.', failure: { _tag: 'WriterError', reason: 'claude failed: API Error: 400 ... This organization has been disabled.' } },
  { name: 'a server error stays a failure of the call', text: 'API Error: 500 Internal server error', failure: { _tag: 'WriterError', reason: 'claude failed: API Error: 500 Internal server error' } },
])('$name', ({ text, failure }) => {
  expect(claudeFailure({ text, reason: `claude failed: ${text}` })).toMatchObject(failure);
});

test.skipIf(process.platform === 'win32')('a call Claude refuses for billing fails as no try, under the subscription, with what it spent and none of its words', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'writer-billing-'));
  try {
    const command = join(folder, 'claude');
    writeFileSync(command, `#!/bin/sh
printf '%s\\n' '${JSON.stringify({ is_error: true, result: 'Credit balance too low · Add funds: https://platform.claude.com/settings/billing', total_cost_usd: 0, usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } })}'
`);
    chmodSync(command, 0o700);
    const writer = claudeWriter({ claudeCommand: command, claudeConfigDir: folder, model: 'claude-opus-test', scratch: join(folder, 'scratch'), tool: 'claude:.claude-test' });
    const failure = await Effect.runPromise(Effect.flip(Effect.gen(() => writer.write({ system: 'system', prompt: 'prompt' }))));
    expect(failure).toMatchObject({ _tag: 'OutsideServiceUnavailable', service: 'claude:.claude-test', reason: 'claude refused the request for billing' });
    expect(spendsOnFailure(failure)).toMatchObject([{ tool: 'claude:.claude-test', inputTokens: 2 }]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the default account runs claude with no CLAUDE_CONFIG_DIR, even one the daemon inherited', () => {
  process.env["CLAUDE_CONFIG_DIR"] = '/inherited';
  try {
    expect(childEnv(join(home, '.claude'), home)["CLAUDE_CONFIG_DIR"]).toBeUndefined();
  } finally {
    delete process.env["CLAUDE_CONFIG_DIR"];
  }
});

test('another account runs claude with its own folder as CLAUDE_CONFIG_DIR', () => {
  expect(childEnv(join(home, '.claude-alex'), home)["CLAUDE_CONFIG_DIR"]).toBe(join(home, '.claude-alex'));
});

test.skipIf(process.platform === 'win32')('a request longer than the OS lets a command line carry reaches claude whole, on standard input', async () => {
  const argMax = Number(Bun.spawnSync(['getconf', 'ARG_MAX'], { stdout: 'pipe' }).stdout.toString().trim());
  expect(argMax).toBeGreaterThan(0);
  const prompt = 'x'.repeat(argMax + 1);
  const folder = mkdtempSync(join(tmpdir(), 'writer-stdin-'));
  try {
    // This claude answers with the number of bytes it read on standard input.
    const command = join(folder, 'claude');
    writeFileSync(command, `#!/bin/sh
printf '{"is_error":false,"result":"%s","total_cost_usd":0,"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}\\n' "$(wc -c | tr -d ' ')"
`);
    chmodSync(command, 0o700);
    const writer = claudeWriter({ claudeCommand: command, claudeConfigDir: folder, model: 'claude-opus-test', scratch: join(folder, 'scratch'), tool: 'claude:.claude-test' });
    const written = await Effect.runPromise(Effect.gen(() => writer.write({ system: 'system', prompt })));
    expect(written.text).toBe(String(Buffer.byteLength(prompt)));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
