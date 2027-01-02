import { Array as EffectArray, Clock, Effect, Option, Result, Schema } from 'effect';
import { refinementVersion, skillRefinement } from 'skill-sync-managed-runtime';
import { refusedStatus, WorkerProxyRefused } from './managed-worker-credentials';
import type { refinementModels } from './model-bindings';

const LIFETIME_MS = 180_000;
const { name: workflow } = skillRefinement;
const decodeMutation = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  path: Schema.String, args: Schema.Array(Schema.Unknown),
})));
const Lease = Schema.Struct({
  workflow: Schema.Literal(workflow), run: Schema.NonEmptyString, leaseMs: Schema.Finite,
});
const decodeLease = Schema.decodeUnknownOption(Lease);
const ClaimResponse = Schema.Struct({
  status: Schema.Literal('success'),
  value: Schema.Struct({
    workflow: Schema.Literal(workflow), run: Schema.NonEmptyString, step: Schema.NonEmptyString,
    modelChoice: Schema.Struct({ resource: Schema.NonEmptyString, model: Schema.NonEmptyString, connector: Schema.NonEmptyString }),
    resources: Schema.Record(Schema.String, Schema.Struct({
      connection: Schema.String, provider: Schema.String, type: Schema.String, instance: Schema.String,
    })),
  }),
});
type Claim = Pick<typeof ClaimResponse.Type.value, 'run' | 'modelChoice'>;
const decodeClaim = Schema.decodeUnknownOption(Schema.fromJsonString(ClaimResponse));
const workerClaim = (body: string) => Option.flatMap(decodeClaim(body), ({ value }) => {
  const { run, modelChoice } = value;
  const maybeBinding = Option.fromUndefinedOr(value.resources[modelChoice.resource]);
  const maybeStep = EffectArray.findFirst(skillRefinement.graph.steps, candidate => candidate.id === value.step);
  if (Option.isNone(maybeStep) || Option.isNone(maybeBinding)) return Option.none();
  const step = maybeStep.value;
  const binding = maybeBinding.value;
  if (step.kind !== 'agent' || binding.connection !== 'worker' || binding.instance !== modelChoice.model ||
    binding.provider !== 'agentic' || binding.type !== 'generative-inference') return Option.none();
  const maybeModelGroup = Option.filter(Option.fromUndefinedOr(step.modelGroup), group => group.length > 0);
  const maybeGroup = Option.flatMap(maybeModelGroup, modelGroup =>
    Option.flatMap(
      Option.fromUndefinedOr(skillRefinement.graph.modelGroups),
      groups => Option.fromUndefinedOr(groups[modelGroup]),
    ),
  );
  if (!Option.exists(maybeGroup, group => group.choices.some(choice => choice.resource === modelChoice.resource && choice.model === modelChoice.model))) {
    return Option.none();
  }
  return Option.some({ run, modelChoice });
});
const accepted = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  status: Schema.Literal('success'), value: Schema.Null,
})));
// Convex sends application refusals in errorData. An unhandled server failure can be retried.
const failed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  status: Schema.Literal('error'), errorData: Schema.optionalKey(Schema.Unknown),
})));

export interface ManagedUsage {
  readonly signal: AbortSignal;
  enabled(): Effect.fn.Return<boolean>;
  readonly observeOffers: ReturnType<typeof refinementModels>['observeOffers'];
}

interface Turn {
  readonly deployment: URL;
  readonly request: typeof fetch;
  readonly usage: ManagedUsage;
}

/**
 * One runManagedTurn owns this observer. The pinned runtime disables threaded heartbeats and sends them
 * through the same proxy as the claim. Only an acknowledged renewal can start a read. Nothing awaits it.
 */
export class ManagedUsageReports {
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private nextRead = 0;
  private renewedUntil = 0;
  private heartbeat = 0;
  private active = Option.none<AbortController>();
  private claim = Option.none<Claim>();
  readonly request: typeof fetch;

