import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Exit, Option, pipe, Scope } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openReviewJobs, type Selection } from './review-jobs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function withJobs<A>(run: (jobs: Effect.Success<ReturnType<typeof openReviewJobs>>) => Promise<A>): Promise<A> {
  const dir = mkdtempSync(join(tmpdir(), 'review-jobs-'));
  dirs.push(dir);
  const scope = Scope.makeUnsafe();
  const jobs = await Effect.runPromise(pipe(
    openReviewJobs(join(dir, 'review-jobs.sqlite')),
    Scope.provide(scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
  ));
  try {
    return await run(jobs);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}

test('review jobs return Option.none for absent scans and jobs, and Option.some across the delivery lifecycle', async () => {
  await withJobs(async (jobs) => {
    expect(Option.isNone(await Effect.runPromise(jobs.scanned('scope-1')))).toBe(true);
    await Effect.runPromise(jobs.recordScan({ scope: 'scope-1', login: 'alice', cursors: new Map([['C1', '10.0']]) }));
    const scanned = Option.getOrThrow(await Effect.runPromise(jobs.scanned('scope-1')));
    expect(scanned).toEqual({ login: 'alice', cursors: [['C1', '10.0']] });

    expect(Option.isNone(await Effect.runPromise(jobs.progress('job-1')))).toBe(true);
    await Effect.runPromise(jobs.register({ job: 'job-1', done: false }));
    const initial = Option.getOrThrow(await Effect.runPromise(jobs.progress('job-1')));
    expect(initial.done).toBe(false);
    expect(Option.isNone(initial.thread)).toBe(true);
    expect(Option.isNone(initial.revision)).toBe(true);
    expect(Option.isNone(initial.brief)).toBe(true);
    expect(Option.isNone(initial.reviewOwner)).toBe(true);
    expect(Option.isNone(initial.publishOwner)).toBe(true);

    await Effect.runPromise(jobs.recordThread({ job: 'job-1', thread: '100.1' }));
    await Effect.runPromise(jobs.recordDraft({ job: 'job-1', brief: 'Brief text', revision: 'rev-1' }));
    const drafted = Option.getOrThrow(await Effect.runPromise(jobs.progress('job-1')));
    expect(Option.getOrNull(drafted.thread)).toBe('100.1');
    expect(Option.getOrNull(drafted.revision)).toBe('rev-1');
    expect(Option.getOrNull(drafted.brief)).toBe('Brief text');

    expect(await Effect.runPromise(jobs.claimPublication({
      job: 'job-1', owner: 'rule-a', reviewOwner: Option.some('other-owner'), revision: 'rev-1',
    }))).toBe(false);
    expect(await Effect.runPromise(jobs.claimPublication({
      job: 'job-1', owner: 'rule-a', reviewOwner: Option.none(), revision: 'rev-1',
    }))).toBe(true);
    expect(await Effect.runPromise(jobs.recordPublication({
      job: 'job-1', owner: 'rule-a', reviewOwner: Option.none(), revision: 'rev-1',
    }))).toBe(true);

    const done = Option.getOrThrow(await Effect.runPromise(jobs.progress('job-1')));
    expect(done.done).toBe(true);
    expect(Option.isNone(done.brief)).toBe(true);
    expect(Option.getOrNull(done.publishOwner)).toBe('rule-a');
  });
});

test('selections, tasks, enqueue resets, markChanged, and revoke preserve Option fields', async () => {
  await withJobs(async (jobs) => {
    await Effect.runPromise(jobs.register({ job: 'job-auto', done: false }));
    await Effect.runPromise(jobs.recordThread({ job: 'job-auto', thread: '200.1' }));
    await Effect.runPromise(jobs.recordDraft({ job: 'job-auto', brief: 'Auto brief', revision: 'rev-auto' }));

    await Effect.runPromise(jobs.enqueue({ job: 'job-auto', owner: 'owner-1' }));
    const claimed = Option.getOrThrow(await Effect.runPromise(jobs.progress('job-auto')));
    expect(Option.getOrNull(claimed.reviewOwner)).toBe('owner-1');
    expect(Option.getOrNull(claimed.thread)).toBe('200.1');
    expect(Option.isNone(claimed.brief)).toBe(true);
    expect(Option.isNone(claimed.revision)).toBe(true);

    await Effect.runPromise(jobs.enqueue({ job: 'job-rootless', owner: 'owner-1' }));
    const first: Selection = { job: 'job-auto', owner: 'owner-1', outcome: Option.none(), thread: Option.some('200.1'), task: Option.none() };
    const second: Selection = { job: 'job-rootless', owner: 'owner-1', outcome: Option.none(), thread: Option.none(), task: Option.none() };
    await Effect.runPromise(jobs.recordSelection({ approval: 'app-1', position: 0, selection: first, task: Option.none() }));
    await Effect.runPromise(jobs.recordSelection({ approval: 'app-1', position: 1, selection: second, task: Option.none() }));

    const beforeTask = await Effect.runPromise(jobs.selected('app-1'));
    expect(beforeTask).toHaveLength(2);
    const beforeFirst = Option.getOrThrow(EffectArray.get(beforeTask, 0));
    const beforeSecond = Option.getOrThrow(EffectArray.get(beforeTask, 1));
    expect(Option.getOrNull(beforeFirst.thread)).toBe('200.1');
    expect(Option.isNone(beforeFirst.task)).toBe(true);
    expect(Option.isNone(beforeSecond.thread)).toBe(true);
    expect(Option.isNone(beforeSecond.outcome)).toBe(true);

    await Effect.runPromise(jobs.recordTask({ approval: 'app-1', task: 'task-1' }));
    await Effect.runPromise(jobs.markChanged({ approval: 'app-1', position: 0 }));
    await Effect.runPromise(jobs.revoke({ job: 'job-rootless', owner: 'owner-1' }));

    const afterUpdates = await Effect.runPromise(jobs.selected('app-1'));
    const afterFirst = Option.getOrThrow(EffectArray.get(afterUpdates, 0));
    const afterSecond = Option.getOrThrow(EffectArray.get(afterUpdates, 1));
    expect(Option.getOrNull(afterFirst.task)).toBe('task-1');
    expect(Option.getOrNull(afterFirst.outcome)).toBe('changed');
    expect(Option.getOrNull(afterSecond.task)).toBe('task-1');
    expect(Option.getOrNull(afterSecond.outcome)).toBe('revoked');

    const revokedJob = Option.getOrThrow(await Effect.runPromise(jobs.progress('job-rootless')));
    expect(revokedJob.done).toBe(true);
  });
});
