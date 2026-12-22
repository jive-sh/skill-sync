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
  if (JSON.stringify(history).length <= options.budgetBytes || history.length === 0) return history;
  const span = Math.max(1, history[history.length - 1]!.at - history[0]!.at);
  for (let slot = options.firstSlotSeconds; ; slot *= 2) {
    const thinned = bySlot(history, slot);
    if (slot > span || JSON.stringify(thinned).length <= options.budgetBytes) return thinned;
  }
};

/** Each workflow's last moment in each `slot` seconds, as the counts that changed since the moment kept before it. */
const bySlot = <Row extends QueueCountRow>(history: ReadonlyArray<Row>, slot: number): ReadonlyArray<Row> => {
  const out: Row[] = [];
  /** Slots count from the first row, so one slot wider than the history holds all of it. */
  const start = history[0]?.at ?? 0;
  /** Per workflow: its counts now, by status, and their row as last set. */
  const current = new Map<string, Map<string, Row>>();
  /** Per workflow: the counts the thinned history carries, by status. */
  const sent = new Map<string, Map<string, number>>();
  const emit = (workflow: string) => {
    const now = current.get(workflow)!;
    const carried = sent.get(workflow) ?? new Map<string, number>();
    sent.set(workflow, carried);
    const at = Math.max(...[...now.values()].map((row) => row.at));
    for (const [bucket, row] of now) {
      if (carried.get(bucket) === row.tasks) continue;
      carried.set(bucket, row.tasks);
      out.push({ ...row, at });
    }
  };
  /** The time of each row's workflow's next row, if any. */
  const nextAt: Array<number | undefined> = new Array(history.length);
  const later = new Map<string, number>();
  for (let i = history.length - 1; i >= 0; i -= 1) {
    nextAt[i] = later.get(history[i]!.workflow);
    later.set(history[i]!.workflow, history[i]!.at);
  }
  history.forEach((row, i) => {
    const counts = current.get(row.workflow) ?? new Map<string, Row>();
    current.set(row.workflow, counts);
    counts.set(row.bucket, row);
    const next = nextAt[i];
    if (next === undefined || Math.floor((next - start) / slot) !== Math.floor((row.at - start) / slot)) emit(row.workflow);
  });
  return out;
};
