import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { keyOf } from '../comment-watch/key';
import { github, links, type GitHub, type Pr, type Pull, type Ref } from './github';
import type { Rule } from './settings';

export type { Pr } from './github';
export type Job = { readonly rule: Rule; readonly pr: Pr; readonly signal: AbortSignal; readonly key: string };
export type Callbacks = {
  readIntake: (input: { rule: Rule; channel: string; after: string | null; signal: AbortSignal }) =>
    Promise<{ texts: readonly string[]; cursor: string }>;
  // Both posting operations must reconcile an uncertain prior response using the same key.
  openThread: (input: Job) => Promise<string>;
  draft: (input: Job & { thread: string }) => Promise<string | null>;
  publish: (input: Job & { thread: string; brief: string }) => Promise<void>;
};
export type ReviewScan = {
  login: string;
  matches: number;
  incomplete: boolean;
  sample: () => readonly { url: string; review: boolean; receipt: Pick<Progress, 'thread' | 'done'> | null }[];
};
type Options = Callbacks & {
  readonly home: string;
  readonly rules: readonly Rule[];
  readonly pollSeconds: number;
  readonly destinationKey?: (rule: Rule) => string;
  readonly report?: (message: string) => void;
  readonly onScan?: (rule: Rule, result: ReviewScan | null) => void;
};

type Intake = Ref & { readonly channel: string };
type Progress = { thread: string | null; revision: string | null; brief: string | null; done: number };

