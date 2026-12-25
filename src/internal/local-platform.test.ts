import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ensureEngineIndexes } from '@jive-sh/workflow-platform';
import { Effect, Layer } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runner } from './local-platform';

const root = mkdtempSync(join(tmpdir(), 'local-platform-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const indexesOf = (file: string) => {
  const db = new Database(file, { readonly: true });
  try {
    return (db.query(`SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
};

test('an engine a runner starts has every index the platform reads it with', async () => {
  const file = join(root, 'engine.db');
  await Effect.runPromise(Effect.scoped(Layer.build(runner('local-platform-test', file))));
  const started = indexesOf(file);
  ensureEngineIndexes(file);
  expect(indexesOf(file)).toEqual(started);
});
