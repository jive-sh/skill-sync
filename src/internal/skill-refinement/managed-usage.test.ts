import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { refinementVersion, skillRefinement } from 'skill-sync-managed-runtime';
import { accountReading, ACCOUNT_READ_MS } from '../agents';
import type { AccountReading, AgentTool } from '../agents/agent-tool';
import { claude } from '../agents/claude';
import { WRITER_AVAILABILITY_DEFAULTS, type UsageObservation, type WriterAvailability } from '../writer/interface';
import { accountAvailability } from '../writer/selection';
import { ManagedUsageReports } from './managed-usage';
import { decodeProxiedFunction, PROXY_DEPLOYMENT_URL } from './managed-worker-credentials';
import { refinementModels, refinementWriters } from './model-bindings';

const NONE = Option.getOrNull(Option.none());
const UNSET = Option.getOrUndefined(Option.none());
const start = Date.parse('2026-12-30T12:00:00Z');
const lease = { workflow: skillRefinement.name, run: 'claimed-run', leaseMs: 120_000 };
const settings = { jevModel: 'jev-latest', typesafeApiKey: () => '' };
const model = 'claude-opus-5-5';
const binding = { connection: 'worker', provider: 'agentic', type: 'generative-inference', instance: model };
const claim = {
  workflow: lease.workflow, run: lease.run, step: 'draft',
  modelChoice: { resource: 'writer1', model, connector: 'Claude-1' }, resources: { writer1: binding },
};
const usage = (observedAt: number): WriterAvailability => ({
  ...WRITER_AVAILABILITY_DEFAULTS, available: true, planCode: Option.some('max'), observedAt: Option.some(observedAt), windows: Option.some([{ window: 'weekly', remainingPercent: 63 }]),
});
const rpc = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Array(Schema.Unknown) })));
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
afterEach(() => setSystemTime());

function turn(options: {
  readonly claim?: unknown;
  readonly read?: (observation: UsageObservation) => Promise<WriterAvailability>;
  readonly ordinary?: () => Promise<WriterAvailability>;
  readonly heartbeat?: () => Promise<Response>;
  readonly report?: (signal: AbortSignal) => Promise<Response>;
  readonly reject?: string;
  readonly offline?: boolean;
} = {}) {
  const observations: UsageObservation[] = [];
  const sent: unknown[] = [];
  const controller = new AbortController();
  const state = { enabled: true, withdrawn: false };
  const writers = refinementWriters({
    subscriptions: [{ provider: 'claude', account: '.claude-private', model }],
    home: '/private', scratch: '/private/scratch', claudeCommand: UNSET,
    open: ({ setting, tool }) => Option.some({
      provider: setting.provider, model: setting.model, tool, acpAgent: () => Option.none(),
      async available(maybeObservation) {
        if (Option.isNone(maybeObservation)) return options.ordinary ? options.ordinary() : usage(start - 300_000);
        const observation = maybeObservation.value;
        observations.push(observation);
        return options.read ? options.read(observation) : usage(observation.observedAt);
      },
      *write() { throw new Error('A report must never generate text'); },
    }),
  });
  let polled = false;
  const request = Object.assign(async (...args: Parameters<typeof fetch>) => {
    const init = Option.fromUndefinedOr(args[1]);
    const { path, args: inputs } = rpc(Option.getOrUndefined(Option.map(init, (entry) => entry.body)));
    if (!polled && path === 'workers:take') {
      polled = true;
      const value = Option.getOrElse(Option.fromUndefinedOr(options.claim), () => claim);
      return Response.json({ status: 'success', value, logLines: [] });
    }
    if (options.offline) throw new Error('socket closed');
    if (path === 'workers:heartbeat' && options.heartbeat) return options.heartbeat();
    if (path === 'workers:take') {
      sent.push(...inputs);
      const maybeSignal = Option.flatMap(init, (entry) => Option.fromNullishOr(entry.signal));
      if (options.report && Option.isSome(maybeSignal)) return options.report(maybeSignal.value);
    }
    if (path === options.reject) return Response.json({ status: 'error', errorMessage: 'refused' }, { status: 560 });
    if (state.withdrawn && path === 'workers:heartbeat') {
      return Response.json({ status: 'success', value: { withdrawn: { endState: 'withdrawn' } }, logLines: [] });
    }
    return Response.json({ status: 'success', value: NONE, logLines: [] });
  }, { preconnect: fetch.preconnect });
  const models = refinementModels(settings, writers);
  const reports = new ManagedUsageReports({
    deployment: PROXY_DEPLOYMENT_URL, request,
    usage: {
      signal: controller.signal,
      *enabled() { return state.enabled; },
      observeOffers: models.observeOffers,
    },
  });
  const send = async (elapsed: number, path = 'workers:heartbeat', input: { workflow: string; run: string; leaseMs: number } = lease) => {
    if (!polled) {
      setSystemTime(new Date(start));
      const response = await reports.request(new URL('/api/mutation', PROXY_DEPLOYMENT_URL), {
        method: 'POST', body: JSON.stringify({ path: 'workers:take', args: [{ steps: [{ workflow: lease.workflow, step: 'draft' }] }] }),
      });
      await response.text();
      await tick();
    }
    setSystemTime(new Date(start + elapsed));
    const response = await reports.request(new URL('/api/mutation', PROXY_DEPLOYMENT_URL), {
      method: 'POST', body: JSON.stringify({ path, args: [input] }),
    });
    const answer: unknown = await response.json();
    await tick();
    return answer;
  };
  const poll = () => Effect.runPromise(Effect.gen(() => models.modelOffers(skillRefinement)));
  return { send, sent, state, controller, observations, reports, poll };
}

