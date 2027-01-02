import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Option } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { engineDatabase, type WorkflowFolders } from './paths';
import { otherLiveRunnerOption, workerEnabled } from './service';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-refinement-service-'));
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('otherLiveRunnerOption returns none when absent, malformed, or stale, and some for a live runner', async () => {
  const local = path.join(root, 'local');
  const skills = path.join(root, 'skills');
  fs.mkdirSync(local, { recursive: true });
  fs.mkdirSync(skills, { recursive: true });
  const folders: WorkflowFolders = { local, skills };
  const now = Date.parse('2026-11-17T11:00:00Z');
  const beat = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

  expect(await otherLiveRunnerOption(folders, now)).toEqual(Option.none());

  const db = new Database(engineDatabase(folders), { create: true });
  db.run('CREATE TABLE cluster_runners (machine_id INTEGER PRIMARY KEY, address TEXT, runner TEXT, healthy INTEGER, last_heartbeat TEXT)');
  const insert = db.query("INSERT INTO cluster_runners (address, runner, healthy, last_heartbeat) VALUES (?, '{}', 1, ?)");
  insert.run('skill-refinement:', beat(now - 5_000));
  insert.run('skill-refinement:not-a-pid', beat(now - 5_000));
  insert.run(`skill-refinement:${process.pid}`, beat(now - 5_000));
  insert.run(`skill-refinement:${process.ppid}`, beat(now - 120_000));
  db.close();

  expect(await otherLiveRunnerOption(folders, now)).toEqual(Option.none());

  const live = new Database(engineDatabase(folders));
  live.query("INSERT INTO cluster_runners (address, runner, healthy, last_heartbeat) VALUES (?, '{}', 1, ?)").run(`skill-refinement:${process.ppid}`, beat(now - 5_000));
  live.close();

  const found = await otherLiveRunnerOption(folders, now);
  expect(Option.isSome(found)).toBe(true);
  if (Option.isSome(found)) expect(found.value).toContain(`process ${process.ppid} runs it`);
});

test('workerEnabled handles absent, unlimited runs, and paused limits', () => {
  const NONE = Option.getOrNull(Option.none());
  const UNSET = Option.getOrUndefined(Option.none());
  expect(workerEnabled(NONE)).toBe(false);
  expect(workerEnabled(UNSET)).toBe(false);
  expect(workerEnabled({ agents: 0, runs: NONE })).toBe(false);
  expect(workerEnabled({ agents: 1, runs: 0 })).toBe(false);
  expect(workerEnabled({ agents: 1, runs: NONE })).toBe(true);
  expect(workerEnabled({ agents: 2, runs: 3 })).toBe(true);
});
