/** A single platform setup for all local workflows. Keep their durable stores in place across upgrades. */
import { Database } from 'bun:sqlite';
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { Crypto, Duration, Effect, Layer, Option } from 'effect';
import { ClusterWorkflowEngine, RunnerAddress, SingleRunner } from 'effect/cluster';
import { createWorkflowPlatform, sqliteStorage, type ProcessIdentity, type RunLightNow, type TextStore } from '@jive-sh/workflow-platform';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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


export const localPlatform = (config: {
  folder: string; root: string; sourceRoot: string; texts: string;
  recordVariable: string; records: string; engine: string;
}) => {
  fs.mkdirSync(config.folder, { recursive: true });
  const platform = createWorkflowPlatform<never>({
    project: {
      sourceRoot: config.sourceRoot,
      tree: { root: config.root, snapshots: path.join(config.folder, 'step-files'), notTree: [] },
      texts: textStore(config.texts), runLightNow, processes: { thisProcess, isAlive },
      stepRecordVariable: config.recordVariable,
      isTransientFailure: (e) => String(e).includes('database is locked'),
      cpu: { limit: () => os.cpus().length, newestUse: () => null },
    },
    storage: sqliteStorage({
      stepRecordsFile: () => config.records, engineFile: () => config.engine,
      budgetsFile: () => config.records, processes: { thisProcess, isAlive },
    }),
  });
  /** A retry can recover the same run, but may never replace the input of an approved event. */
  const bindEvent = (request: string, approval: string | null, fingerprint: string) => {
    const db = new Database(config.records, { create: true });
    try {
      db.exec(`PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS workflow_event_bindings (
          request TEXT PRIMARY KEY, approval TEXT UNIQUE, fingerprint TEXT NOT NULL,
          arrived INTEGER NOT NULL
        )`);
      return db.transaction(() => {
        db.run('INSERT OR IGNORE INTO workflow_event_bindings VALUES (?, ?, ?, ?)', [request, approval, fingerprint, Date.now()]);
        return db.query<{ arrived: number }, [string, string | null, string]>(
          'SELECT arrived FROM workflow_event_bindings WHERE request=? AND approval IS ? AND fingerprint=?'
        ).get(request, approval, fingerprint)?.arrived;
      }).immediate();
    } finally { db.close(); }
  };
  return { ...platform, bindEvent };
};

/** Starts the platform's own workflows (Retention), each on its own schedule, until the returned call stops them. */
export const runSystemWorkflows = ({ platform, run, said }: {
  readonly platform: Pick<ReturnType<typeof localPlatform>, 'system'>;
  readonly run: (start: ReturnType<ReturnType<typeof localPlatform>['system']['workflows'][number]['start']>) => Promise<unknown>;
  readonly said: (what: string) => (cause: unknown) => void;
}) => {
  const timers = platform.system.workflows.map((w) => {
    const start = () => { void run(w.start(Date.now())).catch(said(`${w.name} did not start`)); };
    const timer = { next: setTimeout(() => {
      start();
      timer.next = setInterval(start, w.everySeconds * 1000);
    }, w.firstAfterSeconds * 1000) };
    return timer;
  });
  return () => { for (const timer of timers) clearTimeout(timer.next); };
};

/** Bun's WebCrypto, as the cluster's message storage needs it. */
const CryptoLive = Layer.succeed(Crypto.Crypto, Crypto.make({
  randomBytes: (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, data) => Effect.promise(async () => new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, new Uint8Array(data)))),
}));

export const runner = (name: string, filename: string) => ClusterWorkflowEngine.layer.pipe(
  Layer.provideMerge(SingleRunner.layer({
    runnerStorage: 'sql',
    shardingConfig: { runnerAddress: Option.some(RunnerAddress.make(name, process.pid)), entityTerminationTimeout: Duration.minutes(10) },
  })),
  Layer.provideMerge(SqliteClient.layer({ filename, busyTimeout: Duration.seconds(1) })),
  Layer.provideMerge(CryptoLive),
);
