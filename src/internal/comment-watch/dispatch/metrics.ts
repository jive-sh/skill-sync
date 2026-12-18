import { Effect, Layer, Metric, Option, pipe } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { OtlpMetrics, OtlpSerialization } from 'effect/observability';
import type { ReplyDurations } from '../store/interface';
import { DISPATCH_FLAG, DISPATCH_VARIANTS } from './experiment';

export const STALL_SECONDS = 120;

const labels = (assignment: string) => ({ experiment: DISPATCH_FLAG, variant: assignment });
const seconds = (name: string) => Metric.histogram(`skill_sync.comment.${name}`, {
  attributes: { unit: 's' }, boundaries: [0.1, 0.5, 1, 2, 5, 10, 20, 30, 60, STALL_SECONDS, 300, 600, 1800, 3600],
});
const reply = { read: seconds('read'), waiting: seconds('waiting'), agentic: seconds('agentic'), total: seconds('total') };
const readResults = Metric.counter('skill_sync.comment.read_results', { incremental: true });
const fallbackMisses = Metric.counter('skill_sync.comment.read_fallback_misses', { incremental: true });
const median = Metric.gauge('skill_sync.comment.read_median', { attributes: { unit: 's' } });
const slowest = Metric.gauge('skill_sync.comment.read_slowest', { attributes: { unit: 's' } });
const runs = Metric.counter('skill_sync.comment.runs', { incremental: true });
const stalls = Metric.counter('skill_sync.comment.stalls', { incremental: true });
const unfinished = Metric.gauge('skill_sync.comment.unfinished');
const oldest = Metric.gauge('skill_sync.comment.oldest_unfinished', { attributes: { unit: 's' } });
const elapsed = seconds('elapsed');

export interface Observation {
  readonly assignment: string;
  readonly started: boolean;
  readonly stalled: boolean;
  readonly finished: boolean;
  readonly elapsed: number;
}

/** Keep this exporter off the daemon's global registry. No project, message, delivery or session labels. */
export class DispatchMetrics {
  readonly registry: Metric.MetricRegistry = new Map();

  readonly exporter = pipe(
    OtlpMetrics.layerFromConfig({ resource: { serviceName: '@jive-sh/skill-sync' } }),
    Layer.provide(Layer.mergeAll(
      FetchHttpClient.layer, OtlpSerialization.layerProtobuf, Layer.succeed(Metric.MetricRegistry, this.registry),
    )),
    Layer.catchCause(() => Layer.effectDiscard(Effect.logWarning('Comment metrics exporter configuration failed'))),
  );

  /** The numbers a reply's footer shows, unrounded, once, at its first send. A Read that is unknown gives no sample. */
  observeReply(assignment: string, durations: ReplyDurations) {
    const values = { read: durations.maybeRead, waiting: Option.some(durations.waiting), agentic: Option.some(durations.agentic), total: Option.some(durations.total) };
    return pipe(Effect.gen(function* () {
      for (const name of ['read', 'waiting', 'agentic', 'total'] as const) {
        const value = values[name];
        if (Option.isSome(value)) yield* Metric.update(Metric.withAttributes(reply[name], labels(assignment)), value.value);
      }
    }), Effect.provideService(Metric.MetricRegistry, this.registry), Effect.provideService(Metric.CurrentMetricAttributes, {}));
  }

  observeFallback(platform: string) {
    return pipe(Metric.update(Metric.withAttributes(fallbackMisses, { platform }), 1),
      Effect.provideService(Metric.MetricRegistry, this.registry), Effect.provideService(Metric.CurrentMetricAttributes, {}));
  }

  observeRead(input: { platform: string; assignment: string; fallback: boolean; seconds: number; median: number; slowest: number }) {
    const { platform, seconds, fallback } = input;
    const tags = { platform, ...labels(input.assignment) };
    return pipe(Effect.gen(function* () {
      yield* Metric.update(Metric.withAttributes(reply.read, tags), seconds);
      yield* Metric.update(Metric.withAttributes(readResults, {
        platform, goal: !fallback && seconds <= 1 ? 'met' : 'missed', deadline: seconds <= 5 ? 'met' : 'missed',
        discovery: fallback ? 'fallback' : 'push',
      }), 1);
      yield* Metric.update(Metric.withAttributes(median, { platform }), input.median);
      yield* Metric.update(Metric.withAttributes(slowest, { platform }), input.slowest);
    }), Effect.provideService(Metric.MetricRegistry, this.registry), Effect.provideService(Metric.CurrentMetricAttributes, {}));
  }

  observeRuns(observations: ReadonlyArray<Observation>) {
    // A run whose assignment can no longer run here still counts, under its own variant.
    const assignments = [...new Set([...DISPATCH_VARIANTS, ...observations.map((run) => run.assignment)])];
    return pipe(Effect.gen(function* () {
      for (const assignment of assignments) {
        const tags = labels(assignment);
        let active = 0;
        let age = 0;
        for (const run of observations) {
          if (run.assignment !== assignment) continue;
          if (run.started) yield* Metric.update(Metric.withAttributes(runs, tags), 1);
          if (run.stalled) yield* Metric.update(Metric.withAttributes(stalls, tags), 1);
          if (run.finished) yield* Metric.update(Metric.withAttributes(elapsed, tags), run.elapsed);
          else {
            active++;
            age = Math.max(age, run.elapsed);
          }
        }
        yield* Metric.update(Metric.withAttributes(unfinished, tags), active);
        yield* Metric.update(Metric.withAttributes(oldest, tags), age);
      }
    }), Effect.provideService(Metric.MetricRegistry, this.registry), Effect.provideService(Metric.CurrentMetricAttributes, {}));
  }
}
