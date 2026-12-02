/**
 * THE COMMENT WATCH ON THE WORKFLOW PLATFORM: the facts the platform cannot know about it, and where its records live, a
 * database and an engine of its own beside skill refinement's.
 */
import { createWorkflowPlatform, sqliteStorage, type ProcessIdentity, type RunLightNow, type TextStore } from '@jive-sh/workflow-platform';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_ROOT, watchDatabase, watchEngineDatabase, watchTexts } from './paths';

const runLightNow: RunLightNow = (command, options) => {
  const r = Bun.spawnSync([...command], { stdout: 'pipe', stderr: 'pipe', ...(options?.env === undefined ? {} : { env: { ...process.env, ...options.env } }) });
  return { code: r.exitCode, stdout: r.stdout.toString(), stdoutBytes: new Uint8Array(r.stdout), stderr: r.stderr.toString() };
};

/** When a process started, in unix seconds, as `ps` reports it; none for a process that is gone. */
const startedAtOf = (pid: number): number | null => {
  const r = runLightNow(['ps', '-o', 'lstart=', '-p', String(pid)]);
  const at = Date.parse(r.stdout.trim());
  return r.code === 0 && !Number.isNaN(at) ? Math.floor(at / 1000) : null;
};

let self: ProcessIdentity | null = null;
const thisProcess = (): ProcessIdentity => {
  self ??= { pid: process.pid, startedAt: startedAtOf(process.pid) ?? Math.floor(Date.now() / 1000) };
  return self;
};
const isAlive = (p: ProcessIdentity): boolean => startedAtOf(p.pid) === p.startedAt;

/** Texts by content hash, one file each: each reply's. */
export const textStore = (folder: string): TextStore => ({
  write: (text) => {
    const sha = new Bun.CryptoHasher('sha256').update(text).digest('hex');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, sha);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(`${file}.new`, text);
      fs.renameSync(`${file}.new`, file);
    }
    return sha;
  },
  read: (sha) => {
    const text = fs.readFileSync(path.join(folder, sha), 'utf8');
    if (new Bun.CryptoHasher('sha256').update(text).digest('hex') !== sha) throw new Error(`text ${sha} does not match its hash`);
    return text;
  },
});

export const commentWatchPlatform = (folder: string) => {
  fs.mkdirSync(folder, { recursive: true });
  return createWorkflowPlatform<never>({
    project: {
      sourceRoot: CODE_ROOT,
      tree: { root: folder, snapshots: path.join(folder, 'step-files'), notTree: [] },
      texts: textStore(watchTexts(folder)),
      runLightNow,
      processes: { thisProcess, isAlive },
      stepRecordVariable: 'COMMENT_WATCH_STEP_RECORD',
      isTransientFailure: (e) => String(e).includes('database is locked'),
      cpu: { limit: () => os.cpus().length, newestUse: () => null },
    },
    storage: sqliteStorage({
      stepRecordsFile: () => watchDatabase(folder),
      engineFile: () => watchEngineDatabase(folder),
      budgetsFile: () => watchDatabase(folder),
      processes: { thisProcess, isAlive },
    }),
  });
};
