import { Effect, Exit, Option, pipe, Scope } from 'effect';
import { mkdirSync } from 'node:fs';
import { keyOf } from '../key';
import { github, links, type GitHub, type Pr, type Pull } from './github';
import { prWatchDatabase, prWatchFolder } from './paths';
import { openReviewJobs, ReviewJobsError, type Intake, type Progress, type Selection } from './review-jobs';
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
  sample: () => Promise<readonly { url: string; review: boolean; receipt: { thread: string | null; done: boolean; withdrawn?: boolean } | null }[]>;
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

type Candidate = { pull: Pull; viaSlack: boolean; review: Pull | null };
type ReviewReceipt = { url: string; thread: string | null; unavailable?: 'revoked' | 'changed' };

export class ReviewConflict extends Error {}

/** Keep cursors and pending Slack links together. Losing a process after a scan must not lose an intake message. */
export async function makePrWatch(input: Options, gh: GitHub = github(input.home)) {
  const folder = prWatchFolder(input.home);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const databaseScope = Scope.makeUnsafe();
  const jobs = await Effect.runPromise(pipe(
    openReviewJobs(prWatchDatabase(folder)), Scope.provide(databaseScope),
    Effect.onError((cause) => Scope.close(databaseScope, Exit.failCause(cause))),
  ));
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

  const isDone = async (job: string) => Option.exists(await Effect.runPromise(jobs.progress(job)), ({ done }) => done);

  async function deliver(job: Job, pull: Pull, login: string, owner: string, viaSlack: boolean, state: Progress) {
    const { rule, key } = job;
    // An approval can claim an automatic job during any await. Share its root,
    // but only the selected rule may continue drafting or publish its result.
    const selected = async () => state.reviewOwner ?? Option.getOrThrow(await Effect.runPromise(jobs.progress(key))).reviewOwner;
    // Long-running harnesses run outside the poll. A head that changed during drafting must get a new brief.
    const revision = JSON.stringify([pull.head, rule.brief.harness, rule.brief.skill]);
    signal.throwIfAborted();
    const thread = state.thread ?? await input.openThread(job);
    signal.throwIfAborted();
    if (!thread) throw new Error('No PR thread');
    if (state.thread === null) await Effect.runPromise(jobs.recordThread({ job: key, thread }));
    let claim = await selected();
    if (claim !== null && claim !== owner) return;
    let brief = state.revision === revision ? state.brief : null;
    if (!brief) {
      brief = await input.draft({ ...job, thread });
      signal.throwIfAborted();
      if (!brief?.trim()) return;
      claim = await selected();
      if (claim !== null && claim !== owner) return;
      await Effect.runPromise(jobs.recordDraft({ job: key, brief, revision }));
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
    const publication = { job: key, owner, reviewOwner: claim, revision };
    if (!await Effect.runPromise(jobs.claimPublication(publication))) return;
    await input.publish({ ...job, thread, brief });
    signal.throwIfAborted();
    if (await Effect.runPromise(jobs.recordPublication(publication))) attempts.delete(key);
  }

  async function scanState(rule: Rule, login: string) {
    const destination = input.destinationKey?.(rule) ?? rule.destination;
    const scope = keyOf({ of: destination, id: JSON.stringify([rule.id, rule.organization.toLowerCase()]) });
    const maybePrevious = await Effect.runPromise(jobs.scanned(scope));
    if (Option.isSome(maybePrevious) && maybePrevious.value.login !== login) throw new Error('GitHub account changed');
    // The destination/PR key stays shared. Only the exact approved review
    // search and brief route can resume a manual job, even before a first scan.
    const owner = keyOf({ of: scope, id: JSON.stringify([login, rule.destination, rule.needsMyReview,
      rule.needsTeamReview, rule.brief.harness, rule.brief.skill, rule.mention]) });
    return { destination, scope, maybePrevious, owner };
  }

  const selectionKey = (message: string, ruleId: string, urls: readonly string[]) =>
    keyOf({ of: message, id: JSON.stringify([ruleId, urls]) });
  async function selectedReviews(message: string, ruleId: string, urls: readonly string[]) {
    const rows = await Effect.runPromise(jobs.selected(selectionKey(message, ruleId, urls)));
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
    const saved = (): Effect.Effect<ReadonlyArray<Selection>, ReviewJobsError> => approval ? jobs.selected(approval) : Effect.succeed([]);
    async function receipts(rows: ReadonlyArray<Selection>): Promise<ReviewReceipt[]> {
      const result = rows.map(({ thread, outcome }, i): ReviewReceipt => {
        if (outcome === 'conflict') throw new ReviewConflict('Another rule owns a pending review thread');
        return outcome ? { url: selected[i]!, thread: null, unavailable: outcome } : { url: selected[i]!, thread };
      });
      // Adopt receipts created before the platform migration without reopening a completed thread.
      if (approval && task && !rows[0]?.task) {
        await Effect.runPromise(jobs.recordTask({ approval, task }));
      }
      return result;
    }
    const prior = await Effect.runPromise(saved());
    if (prior.length && prior.every(row => row.thread || row.outcome)) return receipts(prior);

    const login = await gh.viewer(signal).catch(() => { throw new Error('Cannot verify GitHub identity'); });
    signal.throwIfAborted();
    const { destination, maybePrevious, owner } = await scanState(rule, login);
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
        if (thread) await Effect.runPromise(jobs.recordFoundThread({ job: row.job, thread, owner }));
      }
    }
    // A concurrent first poll may have established the account during the search.
    if (Option.isNone(maybePrevious)) await scanState(rule, login);

    // Use only the configured GitHub search's canonical URLs, never intake links or the last scan's sample.
    const candidates = new Map<string, Candidate>();
    const rows = await Effect.runPromise(jobs.transaction(Effect.gen(function* () {
      // Another delivery may have committed the same approval during the GitHub search.
      const existing = yield* saved();
      const chosen = yield* Effect.forEach(selected, (url, i) => Effect.gen(function* () {
        const prior = existing[i];
        if (prior && (prior.thread || prior.outcome)) return prior;
        const pull = current.get(url);
        const job = pull && jobFor(pull);
        if (approval && prior && prior.owner !== owner) {
          yield* jobs.markChanged({ approval, position: i });
          return { ...prior, outcome: 'changed' as const };
        }
        if (prior && prior.job !== job) {
          // All approvals sharing this rootless job saw the same withdrawal.
          // A later request must not reopen it without a fresh approval.
          if (active.has(prior.job)) return prior;
          yield* jobs.revoke({ job: prior.job, owner });
          return { ...prior, outcome: 'revoked' as const };
        }
        if (!pull || !job) return yield* new ReviewJobsError({ reason: 'Selection includes a PR outside the current review requests' });
        candidates.set(job, { pull, viaSlack: false, review: pull });
        const thread = Option.match(yield* jobs.progress(job), { onNone: () => null, onSome: (state) => state.thread });
        return { job, owner, thread, outcome: null } satisfies Selection;
      }));
      if (existing.length) return chosen;

      // A root can be shared even when another rule owns the brief. Without a root
      // that rule alone could make progress, and it may no longer be configured.
      const owned = yield* Effect.forEach(chosen, ({ job, thread }) => Effect.map(jobs.progress(job), (maybeState) =>
        !thread && Option.exists(maybeState, (state) => !state.done && state.reviewOwner !== null && state.reviewOwner !== owner)));
      const conflict = owned.includes(true);
      const recorded = chosen.map((row): Selection => (conflict ? { ...row, outcome: 'conflict' } : row));
      for (const [position, selection] of recorded.entries()) {
        if (!conflict) yield* jobs.enqueue({ job: selection.job, owner });
        if (approval) yield* jobs.recordSelection({ approval, position, selection, task: task ?? null });
      }
      return recorded;
    })));
    const result = await receipts(rows);
    await schedule(rule, login, owner, candidates);
    return result;
  }

  async function scan(rule: Rule, login: string) {
    const { destination, scope, maybePrevious, owner } = await scanState(rule, login);
    const cursors = new Map(Option.match(maybePrevious, { onNone: () => [], onSome: (previous) => previous.cursors }));
    const seed = Option.isNone(maybePrevious) && rule.onFirstRun === 'recordExisting';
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
    const pending = await Effect.runPromise(Effect.forEach(rule.intakeChannels, (channel) =>
      Effect.map(jobs.pending({ scope, channel }), (refs) => refs.map((ref): Intake => ({ channel, ...ref })))));
    const intake = [...pending.flat(), ...incoming];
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
      if (id === null || seed || await isDone(id)) consumed.push(item);
    }
    await Effect.runPromise(jobs.transaction(Effect.gen(function* () {
      for (const job of candidates.keys()) yield* jobs.register({ job, done: seed });
      for (const link of incoming) yield* jobs.remember(scope, link);
      for (const link of consumed) yield* jobs.forget(scope, link);
      yield* jobs.recordScan({ scope, login, cursors });
    })));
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
        sample: () => Promise.all(sample.map(async ({ id, ...item }) => {
          // A reload can stop the watch while its event is still being described.
          // Unavailable receipts must never block a draft or imply a missing thread.
          if (signal.aborted) return { ...item, receipt: null };
          return Effect.runPromise(pipe(
            jobs.progress(id),
            Effect.orElseSucceed(() => Option.none<Progress>()),
            Effect.map(Option.match({
              onNone: () => ({ ...item, receipt: null }),
              onSome: ({ thread, done, reviewOwner }) => ({
                ...item, receipt: { thread, done, ...(done && !thread && reviewOwner && { withdrawn: true }) },
              }),
            })),
          ));
        })),
      });
    }
    await schedule(rule, login, owner, candidates);
  }

  async function schedule(rule: Rule, login: string, owner: string, candidates: ReadonlyMap<string, Candidate>) {
    const eligible = [...candidates].sort(([left], [right]) => (attempts.get(left) ?? 0) - (attempts.get(right) ?? 0));
    signal.throwIfAborted();
    // A transaction runs through without a pause, so no delivery can end between reading its job and claiming it here.
    await Effect.runPromise(jobs.transaction(Effect.gen(function* () {
      for (const [key, candidate] of eligible) {
        if (active.size >= 4) break;
        const maybeState = yield* jobs.progress(key);
        if (Option.isNone(maybeState)) continue;
        const state = maybeState.value;
        if (state.done || active.has(key)) continue;
        if (state.publishOwner !== null && state.publishOwner !== owner) continue;
        const manual = state.reviewOwner !== null;
        if (manual && state.reviewOwner !== owner) continue;
        const pull = manual ? candidate.review : candidate.pull;
        if (!pull) continue;
        attempts.set(key, ++attempt);
        const run = crypto.randomUUID();
        const work = () => deliver({ rule, pr: pull, key, signal }, pull, login, owner, candidate.viaSlack, state);
        const start = input.startBrief;
        // The work begins once this transaction has ended.
        const complete = Promise.resolve().then(() => (start ? start(key, run) : work()))
          .then(() => undefined, () => { if (!signal.aborted) report(`PR Watch ${rule.id}: could not complete ${pull.url}. Will retry while eligible.`); })
          .finally(() => active.delete(key));
        active.set(key, { run, deliver: work, done: complete });
      }
    })));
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
      return await isDone(key) ? 'published' : 'pending';
    },
    idle: () => Promise.all([...active.values()].map(job => job.done)),
    stop: async () => {
      if (signal.aborted) return;
      abort.abort();
      await Effect.runPromise(Scope.close(databaseScope, Exit.void));
    },
  };
}
