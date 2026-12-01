import { claudeWriter } from './claude';
import { codexWriter } from './codex';
import { selectWriter } from './selection';

export function liveWriters(input: {
  readonly home: string;
  readonly scratch: string;
  readonly claudeCommand: string | undefined;
  readonly claudeConfigDir: string;
  readonly claudeModel: string;
}) {
  const backends = [
    input.claudeCommand === undefined ? undefined : claudeWriter({
      claudeCommand: input.claudeCommand, claudeConfigDir: input.claudeConfigDir, model: input.claudeModel, scratch: input.scratch,
    }),
    codexWriter(input),
  ].filter(backend => backend !== undefined);
  return backends.length === 0 ? undefined : selectWriter(backends);
}
