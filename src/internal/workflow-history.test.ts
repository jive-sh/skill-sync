import { expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { activityRuntime, type ActivityWorkflow } from 'skill-sync-managed-runtime/activity';
import { history, localRuntime } from './workflow-history';
import { activityFrame, activityFrameOption } from './workflows';

const workflow: ActivityWorkflow = {
  id: 'Example', title: 'Example', inputs: [{ id: 'entry', name: 'enqueue' }],
  steps: ['A', 'B'].map(id => ({ id, title: id, description: id, kind: 'code' })),
  edges: [{ id: 'a', from: 'entry', to: 'A' }, { id: 'b', from: 'entry', to: 'B' }],
};
const call = { id: 1, run: 'sensitive run', step: 'A', started: 1, ended: 10, cpu: .1, task: 45, entered: 0, outcome: 'success' };
const second = { ...call, id: 2, step: 'B', started: 2, ended: 3 };
const input = { workflow, asOf: 11_000, unfinished: new Set<string>(), queued: [], records: [call, second] };

const NONE = Option.getOrNull(Option.none());

test('a parallel run ends with its last finisher and includes CPU from both branches', () => {
  const result = localRuntime(history(input));
  expect(result.workflow.windows[1]).toMatchObject({
    count: 1, completed: 1, time: { total: 10_000 }, wait: { total: 1000 }, cpu: { total: 200 }, usage: NONE,
  });
});

test('every open branch remains visible even when a later call finished', () => {
  for (const ended of [Option.some(3), Option.none<number>()]) {
    const result = localRuntime(history({
      ...input, unfinished: new Set([call.run]), records: [{ ...call, ended: NONE }, { ...second, ended: Option.getOrNull(ended) }],
    }));
    expect(result.workflow.running).toHaveLength(1);
    expect(result.workflow.windows[1].completed).toBe(0);
    expect(Option.getOrThrow(Option.fromUndefinedOr(result.steps['A'])).running).toHaveLength(1);
    expect(Option.getOrThrow(Option.fromUndefinedOr(result.steps['B'])).running).toHaveLength(Option.isNone(ended) ? 1 : 0);
    expect(JSON.stringify(result)).not.toContain(call.run);
  }
});

test('a retry retains its arrival, original edge and both CPU measurements', () => {
  const result = localRuntime(history({
    ...input, records: [{ ...call, outcome: 'interrupted', ended: 3 }, { ...call, id: 2, started: 5, ended: 8 }],
  }));
  const stepA = Option.getOrThrow(Option.fromUndefinedOr(result.steps['A']));
  expect(stepA.windows[1]).toMatchObject({
    count: 1, completed: 1, finishedThrough: 1, time: { total: 7000, average: 7000 }, cpu: { total: 200, average: 200 },
  });
  expect(Option.getOrThrow(Option.fromUndefinedOr(result.edges['a'])).windows[1]).toEqual(stepA.windows[1]);
  expect(Option.getOrThrow(Option.fromNullishOr(result.workflow.windows[1].time)).total).toBe(8000);
});

test('two sources for one step leave both incoming edges unknown while the step remains measurable', () => {
  const result = localRuntime(history({
    ...input, records: [call],
    workflow: {
      ...workflow, inputs: [...workflow.inputs, { id: 'feedback', name: 'event', resource: 'comment', eventTypes: ['feedback'] }],
      edges: [...workflow.edges, { id: 'extra', from: 'feedback', to: 'A' }],
    },
  }));
  expect(Option.getOrThrow(Option.fromUndefinedOr(result.steps['A'])).windows[1]).toMatchObject({ completed: 1, finishedThrough: 1 });
  for (const id of ['a', 'extra']) {
    const edge = Option.getOrThrow(Option.fromUndefinedOr(result.edges[id]));
    expect(edge.windows[1]).toMatchObject({ count: NONE, completed: NONE, finishedThrough: NONE });
    expect(Option.isNone(Option.fromNullOr(edge.queued))).toBe(true);
  }
  expect(Option.getOrThrow(Option.fromUndefinedOr(result.edges['b'])).windows[1].finishedThrough).toBe(0);
});

test('parallel routes with the same endpoints cannot be distinguished by a SQLite step record', () => {
  const result = localRuntime(history({
    ...input, records: [{ ...call, ended: 2 }, second],
    workflow: { ...workflow, edges: [
      Option.getOrThrow(EffectArray.head(workflow.edges)), { id: 'yes', from: 'A', to: 'B', guard: 'yes' }, { id: 'no', from: 'A', to: 'B', guard: 'no' },
    ] },
  }));
  expect(Option.getOrThrow(Option.fromUndefinedOr(result.steps['B'])).windows[1].finishedThrough).toBe(1);
  expect(Option.getOrThrow(Option.fromUndefinedOr(result.edges['a'])).windows[1].finishedThrough).toBe(1);
  for (const id of ['yes', 'no']) expect(Option.isNone(Option.fromNullOr(Option.getOrThrow(Option.fromUndefinedOr(result.edges[id])).windows[1].finishedThrough))).toBe(true);
});

test('arrival and completion use their own window even when a task waited overnight', () => {
  const result = localRuntime(history({
    ...input, asOf: 90_000_000, records: [{ ...call, started: 89_990, ended: 89_999 }],
  }));
  expect(result.workflow.windows[1]).toMatchObject({ count: 0, completed: 1, wait: { total: 89_990_000 } });
  expect(result.workflow.windows[24].count).toBe(0);
  expect(result.workflow.windows[168].count).toBe(1);
});

test('a legacy snapshot crosses the wire without inventing finished counts from local completions', () => {
  const runtime = activityRuntime(history(input));
  const frame = Option.getOrThrow(activityFrameOption({ id: 'legacy', workflow, runtime }));
  expect(JSON.parse(frame).runtime).toEqual(runtime);
  expect(frame).not.toContain('finishedThrough');
});

test('a second truncation for the wire still reports the full queue size', () => {
  const queued = Array.from({ length: 600 }, (_, id) => ({ id: String(id), title: 'é'.repeat(320), since: 100, edge: 'a' }));
  const runtime = localRuntime(history({ ...input, records: [call], queued }));
  const frame = Option.getOrThrow(activityFrameOption({ id: 'request', workflow, runtime }));
  expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(65_536);
  expect(frame).not.toContain(call.run);
  const value = JSON.parse(frame).runtime;
  expect(value.workflow.queued.length).toBeLessThan(50);
  expect(value.workflow.queuedCount).toBe(600);
  expect(value.edges.a.queuedCount).toBe(600);
  expect(value.steps.A.queuedCount).toBe(600);
  expect(value.steps.A.windows[1]).toMatchObject({ count: 601, finishedThrough: 1 });
  expect(value.edges.a.windows[1].finishedThrough).toBe(1);
  expect(value.workflow.windows[1].completed).toBe(1);
  expect(Option.isSome(activityFrameOption({ id: 'request', workflow, runtime }))).toBe(true);
  expect(activityFrameOption({ id: 'request', workflow: { ...workflow, title: 'é'.repeat(32_768) }, runtime })).toEqual(Option.none());
  expect(Option.isNone(Option.fromUndefinedOr(activityFrame({ id: 'request', workflow: { ...workflow, title: 'é'.repeat(32_768) }, runtime })))).toBe(true);
});
