import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { childEnv } from './claude';

const home = '/home/fixture';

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
