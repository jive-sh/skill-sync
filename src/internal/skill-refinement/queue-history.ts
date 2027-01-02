import { Array as EffectArray, Option } from 'effect';

/**
 * The queue history the hub gets for the dashboard's "tasks over time" chart, thinned to fit in one hub message.
 *
 * The platform's view (`WorkflowsView.queueHistory`) holds every change of every workflow's counts over the last 7 days,
 * oldest first: each row sets one status's count at a moment, and the chart carries the other counts forward
 * (`queueRows`). On a busy machine that is megabytes (2.6 MB on 2026-12-22), more than the hub takes, while the chart is
 * one line a few hundred pixels wide. So each workflow keeps one moment per slot of time, the last one in it, as the
 * counts that changed since the moment kept before it. A replay of the thinned history gives the same counts as the
 * original at every moment kept, and the same counts at the end.
 *
 * The slot starts at `firstSlotSeconds` and doubles until the history's JSON fits in `budgetBytes`; at its widest, one
 * slot spans the whole history, so each workflow keeps only its last counts.
 */
export interface QueueCountRow {
  readonly at: number;
  readonly workflow: string;
  readonly bucket: string;
  readonly tasks: number;
}

export const thinQueueHistory = <Row extends QueueCountRow>(
  history: ReadonlyArray<Row>,
  options: { readonly budgetBytes: number; readonly firstSlotSeconds: number },
): ReadonlyArray<Row> => {
  const maybeFirst = EffectArray.head(history);
  const maybeLast = EffectArray.last(history);
  if (Option.isNone(maybeFirst) || Option.isNone(maybeLast) || JSON.stringify(history).length <= options.budgetBytes) return history;
  const span = Math.max(1, maybeLast.value.at - maybeFirst.value.at);
  for (let slot = options.firstSlotSeconds; ; slot *= 2) {
    const thinned = bySlot(history, slot);
    if (slot > span || JSON.stringify(thinned).length <= options.budgetBytes) return thinned;
  }
};

/** Each workflow's last moment in each `slot` seconds, as the counts that changed since the moment kept before it. */
const bySlot = <Row extends QueueCountRow>(history: ReadonlyArray<Row>, slot: number): ReadonlyArray<Row> => {
  const out: Row[] = [];
  /** Slots count from the first row, so one slot wider than the history holds all of it. */
  const start = Option.match(EffectArray.head(history), { onNone: () => 0, onSome: (row) => row.at });
  /** Per workflow: its counts now, by status, and their row as last set. */
  const current = new Map<string, Map<string, Row>>();
  /** Per workflow: the counts the thinned history carries, by status. */
  const sent = new Map<string, Map<string, number>>();
  const emit = (workflow: string) => {
    const maybeNow = Option.fromUndefinedOr(current.get(workflow));
    if (Option.isNone(maybeNow)) return;
    const now = maybeNow.value;
    const carried = Option.getOrElse(Option.fromUndefinedOr(sent.get(workflow)), () => new Map<string, number>());
    sent.set(workflow, carried);
    const at = Math.max(...[...now.values()].map((row) => row.at));
    for (const [bucket, row] of now) {
      if (Option.contains(Option.fromUndefinedOr(carried.get(bucket)), row.tasks)) continue;
      carried.set(bucket, row.tasks);
      out.push({ ...row, at });
    }
  };
  /** The time of each row's workflow's next row, if any. */
  const nextAt: Array<Option.Option<number>> = Array.from({ length: history.length }, () => Option.none());
  const later = new Map<string, number>();
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const maybeRow = EffectArray.get(history, i);
    if (Option.isNone(maybeRow)) continue;
    nextAt[i] = Option.fromUndefinedOr(later.get(maybeRow.value.workflow));
    later.set(maybeRow.value.workflow, maybeRow.value.at);
  }
  history.forEach((row, i) => {
    const counts = Option.getOrElse(Option.fromUndefinedOr(current.get(row.workflow)), () => new Map<string, Row>());
    current.set(row.workflow, counts);
    counts.set(row.bucket, row);
    const maybeNext = Option.getOrElse(EffectArray.get(nextAt, i), () => Option.none<number>());
    if (Option.isNone(maybeNext) || Math.floor((maybeNext.value - start) / slot) !== Math.floor((row.at - start) / slot)) emit(row.workflow);
  });
  return out;
};
