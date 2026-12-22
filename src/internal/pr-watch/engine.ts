import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { keyOf } from '../key';
import { github, links, type GitHub, type Pr, type Pull, type Ref } from './github';
import { prWatchDatabase, prWatchFolder } from './paths';
import type { Rule } from './settings';

export type { Pr } from './github';
export type Job = { readonly rule: Rule; readonly pr: Pr; readonly signal: AbortSignal; readonly key: string };
export type Callbacks = {
  readIntake: (input: { rule: Rule; channel: string; after: string | null; signal: AbortSignal }) =>
    Promise<{ texts: readonly string[]; cursor: string }>;
  // Both posting operations must reconcile an uncertain prior response using the same key.
  openThread: (input: Job) => Promise<string>;
  findThread?: (input: Pick<Job, 'rule' | 'key' | 'signal'>) => Promise<string | undefined>;
  draft: (input: Job & { thread: string }) => Promise<string | null>;
  publish: (input: Job & { thread: string; brief: string }) => Promise<void>;
};
export type ReviewScan = {
  login: string;
  matches: number;
  incomplete: boolean;
  sample: () => readonly { url: string; review: boolean; receipt: (Pick<Progress, 'thread' | 'done'> & { withdrawn?: boolean }) | null }[];
};
type Options = Callbacks & {
  readonly home: string;
  readonly rules: readonly Rule[];
  readonly pollSeconds: number;
  readonly destinationKey?: (rule: Rule) => string;
  /** A platform run per available brief. The run owns drafting through publication. */
  readonly startBrief?: (key: string, run: string) => Promise<unknown>;
  readonly report?: (message: string) => void;
  readonly onScan?: (rule: Rule, result: ReviewScan | null) => void;
};

type Intake = Ref & { readonly channel: string };
type Candidate = { pull: Pull; viaSlack: boolean; review: Pull | null };
type Progress = {
  thread: string | null; revision: string | null; brief: string | null; done: number;
  review_owner: string | null; publish_owner: string | null;
};
type ReviewReceipt = { url: string; thread: string | null; unavailable?: 'revoked' | 'changed' };
type Selection = { task?: string | null; job: string; owner: string; outcome: 'conflict' | 'revoked' | 'changed' | null; thread: string | null };

export class ReviewConflict extends Error {}

