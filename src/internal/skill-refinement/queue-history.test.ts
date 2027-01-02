import { expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { thinQueueHistory, type QueueCountRow } from './queue-history';

const BUDGET = 400_000;
const BUCKETS = ['queued', 'in progress', 'blocked', 'done', 'needs an agent', 'failed'];
const WORKFLOWS = ['Skill refinement', 'Skill consolidation', 'Retention', 'Skill refinement / Draft', 'Skill refinement / Judge'];

/**
 * A busy machine's history, as panda's was on 2026-12-22: about 31,600 rows over 32 days, 2.6 MB of JSON. Each change
 * sets one status of one workflow; some moments set two statuses at once, as a task moving from one to another does.
 */
const busyHistory = (): QueueCountRow[] => {
  const rows: QueueCountRow[] = [];
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const start = 1_763_000_000;
  let at = start;
  while (rows.length < 31_600) {
    at += Math.ceil(random() * 170);
    const workflow = Option.getOrThrow(EffectArray.get(WORKFLOWS, Math.floor(random() * WORKFLOWS.length)));
    const moved = random() < 0.5 ? 2 : 1;
    for (let k = 0; k < moved; k += 1) {
      rows.push({ at, workflow: `${workflow} ${'x'.repeat(20)}`, bucket: Option.getOrThrow(EffectArray.get(BUCKETS, Math.floor(random() * BUCKETS.length))), tasks: Math.floor(random() * 4000) });
    }
  }
  return rows;
};

/** The counts a reader carrying each status forward has for `workflow` after every row at or before `at`. */
const countsAt = (history: ReadonlyArray<QueueCountRow>, workflow: string, at: number) => {
  const counts = new Map<string, number>();
  for (const row of history) if (row.workflow === workflow && row.at <= at) counts.set(row.bucket, row.tasks);
  return Object.fromEntries([...counts].sort());
};

test('a busy machine\'s queue history fits the hub, and every moment kept reads as the original did', () => {
  const history = busyHistory();
  expect(JSON.stringify(history).length).toBeGreaterThan(2_000_000);
  const thinned = thinQueueHistory(history, { budgetBytes: BUDGET, firstSlotSeconds: 60 });
  expect(JSON.stringify(thinned).length).toBeLessThanOrEqual(BUDGET);
  expect(thinned.map((row) => row.at)).toEqual([...thinned.map((row) => row.at)].sort((a, b) => a - b));
  const moments = new Set(thinned.map((row) => `${row.workflow}\u0000${row.at}`));
  for (const moment of [...moments].filter((_, i) => i % 25 === 0)) {
    const [workflow, at] = moment.split('\u0000') as [string, string];
    expect(countsAt(thinned, workflow, Number(at))).toEqual(countsAt(history, workflow, Number(at)));
  }
  for (const workflow of new Set(history.map((row) => row.workflow))) {
    expect(countsAt(thinned, workflow, Infinity)).toEqual(countsAt(history, workflow, Infinity));
  }
});

test('a history that already fits is sent as it is', () => {
  const history: QueueCountRow[] = [
    { at: 100, workflow: 'Retention', bucket: 'queued', tasks: 3 },
    { at: 100, workflow: 'Retention', bucket: 'done', tasks: 0 },
    { at: 160, workflow: 'Retention', bucket: 'queued', tasks: 2 },
  ];
  expect(thinQueueHistory(history, { budgetBytes: BUDGET, firstSlotSeconds: 60 })).toBe(history);
});

test('at its widest slot each workflow keeps only its last counts', () => {
  const history = busyHistory();
  const thinned = thinQueueHistory(history, { budgetBytes: 1, firstSlotSeconds: 60 });
  const workflows = new Set(history.map((row) => row.workflow));
  expect(thinned.length).toBeLessThanOrEqual(workflows.size * BUCKETS.length);
  for (const workflow of workflows) expect(countsAt(thinned, workflow, Infinity)).toEqual(countsAt(history, workflow, Infinity));
});

test('empty and single-row histories are handled cleanly even under tiny budgets', () => {
  const empty: QueueCountRow[] = [];
  expect(thinQueueHistory(empty, { budgetBytes: 0, firstSlotSeconds: 60 })).toBe(empty);
  const single: QueueCountRow[] = [{ at: 100, workflow: 'Retention', bucket: 'queued', tasks: 1 }];
  expect(thinQueueHistory(single, { budgetBytes: 1, firstSlotSeconds: 60 })).toEqual(single);
});