test('only the renewed worker model claim authorizes a provider read', async () => {
  for (const value of [
    NONE, {}, { ...claim, step: 'requeueDue' }, { ...claim, step: 'classify' }, { ...claim, run: 'different-run' },
    { ...claim, workflow: 'other' }, { ...claim, modelChoice: UNSET }, { ...claim, resources: {} },
    { ...claim, resources: { writer1: { ...binding, connection: 'installed' } } },
    { ...claim, resources: { writer1: { ...binding, instance: 'another-model' } } },
    { ...claim, modelChoice: { ...claim.modelChoice, connector: 'another-connector' } },
  ]) {
    const active = turn({ claim: value });
    await active.send(40_000);
    expect(active.observations).toEqual([]);
    expect(active.sent).toEqual([]);
    active.reports.close();
  }
});

test('only long steps refresh, before a reused poll expires and then once per three lease renewals', async () => {
  const short = turn();
  await short.send(10_000, 'workers:complete');
  expect(short.observations).toEqual([]);
  const active = turn();
  for (const elapsed of [40_000, 80_000, 120_000, 160_000, 200_000, 240_000, 280_000]) {
    expect(await active.send(elapsed)).toEqual({ status: 'success', value: NONE, logLines: [] });
  }
  expect(active.observations.map(read => read.observedAt)).toEqual([start + 40_000, start + 160_000, start + 280_000]);
  expect(active.sent).toEqual(active.observations.map(({ observedAt }) => ({
    steps: [], leaseMs: lease.leaseMs, modelGroups: true, packageVersions: { [lease.workflow]: refinementVersion },
    reportOnly: { workflow: lease.workflow, run: lease.run, observedAt },
    modelOffers: [{
      workflow: lease.workflow, resource: 'writer1', model, connector: 'Claude-1', available: true,
      plan: 'Claude Max', windows: [{ window: 'weekly', remainingPercent: 63 }],
    }],
  })));
  await active.send(290_000, 'workers:complete');
  await active.send(400_000);
  expect(active.sent).toHaveLength(3);
});

test.each(['pause', 'disconnect', 'complete', 'fail', 'withdrawal', 'turn ended', 'expired'])('a pending read never blocks a heartbeat or publishes after %s', async reason => {
  const pending = Promise.withResolvers<WriterAvailability>();
  const active = turn({ read: () => pending.promise });
  await active.send(40_000);
  await active.send(160_000);
  expect(active.observations).toHaveLength(1);
  if (reason === 'pause') active.state.enabled = false;
  if (reason === 'disconnect') active.controller.abort();
  if (reason === 'withdrawal') {
    active.state.withdrawn = true;
    expect(await active.send(161_000)).toMatchObject({ value: { withdrawn: { endState: 'withdrawn' } } });
  }
  if (reason === 'complete' || reason === 'fail') await active.send(161_000, 'workers:' + reason);
  if (reason === 'turn ended') active.reports.close();
  if (reason === 'expired') setSystemTime(new Date(start + 220_000));
  pending.resolve(usage(start + 40_000));
  await tick();
  expect(active.sent).toEqual([]);
  if (reason !== 'expired') {
    expect(Option.getOrThrow(EffectArray.head(active.observations)).signal.aborted).toBe(true);
    active.state.enabled = true;
    active.state.withdrawn = false;
    await active.send(200_000);
    expect(active.observations).toHaveLength(1);
  }
  active.reports.close();
});

test('offline, refused, unrelated and paused turns cannot read a provider', async () => {
  const offline = turn({ offline: true });
  await expect(offline.send(40_000)).rejects.toThrow('socket closed');
  const revoked = turn({ reject: 'workers:heartbeat' });
  expect(await revoked.send(40_000)).toMatchObject({ status: 'error' });
  const withdrawn = turn();
  withdrawn.state.withdrawn = true;
  await withdrawn.send(40_000);
  withdrawn.state.withdrawn = false;
  await withdrawn.send(160_000);
  const other = turn();
  await other.send(40_000, 'workers:heartbeat', { ...lease, workflow: 'unrelated' });
  const paused = turn();
  paused.state.enabled = false;
  await paused.send(40_000);
  for (const active of [offline, revoked, withdrawn, other, paused]) expect(active.observations).toEqual([]);
});

