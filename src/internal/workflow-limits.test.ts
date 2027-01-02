import { afterAll, expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commentWatchPlatform } from './comment-watch/platform';
import { watchDatabase } from './comment-watch/paths';
import { setWorkflowLimit, startLimits } from './workflow-limits';

const root = mkdtempSync(join(tmpdir(), 'workflow-limits-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

/** One machine's records, and each workflow's limits as the platform reads them. */
const machine = (name: string) => {
  const folder = join(root, name);
  const platform = commentWatchPlatform(folder);
  return { records: watchDatabase(folder), limitsOf: (workflow: string) => Effect.runPromise(platform.storage.budgets.limitsOf(workflow)) };
};

test('starting limits never replace the ones the owner set', async () => {
  const { records, limitsOf } = machine('start');
  await Effect.runPromise(setWorkflowLimit(records, { workflow: 'Held', limit: 'runs', value: 0 }));
  const starting = startLimits(records, [{ workflow: 'Held', agents: 1 }, { workflow: 'New', agents: 1 }, { workflow: 'No agents', agents: 0 }]);
  await Effect.runPromise(starting);
  await Effect.runPromise(starting);
  expect(await limitsOf('Held')).toEqual({ agents: 0, runs: 0 });
  expect(await limitsOf('New')).toEqual({ agents: 1, runs: 1 });
  expect(await limitsOf('No agents')).toEqual({ agents: 0, runs: 1 });
});

test('setting one limit leaves the other, and clearing the run limit gives the default back', async () => {
  const { records, limitsOf } = machine('set');
  await Effect.runPromise(startLimits(records, [{ workflow: 'New', agents: 1 }]));
  await Effect.runPromise(setWorkflowLimit(records, { workflow: 'New', limit: 'agents', value: 3 }));
  expect(await limitsOf('New')).toEqual({ agents: 3, runs: 1 });
  const noLimit = Option.getOrNull(Option.none());
  await Effect.runPromise(setWorkflowLimit(records, { workflow: 'New', limit: 'runs', value: noLimit }));
  expect(await limitsOf('New')).toEqual({ agents: 3, runs: noLimit });
  await expect(Effect.runPromise(setWorkflowLimit(records, { workflow: 'New', limit: 'agents', value: noLimit }))).rejects.toThrow('needs a number');
  expect(await limitsOf('New')).toEqual({ agents: 3, runs: noLimit });
});
