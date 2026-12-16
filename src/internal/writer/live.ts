import path from 'node:path';
import { claudeWriter } from './claude';
import { codexWriter } from './codex';
import { selectWriter } from './selection';

/**
 * The writers in the order they are tried: Claude on `claudeConfigDir`, Claude on each of `otherClaudeConfigDirs`, then
 * Codex. A writer that refuses (a usage limit, an overload) or cannot be started passes the call to the next
 * (`selectWriter`).
 */
export function liveWriters(input: {
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
  readonly claudeConfigDir: string;
  /** The machine's other Claude accounts, tried after `claudeConfigDir`; none unless a caller gives them. */
  readonly otherClaudeConfigDirs?: ReadonlyArray<string>;
  readonly claudeModel: string;
}) {
  const { claudeCommand } = input;
  const claudeAccounts = claudeCommand === undefined ? [] : [
    claudeWriter({ claudeCommand, claudeConfigDir: input.claudeConfigDir, model: input.claudeModel, scratch: input.scratch }),
    ...(input.otherClaudeConfigDirs ?? []).filter(dir => dir !== input.claudeConfigDir).map(dir => claudeWriter({
      claudeCommand, claudeConfigDir: dir, model: input.claudeModel, scratch: input.scratch, tool: 'claude:' + path.basename(dir),
    })),
  ];
  const backends = [...claudeAccounts, codexWriter(input)].filter(backend => backend !== undefined);
  return backends.length === 0 ? undefined : selectWriter(backends);
}