const renewed = () => Response.json({ status: 'success', value: NONE });

test('a failed heartbeat cancels the pending read and a same-run retry can report immediately', async () => {
  const pending = Promise.withResolvers<WriterAvailability>();
  let beats = 0;
  const active = turn({
    heartbeat: async () => ++beats === 2 ? Promise.reject(new Error('socket closed')) : renewed(),
    read: async ({ observedAt }) => beats === 1 ? pending.promise : usage(observedAt),
  });
  await active.send(40_000);
  await expect(active.send(80_000)).rejects.toThrow('socket closed');
  expect(Option.getOrThrow(EffectArray.head(active.observations)).signal.aborted).toBe(true);
  expect(active.sent).toEqual([]);
  await active.send(80_250);
  pending.resolve(usage(start + 40_000));
  await tick();
  expect(active.sent).toHaveLength(1);
  expect(active.sent[0]).toMatchObject({ reportOnly: { run: lease.run, observedAt: start + 80_250 } });
  await active.send(120_250);
  expect(active.observations).toHaveLength(2);
  active.reports.close();
});

test('an interrupted report cannot close the retry or publish on its signal', async () => {
  const publishing = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  let beats = 0;
  const active = turn({
    heartbeat: async () => ++beats === 2 ? Response.json({ status: 'error' }, { status: 503 }) : renewed(),
    report: async signal => {
      signals.push(signal);
      return signals.length === 1 ? publishing.promise : renewed();
    },
  });
  await active.send(40_000);
  await active.send(80_000);
  expect(Option.getOrThrow(EffectArray.get(signals, 0)).aborted).toBe(true);
  publishing.reject(new Error('cancelled'));
  await tick();
  expect(signals).toHaveLength(1);
  await active.send(80_250);
  expect(signals).toHaveLength(2);
  expect(Option.getOrThrow(EffectArray.get(signals, 1)).aborted).toBe(false);
  active.reports.close();
});

test('only a later acknowledged heartbeat can restore reporting after a server failure', async () => {
  const delayed = Promise.withResolvers<Response>();
  let beats = 0;
  const active = turn({
    heartbeat: async () => {
      beats++;
      if (beats === 2) return delayed.promise;
      if (beats === 3) return Response.json({ status: 'error', errorMessage: 'Server Error' }, { status: 560 });
      return renewed();
    },
  });
  await active.send(40_000);
  const old = active.send(160_000);
  await active.send(160_250);
  delayed.resolve(renewed());
  await old;
  expect(active.sent).toHaveLength(1);
  await active.send(160_500);
  expect(active.sent).toHaveLength(2);
  expect(active.sent[1]).toMatchObject({ reportOnly: { observedAt: start + 160_500 } });
  active.reports.close();
});

test.each([
  { reason: 'proxy refusal', answer: async () => {
    decodeProxiedFunction({ requestId: 'r', response: { _tag: 'Refused', reason: 'refused' } }, 'r');
    return renewed();
  } },
  { reason: 'lost lease', answer: async () => Response.json({
    status: 'error', errorMessage: 'Server Error', errorData: { tag: 'StepRunNotRunning', message: 'expired' },
  }, { status: 560 }) },
  { reason: 'HTTP refusal', answer: async () => Response.json({ status: 'error' }, { status: 403 }) },
  { reason: 'withdrawal', answer: async () => Response.json({ status: 'success', value: { withdrawn: { endState: 'withdrawn' } } }) },
])('an acknowledgement cannot reopen reporting after $reason', async ({ reason, answer }) => {
  let beats = 0;
  const active = turn({ heartbeat: async () => ++beats === 1 ? answer() : renewed() });
  if (reason === 'proxy refusal') await expect(active.send(40_000)).rejects.toThrow('refused');
  else await active.send(40_000);
  await active.send(40_250);
  expect(active.observations).toEqual([]);
});

test('a retry for a different run cannot restore reporting', async () => {
  let beats = 0;
  const active = turn({ heartbeat: async () => ++beats === 1 ? Promise.reject(new Error('offline')) : renewed() });
  await expect(active.send(40_000)).rejects.toThrow('offline');
  await active.send(40_250, 'workers:heartbeat', { ...lease, run: 'other' });
  await active.send(40_500);
  expect(active.observations).toEqual([]);
});

