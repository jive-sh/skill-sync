import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { parseCodexOutput } from './codex';

test('parseCodexOutput reads agent messages, ignores reasoning and noise, and decodes usage', () => {
  const stdout = [
    'not json',
    'null',
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'final reply' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 5 } }),
  ].join('\n');
  expect(parseCodexOutput(stdout)).toEqual({
    maybeText: Option.some('final reply'),
    maybeError: Option.none(),
    maybeUsage: Option.some({ input_tokens: 12, cached_input_tokens: 4, output_tokens: 5 }),
    usedTool: false,
  });
});

test('parseCodexOutput flags non-reasoning tool items and malformed agent_message items', () => {
  const withTool = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls' } });
  expect(parseCodexOutput(withTool)).toEqual({
    maybeText: Option.none(),
    maybeError: Option.none(),
    maybeUsage: Option.none(),
    usedTool: true,
  });
  const missingItem = JSON.stringify({ type: 'item.completed' });
  expect(parseCodexOutput(missingItem).usedTool).toBe(true);
});

test('parseCodexOutput reads error and turn.failed messages alongside turn usage', () => {
  const stdout = [
    JSON.stringify({ type: 'error', message: 'transient warning' }),
    JSON.stringify({
      type: 'turn.failed',
      error: { message: 'You hit your usage limit. Try again at 10:00 PM.' },
      usage: { input_tokens: 8, cached_input_tokens: 2, cache_write_input_tokens: 1, output_tokens: 0 },
    }),
  ].join('\n');
  expect(parseCodexOutput(stdout)).toEqual({
    maybeText: Option.none(),
    maybeError: Option.some('You hit your usage limit. Try again at 10:00 PM.'),
    maybeUsage: Option.some({ input_tokens: 8, cached_input_tokens: 2, cache_write_input_tokens: 1, output_tokens: 0 }),
    usedTool: false,
  });
});

test('parseCodexOutput keeps turn.failed usage even when error payload lacks a string message', () => {
  const stdout = JSON.stringify({
    type: 'turn.failed',
    error: { code: 429 },
    usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 0 },
  });
  expect(parseCodexOutput(stdout)).toEqual({
    maybeText: Option.none(),
    maybeError: Option.none(),
    maybeUsage: Option.some({ input_tokens: 5, cached_input_tokens: 1, output_tokens: 0 }),
    usedTool: false,
  });
});
