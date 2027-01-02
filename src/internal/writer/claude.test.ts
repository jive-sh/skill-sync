import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Option } from 'effect';
import { childEnv, claudeWriter } from './claude';

const home = '/home/fixture';

test('the default account runs claude with no CLAUDE_CONFIG_DIR, even one the daemon inherited', () => {
  process.env["CLAUDE_CONFIG_DIR"] = '/inherited';
  try {
    expect(Option.isNone(Option.fromUndefinedOr(childEnv(join(home, '.claude'), home)["CLAUDE_CONFIG_DIR"]))).toBe(true);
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