/** Keep cursors and pending Slack links together. Losing a process after a scan must not lose an intake message. */
export function makePrWatch(input: Options, gh: GitHub = github(input.home)) {
  const folder = join(input.home, '.jive', 'pr-watch');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new Database(join(folder, 'watch.db'), { create: true });
  db.run('PRAGMA busy_timeout = 3000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS scans (scope TEXT PRIMARY KEY, login TEXT NOT NULL, cursors TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS intake (scope TEXT NOT NULL, channel TEXT NOT NULL, repository TEXT NOT NULL,
      number INTEGER NOT NULL, PRIMARY KEY(scope, channel, repository, number));
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, thread TEXT, revision TEXT, brief TEXT, done INTEGER NOT NULL);
  `);
  const abort = new AbortController();
  const signal = abort.signal;
  const report = input.report ?? console.warn;
  const active = new Map<string, Promise<void>>();
  // Bound outstanding harness calls even if a team watch discovers many PRs at once.
  // Every poll prefers never-attempted jobs, then the oldest retry still eligible.
  const attempts = new Map<string, number>();
  let attempt = 0;
  const progress = db.query<Progress, [string]>('SELECT thread,revision,brief,done FROM jobs WHERE id=?');
  const receipt = db.query<Pick<Progress, 'thread' | 'done'>, [string]>('SELECT thread,done FROM jobs WHERE id=?');
  const register = db.query('INSERT OR IGNORE INTO jobs(id,done) VALUES (?,?)');
  const done = db.query('UPDATE jobs SET done=1,brief=NULL WHERE id=?');
  const scanned = db.query<{ login: string; cursors: string }, [string]>('SELECT login,cursors FROM scans WHERE scope=?');
  const pending = db.query<{ repository: string; number: number }, [string, string]>('SELECT repository,number FROM intake WHERE scope=? AND channel=?');
  const clear = db.query('DELETE FROM intake WHERE scope=? AND channel=? AND repository=? AND number=?');
  const remember = db.query('INSERT OR IGNORE INTO intake(scope,channel,repository,number) VALUES (?,?,?,?)');

  async function deliver(job: Job, pull: Pull, login: string, viaSlack: boolean, state: Progress) {
    const { rule, key } = job;
    // Long-running harnesses run outside the poll. A head that changed during drafting must get a new brief.
    const revision = JSON.stringify([pull.head, rule.brief.harness, rule.brief.skill]);
    signal.throwIfAborted();
    const thread = state.thread ?? await input.openThread(job);
    signal.throwIfAborted();
    if (!thread) throw new Error('No PR thread');
    if (state.thread === null) db.run('UPDATE jobs SET thread=? WHERE id=?', [thread, key]);
    let brief = state.revision === revision ? state.brief : null;
    if (!brief) {
      brief = await input.draft({ ...job, thread });
      signal.throwIfAborted();
      if (!brief?.trim()) return;
      db.run('UPDATE jobs SET brief=?,revision=? WHERE id=?', [brief, revision, key]);
    }
    if (!viaSlack) {
      const current = await gh.reviews(rule, login, signal);
      if (!current.some((p) => p.id === pull.id && p.head === pull.head)) return;
    }
    signal.throwIfAborted();
    const latest = await gh.lookup(pull, login, signal);
    signal.throwIfAborted();
    if (latest?.id !== pull.id || latest.head !== pull.head) return;
    await input.publish({ ...job, thread, brief });
    signal.throwIfAborted();
    done.run(key);
    attempts.delete(key);
  }

  async function scan(rule: Rule, login: string) {
    const destination = input.destinationKey?.(rule) ?? rule.destination;
    const scope = keyOf({ of: destination, id: JSON.stringify([rule.id, rule.organization.toLowerCase()]) });
    const previous = scanned.get(scope);
    if (previous && previous.login !== login) throw new Error('GitHub account changed');
    const cursors = new Map<string, string>(previous ? JSON.parse(previous.cursors) : []);
    const seed = !previous && rule.onFirstRun === 'recordExisting';
    const candidates = new Map<string, { pull: Pull; viaSlack: boolean; review: boolean }>();
    let incomplete = false;
    const add = (pull: Pull, viaSlack: boolean) => {
      const id = keyOf({ of: destination, id: pull.id });
      candidates.set(id, { pull, viaSlack, review: !viaSlack || candidates.get(id)?.review === true });
      return id;
    };
    for (const pull of await gh.reviews(rule, login, signal)) add(pull, false);
    const incoming: Intake[] = [];
    for (const channel of rule.intakeChannels) {
      signal.throwIfAborted();
      const page = await input.readIntake({ rule, channel, after: cursors.get(channel) ?? null, signal });
      if (!page.cursor) throw new Error('Missing Slack intake cursor');
      cursors.set(channel, page.cursor);
      for (const ref of links(page.texts, rule.organization)) incoming.push({ channel, ...ref });
    }
    signal.throwIfAborted();
    // First scan is committed only once all sources and their pages have been read.
    const intake = [...rule.intakeChannels.flatMap((channel) =>
      pending.all(scope, channel).map(ref => ({ channel, ...ref }))), ...incoming];
    const consumed: Intake[] = [];
    for (const item of intake) {
      signal.throwIfAborted();
      let pull: Pull | null;
      try {
        pull = await gh.lookup(item, login, signal);
      } catch (error) {
        // A temporary error during seeding invalidates the baseline. After that
        // keep this link pending without starving unrelated PRs in the same rule.
        if (seed || signal.aborted) throw error;
        incomplete = true;
        report(`PR Watch ${rule.id}: could not verify intake PR ${item.repository}#${item.number}. Will retry.`);
        continue;
      }
      signal.throwIfAborted();
      const id = pull ? add(pull, true) : null;
      if (id === null || seed || progress.get(id)?.done) consumed.push(item);
    }
    db.transaction(() => {
      for (const id of candidates.keys()) register.run(id, Number(seed));
      for (const ref of incoming) remember.run(scope, ref.channel, ref.repository, ref.number);
      for (const ref of consumed) clear.run(scope, ref.channel, ref.repository, ref.number);
      db.run('INSERT OR REPLACE INTO scans(scope,login,cursors) VALUES (?,?,?)', [scope, login, JSON.stringify([...cursors])]);
    })();
    // Keep only a bounded set of canonical URLs. Read delivery receipts at draft time
    // so a thread opened or brief published since the last poll is already visible.
    if (input.onScan) {
      const sample: { id: string; url: string; review: boolean }[] = [];
      for (const [id, { pull, review }] of candidates) {
        sample.push({ id, url: pull.url, review });
        if (sample.length === 10) break;
      }
      input.onScan(rule, {
        login, matches: candidates.size, incomplete,
        sample: () => sample.map(({ id, ...item }) => {
          // A reload can stop the watch while Comment Watch is still draining.
          // Unavailable receipts must never block a draft or imply a missing thread.
          try { return { ...item, receipt: signal.aborted ? null : receipt.get(id) }; }
          catch { return { ...item, receipt: null }; }
        }),
      });
    }
    const eligible = [...candidates].sort(([left], [right]) => (attempts.get(left) ?? 0) - (attempts.get(right) ?? 0));
    for (const [key, { pull, viaSlack }] of eligible) {
      if (active.size >= 4) break;
      signal.throwIfAborted();
      const state = progress.get(key)!;
      if (state.done || active.has(key)) continue;
      attempts.set(key, ++attempt);
      const task = deliver({ rule, pr: pull, key, signal }, pull, login, viaSlack, state)
        .catch(() => { if (!signal.aborted) report(`PR Watch ${rule.id}: could not complete ${pull.url}. Will retry while eligible.`); })
        .finally(() => active.delete(key));
      active.set(key, task);
    }
  }

  async function poll() {
    const login = await gh.viewer(signal).catch(error => {
      if (!signal.aborted) for (const rule of input.rules) input.onScan?.(rule, null);
      throw error;
    });
    for (const rule of input.rules) {
      if (signal.aborted) return;
      try {
        await scan(rule, login);
      } catch {
        if (!signal.aborted) input.onScan?.(rule, null);
        if (!signal.aborted) report(`PR Watch ${rule.id}: scan failed. Check GitHub identity, access and intake channels.`);
      }
    }
  }

  return {
    poll,
    idle: () => Promise.all(active.values()),
    stop: () => {
      if (signal.aborted) return;
      abort.abort();
      db.close();
    },
  };
}

/** Poll immediately, then wait between complete scans. A reload aborts the active scan and every outstanding delivery. */
export function startPrWatch(input: Options): () => void {
  if (!input.rules.length) return () => {};
  const watcher = makePrWatch(input);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    try {
      await watcher.poll();
    } catch {
      if (!stopped) (input.report ?? console.warn)('PR Watch: cannot verify the authenticated GitHub user. Check gh auth status.');
    }
    if (!stopped) timer = setTimeout(tick, input.pollSeconds * 1000);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
    watcher.stop();
  };
}