  constructor(private readonly turn: Turn) {
    this.signal = AbortSignal.any([turn.usage.signal, this.stop.signal]);
    this.request = Object.assign(async (...args: Parameters<typeof fetch>) => {
      if (this.signal.aborted) return turn.request(...args);
      const [, init] = args;
      const message = Option.flatMap(
        Option.flatMap(Option.fromUndefinedOr(init), options => Option.fromNullishOr(options.body)),
        decodeMutation,
      );
      const path = Option.map(message, value => value.path);
      const started = Date.now();
      const heartbeat = Option.contains(path, 'workers:heartbeat');
      const attempt = heartbeat ? ++this.heartbeat : 0;
      const uncertain = () => {
        if (!heartbeat) this.close();
        else if (attempt === this.heartbeat) this.suspend();
      };
      if (Option.contains(path, 'workers:complete') || Option.contains(path, 'workers:fail')) this.close();
      if (Option.contains(path, 'workers:take') && Option.isSome(this.claim)) this.close();
      const response = await turn.request(...args).catch((error: unknown) => {
        if (error instanceof WorkerProxyRefused) this.close();
        else uncertain();
        throw error;
      });
      if (this.signal.aborted || Option.isNone(message)) return response;
      const call = message.value;
      if (call.path === 'workers:take' || heartbeat) {
        if (refusedStatus(response.status) || (!response.ok && !heartbeat)) {
          this.close();
          return response;
        }
        if (!response.ok) uncertain();
        // Observe copies only. Never hold up a claim, renewal or retry on a provider read.
        const copy = Result.try(() => response.clone());
        if (Result.isFailure(copy)) uncertain();
        else void copy.success.text().then(body => {
          if (this.signal.aborted) return;
          if (call.path === 'workers:take') {
            this.claim = workerClaim(body);
            return;
          }
          const lease = Option.flatMap(EffectArray.head(call.args), decodeLease);
          if (Option.isNone(lease) || lease.value.leaseMs <= 0 ||
            Option.isNone(this.claim) || this.claim.value.run !== lease.value.run) return this.close();
          const failure = failed(body);
          if (Option.isSome(failure)) return Option.isNone(Option.fromUndefinedOr(failure.value.errorData)) ? uncertain() : this.close();
          if (!response.ok) return;
          if (Option.isNone(accepted(body))) return this.close();
          if (attempt !== this.heartbeat) return;
          this.renewedUntil = started + lease.value.leaseMs;
          this.renewed(this.claim.value, lease.value.leaseMs);
        }).catch(uncertain);
      }
      return response;
    }, { preconnect: turn.request.preconnect });
  }

  close() { this.stop.abort(); }

  private suspend() {
    this.renewedUntil = 0;
    if (Option.isNone(this.active)) return;
    this.active.value.abort();
    this.active = Option.none();
    this.nextRead = 0;
  }

  private renewed(claim: Claim, leaseMs: number) {
    if (this.signal.aborted || Option.isSome(this.active) || Date.now() < this.nextRead || Date.now() >= this.renewedUntil) return;
    const read = new AbortController();
    this.active = Option.some(read);
    const signal = AbortSignal.any([this.signal, read.signal]);
    void Effect.runPromise(Effect.gen(() => this.report({ claim, leaseMs, signal })), { signal })
      .catch(() => { if (!signal.aborted) this.close(); })
      .finally(() => { if (Option.contains(this.active, read)) this.active = Option.none(); });
  }

  private *report({ claim: { run, modelChoice }, leaseMs, signal }: {
    readonly claim: Claim; readonly leaseMs: number; readonly signal: AbortSignal;
  }): Effect.fn.Return<void, string> {
    const { usage, request, deployment } = this.turn;
    if (!(yield* usage.enabled())) return this.close();
    if (signal.aborted) return;
    // Read on the first renewal (~40s), then on the first renewal past half the lifetime
    // (~120s), leaving time for the provider's 30s timeout.
    const observedAt = yield* Clock.currentTimeMillis;
    if (observedAt >= this.renewedUntil) return;
    this.nextRead = observedAt + LIFETIME_MS / 2;
    const offers = yield* usage.observeOffers({ observedAt, signal }, modelChoice);
    if (offers.length === 0 || signal.aborted) return;
    if (!(yield* usage.enabled())) return this.close();
    const now = yield* Clock.currentTimeMillis;
    if (signal.aborted || now < observedAt || now >= this.renewedUntil || now - observedAt >= LIFETIME_MS) return;
    const body = JSON.stringify({
      path: 'workers:take',
      args: [{
        steps: [], leaseMs, modelGroups: true, packageVersions: { [workflow]: refinementVersion },
        modelOffers: offers.map(offer => ({ ...offer, workflow })), reportOnly: { workflow, run, observedAt },
      }],
    });
    const reply = yield* Effect.tryPromise({
      try: async () => {
        const response = await request(new URL('/api/mutation', deployment), { method: 'POST', body, signal });
        return response.ok && Option.isSome(accepted(await response.text()));
      },
      catch: () => 'Usage report refused',
    });
    if (!reply) this.close();
  }
}