/** Keep cursors and pending Slack links together. Losing a process after a scan must not lose an intake message. */
export function makePrWatch(input: Options, gh: GitHub = github(input.home)) {
  const folder = prWatchFolder(input.home);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new Database(prWatchDatabase(folder), { create: true });
  db.run('PRAGMA busy_timeout = 3000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS scans (scope TEXT PRIMARY KEY, login TEXT NOT NULL, cursors TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS intake (scope TEXT NOT NULL, channel TEXT NOT NULL, repository TEXT NOT NULL,
      number INTEGER NOT NULL, PRIMARY KEY(scope, channel, repository, number));
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, thread TEXT, revision TEXT, brief TEXT, done INTEGER NOT NULL,
      review_owner TEXT, publish_owner TEXT);
    CREATE TABLE IF NOT EXISTS review_selections (approval TEXT NOT NULL, position INTEGER NOT NULL, job TEXT NOT NULL,
      owner TEXT NOT NULL, outcome TEXT, task TEXT, PRIMARY KEY(approval, position));
  `);
  if (!db.query("SELECT 1 FROM pragma_table_info('review_selections') WHERE name = 'task'").get()) {
    db.run('ALTER TABLE review_selections ADD COLUMN task TEXT');
  }
  // A task saved before PR Watch kept its own records names a run in another workflow's. The next read of the selection
  // records a new one, and its threads stay as they are.
  if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version === 0) {
    db.transaction(() => {
      db.run('UPDATE review_selections SET task=NULL');
      db.run('PRAGMA user_version = 1');
    })();
  }
  // Pre-approval jobs keep their automatic input union and existing receipts.
  if (!db.query("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'review_owner'").get()) {
    db.run('ALTER TABLE jobs ADD COLUMN review_owner TEXT');
  }
  if (!db.query("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'publish_owner'").get()) {
    db.run('ALTER TABLE jobs ADD COLUMN publish_owner TEXT');
  }
  const abort = new AbortController();
  const signal = abort.signal;
  const report = input.report ?? console.warn;
  // The current scan supplies a short-lived lease to a delivery run. After a restart
  // only a new eligibility check can grant one. Jobs and all effect receipts survive.
  const active = new Map<string, { run: string; deliver: () => Promise<void>; done: Promise<void> }>();
  // Bound outstanding harness calls even if a team watch discovers many PRs at once.
  // Every poll prefers never-attempted jobs, then the oldest retry still eligible.
  const attempts = new Map<string, number>();
  let attempt = 0;
  const progress = db.query<Progress, [string]>('SELECT thread,revision,brief,done,review_owner,publish_owner FROM jobs WHERE id=?');
  const ownership = db.query<Pick<Progress, 'review_owner'>, [string]>('SELECT review_owner FROM jobs WHERE id=?');
  const receipt = db.query<Pick<Progress, 'thread' | 'done'>, [string]>('SELECT thread,done FROM jobs WHERE id=?');
  const register = db.query('INSERT OR IGNORE INTO jobs(id,done) VALUES (?,?)');
  // Claim a silent baseline or pending automatic job once. Keep the root, but an
  // automatic draft has no proven rule owner. Never reopen a published job.
  const enqueue = db.query(`INSERT INTO jobs(id,done,review_owner) VALUES (?,0,?)
    ON CONFLICT(id) DO UPDATE SET done=0,review_owner=excluded.review_owner,brief=NULL,revision=NULL
    WHERE jobs.publish_owner IS NULL AND
      ((jobs.done=0 AND jobs.review_owner IS NULL) OR (jobs.done=1 AND jobs.thread IS NULL))`);
  // An interrupted send may have reached Slack. Only its original publisher can reconcile it.
  const publishing = db.query(`UPDATE jobs SET publish_owner=? WHERE id=? AND done=0 AND review_owner IS ?
    AND (publish_owner IS NULL OR publish_owner=?) AND revision=?`);
  const done = db.query('UPDATE jobs SET done=1,brief=NULL WHERE id=? AND publish_owner=? AND review_owner IS ? AND revision=?');
  const selection = db.query<Selection, [string]>(`SELECT s.job,s.owner,s.outcome,s.task,j.thread FROM review_selections s
    LEFT JOIN jobs j ON j.id=s.job WHERE s.approval=? ORDER BY s.position`);
  const record = db.query('INSERT INTO review_selections(approval,position,job,owner,outcome,task) VALUES (?,?,?,?,?,?)');
  const scanned = db.query<{ login: string; cursors: string }, [string]>('SELECT login,cursors FROM scans WHERE scope=?');
  const pending = db.query<{ repository: string; number: number }, [string, string]>('SELECT repository,number FROM intake WHERE scope=? AND channel=?');
  const clear = db.query('DELETE FROM intake WHERE scope=? AND channel=? AND repository=? AND number=?');
  const remember = db.query('INSERT OR IGNORE INTO intake(scope,channel,repository,number) VALUES (?,?,?,?)');

  async function deliver(job: Job, pull: Pull, login: string, owner: string, viaSlack: boolean, state: Progress) {
    const { rule, key } = job;
    // An approval can claim an automatic job during any await. Share its root,
    // but only the selected rule may continue drafting or publish its result.
    const selected = () => state.review_owner ?? ownership.get(key)!.review_owner;
    // Long-running harnesses run outside the poll. A head that changed during drafting must get a new brief.
    const revision = JSON.stringify([pull.head, rule.brief.harness, rule.brief.skill]);
    signal.throwIfAborted();
    const thread = state.thread ?? await input.openThread(job);
    signal.throwIfAborted();
    if (!thread) throw new Error('No PR thread');
    if (state.thread === null) db.run('UPDATE jobs SET thread=? WHERE id=?', [thread, key]);
    let claim = selected();
    if (claim !== null && claim !== owner) return;
    let brief = state.revision === revision ? state.brief : null;
    if (!brief) {
      brief = await input.draft({ ...job, thread });
      signal.throwIfAborted();
      if (!brief?.trim()) return;
      claim = selected();
      if (claim !== null && claim !== owner) return;
      db.run('UPDATE jobs SET brief=?,revision=? WHERE id=?', [brief, revision, key]);
    }
    const requireReview = !viaSlack || claim !== null;
    if (requireReview) {
      const current = await gh.reviews(rule, login, signal);
      if (!current.some((p) => p.id === pull.id && p.head === pull.head)) return;
    }
    signal.throwIfAborted();
    const latest = await gh.lookup(pull, login, signal);
    signal.throwIfAborted();
    if (latest?.id !== pull.id || latest.head !== pull.head) return;
    // A new claim during verification invalidates both the old draft and its checks.
    if (!publishing.run(owner, key, claim, owner, revision).changes) return;
    await input.publish({ ...job, thread, brief });
    signal.throwIfAborted();
    if (done.run(key, owner, claim, revision).changes) attempts.delete(key);
  }

  function scanState(rule: Rule, login: string) {
    const destination = input.destinationKey?.(rule) ?? rule.destination;
    const scope = keyOf({ of: destination, id: JSON.stringify([rule.id, rule.organization.toLowerCase()]) });
    const previous = scanned.get(scope);
    if (previous && previous.login !== login) throw new Error('GitHub account changed');
    // The destination/PR key stays shared. Only the exact approved review
    // search and brief route can resume a manual job, even before a first scan.
    const owner = keyOf({ of: scope, id: JSON.stringify([login, rule.destination, rule.needsMyReview,
      rule.needsTeamReview, rule.brief.harness, rule.brief.skill, rule.mention]) });
    return { destination, scope, previous, owner };
  }

  const selectionKey = (message: string, ruleId: string, urls: readonly string[]) =>
    keyOf({ of: message, id: JSON.stringify([ruleId, urls]) });
  function selectedReviews(message: string, ruleId: string, urls: readonly string[]) {
    const rows = selection.all(selectionKey(message, ruleId, urls));
    if (rows.length !== urls.length) return;
    if (rows.some(row => row.outcome === 'conflict')) throw new ReviewConflict('Another rule owns a pending review thread');
    return {
      task: rows[0]?.task,
      retry: rows.some(row => !row.thread && !row.outcome && !active.has(row.job)),
      reviews: rows.map(({ job, thread, outcome }, i) => ({
        job, thread, url: urls[i]!, ...(outcome && { unavailable: outcome }),
      })),
    };
  }

  async function enqueueReviews(ruleId: string, urls: readonly string[], message?: string, task?: string): Promise<readonly ReviewReceipt[]> {
    signal.throwIfAborted();
    const rule = input.rules.find(r => r.id === ruleId);
    if (!rule || !(rule.needsMyReview || rule.needsTeamReview)) throw new Error('Unknown or disabled PR Watch review rule');
    const selected = [...urls];
    if (!selected.length) throw new Error('Select at least one review request');

    // The authorized origin identifies the selection. Neither a later plan for the same URLs nor
    // a replacement PR at a reused URL can stand in for its original destination/PR keys.
    const approval = message && selectionKey(message, ruleId, selected);
    const saved = () => approval ? selection.all(approval) : [];
    function receipts(rows: Selection[]): ReviewReceipt[] {
      const result = rows.map(({ thread, outcome }, i): ReviewReceipt => {
        if (outcome === 'conflict') throw new ReviewConflict('Another rule owns a pending review thread');
        return outcome ? { url: selected[i]!, thread: null, unavailable: outcome } : { url: selected[i]!, thread };
      });
      // Adopt receipts created before the platform migration without reopening a completed thread.
      if (approval && task && !rows[0]?.task) {
        db.run('UPDATE review_selections SET task=? WHERE approval=? AND task IS NULL', [task, approval]);
      }
      return result;
    }
    const prior = saved();
    if (prior.length && prior.every(row => row.thread || row.outcome)) return receipts(prior);

    const login = await gh.viewer(signal).catch(() => { throw new Error('Cannot verify GitHub identity'); });
    signal.throwIfAborted();
    const { destination, previous, owner } = scanState(rule, login);
    const reviews = await gh.reviews(rule, login, signal).catch(() => { throw new Error('Cannot verify GitHub review requests'); });
    signal.throwIfAborted();
    // A lost root response can only be recovered by reading Slack once GitHub has
    // withdrawn the request. Never call openThread to probe for that receipt.
    const current = new Map(reviews.map(pull => [pull.url, pull]));
    const jobFor = (pull: Pull) => keyOf({ of: destination, id: pull.id });
    if (input.findThread) {
      for (const [i, row] of prior.entries()) {
        if (row.thread || row.outcome || row.owner !== owner) continue;
        const pull = current.get(selected[i]!);
        if (pull && jobFor(pull) === row.job) continue;
        const thread = await input.findThread({ rule, key: row.job, signal });
        signal.throwIfAborted();
        if (thread) db.run('UPDATE jobs SET thread=? WHERE id=? AND thread IS NULL AND review_owner=? AND done=0', [thread, row.job, owner]);
      }
    }
    // A concurrent first poll may have established the account during the search.
    if (!previous) scanState(rule, login);

    // Use only the configured GitHub search's canonical URLs, never intake links or the last scan's sample.
    const candidates = new Map<string, Candidate>();
    const rows = db.transaction((): Selection[] => {
      // Another delivery may have committed the same approval during the GitHub search.
      const existing = saved();
      const jobs = selected.map((url, i): Selection => {
        const prior = existing[i];
        if (prior && (prior.thread || prior.outcome)) return prior;
        const pull = current.get(url);
        const job = pull && jobFor(pull);
        if (prior && (prior.owner !== owner || prior.job !== job)) {
          if (prior.owner !== owner) {
            db.run("UPDATE review_selections SET outcome='changed' WHERE approval=? AND position=?", [approval!, i]);
            return { ...prior, outcome: 'changed' };
          }
          // All approvals sharing this rootless job saw the same withdrawal.
          // A later request must not reopen it without a fresh approval.
          if (active.has(prior.job)) return prior;
          db.run('UPDATE jobs SET done=1 WHERE id=? AND review_owner=? AND thread IS NULL', [prior.job, owner]);
          db.run("UPDATE review_selections SET outcome='revoked' WHERE job=? AND owner=? AND outcome IS NULL", [prior.job, owner]);
          return { ...prior, outcome: 'revoked' };
        }
        if (!pull || !job) throw new Error('Selection includes a PR outside the current review requests');
        candidates.set(job, { pull, viaSlack: false, review: pull });
        return { job, owner, thread: receipt.get(job)?.thread ?? null, outcome: null };
      });
      if (existing.length) return jobs;

      // A root can be shared even when another rule owns the brief. Without a root
      // that rule alone could make progress, and it may no longer be configured.
      const conflict = jobs.some(({ job, thread }) => {
        const state = !thread && progress.get(job);
        return state && !state.done && state.review_owner !== null && state.review_owner !== owner;
      });
      for (const [i, row] of jobs.entries()) {
        if (conflict) row.outcome = 'conflict';
        else enqueue.run(row.job, owner);
        if (approval) record.run(approval, i, row.job, owner, row.outcome, task ?? null);
      }
      return jobs;
    }).immediate();
    const result = receipts(rows);
    schedule(rule, login, owner, candidates);
    return result;
  }

  async function scan(rule: Rule, login: string) {
    const { destination, scope, previous, owner } = scanState(rule, login);
    const cursors = new Map<string, string>(previous ? JSON.parse(previous.cursors) : []);
    const seed = !previous && rule.onFirstRun === 'recordExisting';
    const candidates = new Map<string, Candidate>();
    let incomplete = false;
    const add = (pull: Pull, viaSlack: boolean) => {
      const id = keyOf({ of: destination, id: pull.id });
      candidates.set(id, { pull, viaSlack, review: viaSlack ? candidates.get(id)?.review ?? null : pull });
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
        sample.push({ id, url: pull.url, review: review !== null });
        if (sample.length === 10) break;
      }
      input.onScan(rule, {
        login, matches: candidates.size, incomplete,
        sample: () => sample.map(({ id, ...item }) => {
          // A reload can stop the watch while its event is still being described.
          // Unavailable receipts must never block a draft or imply a missing thread.
          try {
            const state = signal.aborted ? null : receipt.get(id);
            const withdrawn = state?.done && !state.thread && ownership.get(id)?.review_owner;
            return { ...item, receipt: withdrawn ? { ...state, withdrawn: true } : state };
          }
          catch { return { ...item, receipt: null }; }
        }),
      });
    }
    schedule(rule, login, owner, candidates);
  }

  function schedule(rule: Rule, login: string, owner: string, candidates: ReadonlyMap<string, Candidate>) {
    const eligible = [...candidates].sort(([left], [right]) => (attempts.get(left) ?? 0) - (attempts.get(right) ?? 0));
    for (const [key, candidate] of eligible) {
      if (active.size >= 4) break;
      signal.throwIfAborted();
      const state = progress.get(key)!;
      if (state.done || active.has(key)) continue;
      if (state.publish_owner !== null && state.publish_owner !== owner) continue;
      const manual = state.review_owner !== null;
      if (manual && state.review_owner !== owner) continue;
      const pull = manual ? candidate.review : candidate.pull;
      if (!pull) continue;
      attempts.set(key, ++attempt);
      const run = crypto.randomUUID();
      const work = () => deliver({ rule, pr: pull, key, signal }, pull, login, owner, candidate.viaSlack, state);
      const start = input.startBrief;
      const complete = (start ? Promise.resolve().then(() => start(key, run)) : work())
        .then(() => undefined, () => { if (!signal.aborted) report(`PR Watch ${rule.id}: could not complete ${pull.url}. Will retry while eligible.`); })
        .finally(() => active.delete(key));
      active.set(key, { run, deliver: work, done: complete });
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
    enqueueReviews,
    selectedReviews,
    async publishBrief(key: string, run: string) {
      const job = active.get(key);
      if (job?.run !== run) return 'expired';
      await job.deliver();
      return progress.get(key)?.done ? 'published' : 'pending';
    },
    idle: () => Promise.all([...active.values()].map(job => job.done)),
    stop: () => {
      if (signal.aborted) return;
      abort.abort();
      db.close();
    },
  };
}
