import { Array as EffectArray, Effect, Exit, Option, pipe, Scope } from 'effect';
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

type Candidate = { pull: Pull; viaSlack: boolean; review: Option.Option<Pull> };
type ReviewReceipt = { url: string; thread: string | null; unavailable?: 'revoked' | 'changed' };

export class ReviewConflict extends Error {}

const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));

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
  const report = Option.getOrElse(Option.fromUndefinedOr(input.report), () => console.warn);
  const maybeDestinationKey = Option.fromUndefinedOr(input.destinationKey);
  const maybeFindThread = Option.fromUndefinedOr(input.findThread);
  const maybeStartBrief = Option.fromUndefinedOr(input.startBrief);
  const maybeOnScan = Option.fromUndefinedOr(input.onScan);
  const notifyScan = (rule: Rule, result: Option.Option<ReviewScan>) => {
    if (Option.isSome(maybeOnScan)) maybeOnScan.value(rule, Option.getOrNull(result));
  };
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
    const selected = async (): Promise<Option.Option<string>> =>
      Option.isSome(state.reviewOwner)
        ? state.reviewOwner
        : Option.getOrThrow(await Effect.runPromise(jobs.progress(key))).reviewOwner;
    // Long-running harnesses run outside the poll. A head that changed during drafting must get a new brief.
    const revision = JSON.stringify([pull.head, rule.brief.harness, rule.brief.skill]);
    signal.throwIfAborted();
    const thread = Option.isSome(state.thread) ? state.thread.value : await input.openThread(job);
    signal.throwIfAborted();
    if (!thread) throw new Error('No PR thread');
    if (Option.isNone(state.thread)) await Effect.runPromise(jobs.recordThread({ job: key, thread }));
    let claim = await selected();
    if (Option.exists(claim, (claimedBy) => claimedBy !== owner)) return;
    let maybeBrief = Option.contains(state.revision, revision) ? state.brief : Option.none<string>();
    if (Option.isNone(maybeBrief)) {
      const rawDraft = await input.draft({ ...job, thread });
      signal.throwIfAborted();
      const drafted = Option.fromNullOr(rawDraft).pipe(Option.filter((text) => text.trim().length > 0));
      if (Option.isNone(drafted)) return;
      claim = await selected();
      if (Option.exists(claim, (claimedBy) => claimedBy !== owner)) return;
      await Effect.runPromise(jobs.recordDraft({ job: key, brief: drafted.value, revision }));
      maybeBrief = drafted;
    }
    const brief = maybeBrief.value;
    const requireReview = !viaSlack || Option.isSome(claim);
    if (requireReview) {
      const current = await gh.reviews(rule, login, signal);
      if (!current.some((p) => p.id === pull.id && p.head === pull.head)) return;
    }
    signal.throwIfAborted();
    const maybeLatest = Option.fromNullOr(await gh.lookup(pull, login, signal));
    signal.throwIfAborted();
    if (!Option.exists(maybeLatest, (latest) => latest.id === pull.id && latest.head === pull.head)) return;
    // A new claim during verification invalidates both the old draft and its checks.
    const publication = { job: key, owner, reviewOwner: claim, revision };
    if (!await Effect.runPromise(jobs.claimPublication(publication))) return;
    await input.publish({ ...job, thread, brief });
    signal.throwIfAborted();
    if (await Effect.runPromise(jobs.recordPublication(publication))) attempts.delete(key);
  }

  async function scanState(rule: Rule, login: string) {
    const destination = Option.match(maybeDestinationKey, {
      onNone: () => rule.destination,
      onSome: (destinationKey) => destinationKey(rule),
    });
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
    if (rows.some((row) => Option.contains(row.outcome, 'conflict'))) throw new ReviewConflict('Another rule owns a pending review thread');
    const maybeTask = Option.flatMap(EffectArray.head(rows), (row) => row.task);
    return {
      task: Option.getOrUndefined(maybeTask),
      retry: rows.some((row) => Option.isNone(row.thread) && Option.isNone(row.outcome) && !active.has(row.job)),
      reviews: rows.map(({ job, thread, outcome }, i) => {
        const unavailable = Option.match(outcome, {
          onNone: () => ({}),
          onSome: (value) => {
            if (value === 'conflict') throw new ReviewConflict('Another rule owns a pending review thread');
            return { unavailable: value };
          },
        });
        return { job, thread: Option.getOrNull(thread), url: Option.getOrThrow(EffectArray.get(urls, i)), ...unavailable };
      }),
    };
  }

  async function enqueueReviews(ruleId: string, urls: readonly string[], message?: string, task?: string): Promise<readonly ReviewReceipt[]> {
    signal.throwIfAborted();
    const maybeRule = EffectArray.findFirst(input.rules, (r) => r.id === ruleId);
    if (Option.isNone(maybeRule) || !(maybeRule.value.needsMyReview || maybeRule.value.needsTeamReview)) {
      throw new Error('Unknown or disabled PR Watch review rule');
    }
    const rule = maybeRule.value;
    const selected = [...urls];
    if (!selected.length) throw new Error('Select at least one review request');

    // The request identifies the selection. Neither a later request for the same URLs nor
    // a replacement PR at a reused URL can stand in for its original destination/PR keys.
    const maybeApproval = Option.fromUndefinedOr(message).pipe(
      Option.filter((value) => value.length > 0),
      Option.map((value) => selectionKey(value, ruleId, selected)),
    );
    const maybeTask = Option.fromUndefinedOr(task).pipe(Option.filter((value) => value.length > 0));
    const saved = (): Effect.Effect<ReadonlyArray<Selection>, ReviewJobsError> => Option.match(maybeApproval, {
      onNone: () => Effect.succeed([]),
      onSome: (approval) => jobs.selected(approval),
    });
    async function receipts(rows: ReadonlyArray<Selection>): Promise<ReviewReceipt[]> {
      const result = rows.map(({ thread, outcome }, i): ReviewReceipt => {
        const url = Option.getOrThrow(EffectArray.get(selected, i));
        return Option.match(outcome, {
          onNone: () => ({ url, thread: Option.getOrNull(thread) }),
          onSome: (value) => {
            if (value === 'conflict') throw new ReviewConflict('Another rule owns a pending review thread');
            return { url, thread: Option.getOrNull(Option.none<string>()), unavailable: value };
          },
        });
      });
      // Adopt receipts created before the platform migration without reopening a completed thread.
      const hasRecordedTask = Option.exists(EffectArray.head(rows), (row) => Option.isSome(row.task));
      if (Option.isSome(maybeApproval) && Option.isSome(maybeTask) && !hasRecordedTask) {
        await Effect.runPromise(jobs.recordTask({ approval: maybeApproval.value, task: maybeTask.value }));
      }
      return result;
    }
    const prior = await Effect.runPromise(saved());
    if (prior.length && prior.every((row) => Option.isSome(row.thread) || Option.isSome(row.outcome))) return receipts(prior);

    const login = await gh.viewer(signal).catch(() => { throw new Error('Cannot verify GitHub identity'); });
    signal.throwIfAborted();
    const { destination, maybePrevious, owner } = await scanState(rule, login);
    const reviews = await gh.reviews(rule, login, signal).catch(() => { throw new Error('Cannot verify GitHub review requests'); });
    signal.throwIfAborted();
    // A lost root response can only be recovered by reading Slack once GitHub has
    // withdrawn the request. Never call openThread to probe for that receipt.
    const current = new Map(reviews.map((pull) => [pull.url, pull]));
    const jobFor = (pull: Pull) => keyOf({ of: destination, id: pull.id });
    if (Option.isSome(maybeFindThread)) {
      for (const [i, row] of prior.entries()) {
        if (Option.isSome(row.thread) || Option.isSome(row.outcome) || row.owner !== owner) continue;
        const maybePull = Option.flatMap(EffectArray.get(selected, i), (url) => mapGet(current, url));
        if (Option.exists(maybePull, (pull) => jobFor(pull) === row.job)) continue;
        const rawThread = await maybeFindThread.value({ rule, key: row.job, signal });
        signal.throwIfAborted();
        const maybeThread = Option.fromUndefinedOr(rawThread).pipe(Option.filter((thread) => thread.length > 0));
        if (Option.isSome(maybeThread)) {
          await Effect.runPromise(jobs.recordFoundThread({ job: row.job, thread: maybeThread.value, owner }));
        }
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
        const maybePrior = EffectArray.get(existing, i);
        if (Option.isSome(maybePrior) && (Option.isSome(maybePrior.value.thread) || Option.isSome(maybePrior.value.outcome))) {
          return maybePrior.value;
        }
        const maybePull = mapGet(current, url);
        const maybeJob = Option.map(maybePull, jobFor);
        if (Option.isSome(maybeApproval) && Option.isSome(maybePrior) && maybePrior.value.owner !== owner) {
          yield* jobs.markChanged({ approval: maybeApproval.value, position: i });
          return { ...maybePrior.value, outcome: Option.some('changed' as const) };
        }
        if (Option.isSome(maybePrior) && !Option.contains(maybeJob, maybePrior.value.job)) {
          // All approvals sharing this rootless job saw the same withdrawal.
          // A later request must not reopen it without a fresh approval.
          if (active.has(maybePrior.value.job)) return maybePrior.value;
          yield* jobs.revoke({ job: maybePrior.value.job, owner });
          return { ...maybePrior.value, outcome: Option.some('revoked' as const) };
        }
        if (Option.isNone(maybePull) || Option.isNone(maybeJob)) {
          return yield* new ReviewJobsError({ reason: 'Selection includes a PR outside the current review requests' });
        }
        const pull = maybePull.value;
        const job = maybeJob.value;
        candidates.set(job, { pull, viaSlack: false, review: Option.some(pull) });
        const thread = Option.flatMap(yield* jobs.progress(job), (state) => state.thread);
        return { job, owner, thread, outcome: Option.none(), task: Option.none() } satisfies Selection;
      }));
      if (existing.length) return chosen;

      // A root can be shared even when another rule owns the brief. Without a root
      // that rule alone could make progress, and it may no longer be configured.
      const owned = yield* Effect.forEach(chosen, ({ job, thread }) => Effect.map(jobs.progress(job), (maybeState) =>
        Option.isNone(thread) && Option.exists(maybeState, (state) =>
          !state.done && Option.exists(state.reviewOwner, (reviewOwner) => reviewOwner !== owner))));
      const conflict = owned.includes(true);
      const recorded = chosen.map((row): Selection => (conflict ? { ...row, outcome: Option.some('conflict' as const) } : row));
      for (const [position, selection] of recorded.entries()) {
        if (!conflict) yield* jobs.enqueue({ job: selection.job, owner });
        if (Option.isSome(maybeApproval)) yield* jobs.recordSelection({ approval: maybeApproval.value, position, selection, task: maybeTask });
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
      const review = viaSlack
        ? Option.flatMap(mapGet(candidates, id), (existing) => existing.review)
        : Option.some(pull);
      candidates.set(id, { pull, viaSlack, review });
      return id;
    };
    for (const pull of await gh.reviews(rule, login, signal)) add(pull, false);
    const incoming: Intake[] = [];
    for (const channel of rule.intakeChannels) {
      signal.throwIfAborted();
      const page = await input.readIntake({ rule, channel, after: Option.getOrNull(mapGet(cursors, channel)), signal });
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
      let maybePull: Option.Option<Pull>;
      try {
        maybePull = Option.fromNullOr(await gh.lookup(item, login, signal));
      } catch (error) {
        // A temporary error during seeding invalidates the baseline. After that
        // keep this link pending without starving unrelated PRs in the same rule.
        if (seed || signal.aborted) throw error;
        incomplete = true;
        report(`PR Watch ${rule.id}: could not verify intake PR ${item.repository}#${item.number}. Will retry.`);
        continue;
      }
      signal.throwIfAborted();
      const maybeId = Option.map(maybePull, (pull) => add(pull, true));
      if (Option.isNone(maybeId) || seed || await isDone(maybeId.value)) consumed.push(item);
    }
    await Effect.runPromise(jobs.transaction(Effect.gen(function* () {
      for (const job of candidates.keys()) yield* jobs.register({ job, done: seed });
      for (const link of incoming) yield* jobs.remember(scope, link);
      for (const link of consumed) yield* jobs.forget(scope, link);
      yield* jobs.recordScan({ scope, login, cursors });
    })));
    // Keep only a bounded set of canonical URLs. Read delivery receipts at draft time
    // so a thread opened or brief published since the last poll is already visible.
    if (Option.isSome(maybeOnScan)) {
      const onScan = maybeOnScan.value;
      const sample: { id: string; url: string; review: boolean }[] = [];
      for (const [id, { pull, review }] of candidates) {
        sample.push({ id, url: pull.url, review: Option.isSome(review) });
        if (sample.length === 10) break;
      }
      onScan(rule, {
        login, matches: candidates.size, incomplete,
        sample: () => Promise.all(sample.map(async ({ id, ...item }) => {
          // A reload can stop the watch while its event is still being described.
          // Unavailable receipts must never block a draft or imply a missing thread.
          if (signal.aborted) return { ...item, receipt: Option.getOrNull(Option.none()) };
          return Effect.runPromise(pipe(
            jobs.progress(id),
            Effect.orElseSucceed(() => Option.none<Progress>()),
            Effect.map(Option.match({
              onNone: () => ({ ...item, receipt: Option.getOrNull(Option.none()) }),
              onSome: ({ thread, done, reviewOwner }) => ({
                ...item,
                receipt: {
                  thread: Option.getOrNull(thread),
                  done,
                  ...(done && Option.isNone(thread) && Option.isSome(reviewOwner) ? { withdrawn: true } : {}),
                },
              }),
            })),
          ));
        })),
      });
    }
    await schedule(rule, login, owner, candidates);
  }

  async function schedule(rule: Rule, login: string, owner: string, candidates: ReadonlyMap<string, Candidate>) {
    const eligible = [...candidates].sort(([left], [right]) =>
      Option.getOrElse(mapGet(attempts, left), () => 0) - Option.getOrElse(mapGet(attempts, right), () => 0));
    signal.throwIfAborted();
    // A transaction runs through without a pause, so no delivery can end between reading its job and claiming it here.
    await Effect.runPromise(jobs.transaction(Effect.gen(function* () {
      for (const [key, candidate] of eligible) {
        if (active.size >= 4) break;
        const maybeState = yield* jobs.progress(key);
        if (Option.isNone(maybeState)) continue;
        const state = maybeState.value;
        if (state.done || active.has(key)) continue;
        if (Option.exists(state.publishOwner, (publishOwner) => publishOwner !== owner)) continue;
        const manual = Option.isSome(state.reviewOwner);
        if (Option.exists(state.reviewOwner, (reviewOwner) => reviewOwner !== owner)) continue;
        const maybePull = manual ? candidate.review : Option.some(candidate.pull);
        if (Option.isNone(maybePull)) continue;
        const pull = maybePull.value;
        attempts.set(key, ++attempt);
        const run = crypto.randomUUID();
        const work = () => deliver({ rule, pr: pull, key, signal }, pull, login, owner, candidate.viaSlack, state);
        // The work begins once this transaction has ended.
        const complete = Promise.resolve()
          .then(() => Option.match(maybeStartBrief, { onNone: () => work(), onSome: (start) => start(key, run) }))
          .then(() => {}, () => { if (!signal.aborted) report(`PR Watch ${rule.id}: could not complete ${pull.url}. Will retry while eligible.`); })
          .finally(() => active.delete(key));
        active.set(key, { run, deliver: work, done: complete });
      }
    })));
  }

  async function poll() {
    const login = await gh.viewer(signal).catch(error => {
      if (!signal.aborted) for (const rule of input.rules) notifyScan(rule, Option.none());
      throw error;
    });
    for (const rule of input.rules) {
      if (signal.aborted) return;
      try {
        await scan(rule, login);
      } catch {
        if (!signal.aborted) notifyScan(rule, Option.none());
        if (!signal.aborted) report(`PR Watch ${rule.id}: scan failed. Check GitHub identity, access and intake channels.`);
      }
    }
  }

  return {
    poll,
    enqueueReviews,
    selectedReviews,
    async publishBrief(key: string, run: string) {
      const maybeJob = mapGet(active, key);
      if (Option.isNone(maybeJob) || maybeJob.value.run !== run) return 'expired';
      await maybeJob.value.deliver();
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
