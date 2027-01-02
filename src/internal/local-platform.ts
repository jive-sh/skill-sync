/** A single platform setup for all local workflows. Keep their durable stores in place across upgrades. */
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { Duration, Effect, Layer, Option, pipe, Record } from 'effect';
import { ClusterWorkflowEngine, RunnerAddress, SingleRunner, SqlMessageStorage } from 'effect/cluster';
import { Digest } from 'effect/crypto';
import { createWorkflowPlatform, ensureEngineIndexes, sqliteStorage, type ProcessIdentity, type RunLightNow, type TextStore } from '@jive-sh/workflow-platform';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readActivity } from './workflow-history';
import { bindEvent, type EventBinding } from './workflow-event-bindings';

const runLightNow: RunLightNow = (command, options) => {
  const maybeEnv = Option.flatMap(Option.fromUndefinedOr(options), (opts) => Option.fromUndefinedOr(opts.env));
  const r = Bun.spawnSync([...command], {
    stdout: 'pipe',
    stderr: 'pipe',
    ...Option.match(maybeEnv, {
      onNone: () => ({}),
      onSome: (env) => ({ env: { ...Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)), ...Record.getSomes(Record.map(env, Option.fromUndefinedOr)) } }),
    }),
  });
  return { code: r.exitCode, stdout: r.stdout.toString(), stdoutBytes: new Uint8Array(r.stdout), stderr: r.stderr.toString() };
};

/** When a process started, in unix seconds, as `ps` reports it; none for a process that is gone. */
const startedAtOf = (pid: number): Option.Option<number> => {
  const r = runLightNow(['ps', '-o', 'lstart=', '-p', String(pid)]);
  const at = Date.parse(r.stdout.trim());
  return r.code === 0 && !Number.isNaN(at) ? Option.some(Math.floor(at / 1000)) : Option.none();
};

let maybeSelf: Option.Option<ProcessIdentity> = Option.none();
const thisProcess = (): ProcessIdentity => Option.getOrElse(maybeSelf, () => {
  const current: ProcessIdentity = {
    pid: process.pid,
    startedAt: Option.getOrElse(startedAtOf(process.pid), () => Math.floor(Date.now() / 1000)),
  };
  maybeSelf = Option.some(current);
  return current;
});
const isAlive = (p: ProcessIdentity): boolean => Option.contains(startedAtOf(p.pid), p.startedAt);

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
      cpu: { limit: () => os.cpus().length, newestUse: () => Option.getOrNull(Option.none()) },
    },
    storage: sqliteStorage({
      stepRecordsFile: () => config.records, engineFile: () => config.engine,
      budgetsFile: () => config.records, processes: { thisProcess, isAlive },
    }),
  });
  return {
    ...platform,
    bindEvent: (binding: EventBinding) => bindEvent(config.records, binding),
    activity: (declaration: Parameters<typeof readActivity>[0]['declaration']) =>
      readActivity({ platform, file: config.records, declaration, asOf: Date.now() }),
  };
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

/**
 * The platform reads the engine's file with queries that need indexes the engine's own migrations don't make: without
 * them every read of the runs not finished scanned every reply, about twice a second over 138,270 replies, about a
 * quarter of a core (2026-12-25). Made after the migrations and before the engine starts, so nothing else writes to the file meanwhile;
 * ones that can't be made now are made at the next start.
 */
const engineIndexes = (filename: string) => Layer.effectDiscard(pipe(
  Effect.try({ try: () => ensureEngineIndexes(filename), catch: (cause) => cause }),
  Effect.catch((cause) => Effect.logWarning(`the engine's indexes could not be made in ${filename}, so its reads scan every message until the next start: ${String(cause)}`)),
));

export const runner = (name: string, filename: string) => ClusterWorkflowEngine.layer.pipe(
  Layer.provideMerge(SingleRunner.layer({
    runnerStorage: 'sql',
    shardingConfig: { runnerAddress: Option.some(RunnerAddress.make(name, process.pid)), entityTerminationTimeout: Duration.minutes(10) },
  })),
  Layer.provideMerge(engineIndexes(filename)),
  Layer.provideMerge(SqlMessageStorage.layerMigrations({})),
  Layer.provideMerge(SqliteClient.layer({ filename, busyTimeout: Duration.seconds(1) })),
  Layer.provideMerge(Digest.layerWebCrypto),
);