test('an older deployment receives one report-only attempt and no downgraded take', async () => {
  const active = turn({ reject: 'workers:take' });
  await active.send(40_000);
  await active.send(160_000);
  expect(active.sent).toHaveLength(1);
  expect(active.sent[0]).toMatchObject({ steps: [], reportOnly: { run: lease.run } });
  expect(active.observations).toHaveLength(1);
});

test('a provider response after the last confirmed lease is discarded even before the observation expires', async () => {
  const pending = Promise.withResolvers<WriterAvailability>();
  const active = turn({ read: () => pending.promise });
  await active.send(40_000);
  setSystemTime(new Date(start + 40_000 + lease.leaseMs));
  pending.resolve(usage(start + 40_000));
  await tick();
  expect(active.sent).toEqual([]);
  active.reports.close();
});

test('missing provenance, cached and saved readings, and revoked bindings never become fresh offers', async () => {
  const saved = accountAvailability({
    model, now: start,
    account: { identity: { id: 'private', email: 'private', plan: 'max' }, limits: {
      state: 'reading', source: 'saved', asOf: start + 40_000, windows: [],
    } },
  });
  for (const status of [
    saved,
    usage(start - 300_000),
    { ...WRITER_AVAILABILITY_DEFAULTS, available: true },
    { ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.none(), unauthorized: true, reason: 'signed out' },
  ] satisfies WriterAvailability[]) {
    const active = turn({ read: async () => status });
    await active.send(40_000);
    expect(active.sent).toEqual([]);
    active.reports.close();
  }
});

test('the ordinary poll after completion retains newly exhausted usage until the reset', async () => {
  const account = '/fixture/' + crypto.randomUUID();
  const resetsAt = start + 75_000;
  const calls: number[] = [];
  const tool: AgentTool = {
    ...claude,
    async readAccount(_, { now, liveOnly }) {
      calls.push(now);
      return {
        identity: { id: 'private', email: 'private', plan: 'max' },
        limits: { state: 'reading', source: 'account', asOf: now, windows: [
          { name: 'weekly', minutes: 10080, resetsAt, usedPercent: liveOnly ? 100 : 30 },
        ] },
      };
    },
  };
  const read = async (liveOnly?: UsageObservation) => {
    const now = liveOnly ? liveOnly.observedAt : Date.now();
    const reading = await accountReading({ tool, account, context: { home: '/fixture', now, findCommand: () => UNSET, ...(liveOnly && { liveOnly }) } });
    return accountAvailability({ account: reading, model, now });
  };
  setSystemTime(new Date(start));
  const active = turn({ ordinary: read, read });
  expect(await active.poll()).toMatchObject([{ available: true }]);
  await active.send(40_000);
  expect(active.sent[0]).toMatchObject({ modelOffers: [{ available: false }] });
  await active.send(41_000, 'workers:complete');
  expect(await active.poll()).toMatchObject([{ available: false, windows: [{ remainingPercent: 0, resetsAt }] }]);
  expect(calls).toEqual([start, start + 40_000]);
  setSystemTime(new Date(resetsAt));
  expect(await active.poll()).toMatchObject([{ available: true }]);
  expect(calls).toEqual([start, start + 40_000, resetsAt]);
});

test('a fresh probe coalesces, leaves ordinary reads independent, and backs off on failed usage', async () => {
  const pending = Promise.withResolvers<AccountReading>();
  const account = '/fixture/' + crypto.randomUUID();
  const calls: number[] = [];
  const live = (asOf: number): AccountReading => ({
    identity: { id: 'private', email: 'private', plan: 'max' },
    limits: { state: 'reading', source: 'account', asOf, windows: [] },
  });
  const tool: AgentTool = {
    ...claude,
    async readAccount(_, { now }) {
      calls.push(now);
      if (calls.length === 2) return pending.promise;
      if (calls.length === 3) return { identity: NONE, limits: { state: 'unknown', reason: 'rate limited' } };
      return live(now);
    },
  };
  const liveOnly = { signal: new AbortController().signal };
  const read = (elapsed: number, refresh = false) => accountReading({
    tool, account, context: { now: start + elapsed, home: '/fixture', findCommand: () => UNSET, ...(refresh && { liveOnly }) },
  });
  expect(await read(0)).toEqual(live(start));
  const first = read(40_000, true);
  const second = read(40_000, true);
  expect(await read(40_001)).toEqual(live(start));
  pending.resolve(live(start + 40_000));
  expect(await first).toEqual(await second);
  await read(160_000, true);
  await read(280_000, true);
  expect(await read(280_000)).toEqual(live(start + 40_000));
  expect(calls).toEqual([start, start + 40_000, start + 160_000]);
  expect(await read(160_000 + ACCOUNT_READ_MS, true)).toEqual(live(start + 160_000 + ACCOUNT_READ_MS));
});
