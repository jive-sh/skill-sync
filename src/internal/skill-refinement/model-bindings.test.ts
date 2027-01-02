import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Layer, Option } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Jev } from '../jev/interface';
import { liveModules } from './service';
import { refinement, skillRefinement } from 'skill-sync-managed-runtime';
import { WRITER_AVAILABILITY_DEFAULTS, type WriterAvailability } from '../writer/interface';
import { accountAvailability, WriterGroup, unavailable } from '../writer/selection';
import type { InferenceSubscriptionSetting } from '../writer/subscriptions';
import { managedWriter } from './managed-writer';
import { boundWriterOption, classifierBindingOption, draftingNotRunningOption, refinementModels, refinementWriters } from './model-bindings';

const NONE = Option.getOrNull(Option.none());
const UNSET = Option.getOrUndefined(Option.none());
const config = { jevModel: 'jev-latest', typesafeApiKey: () => 'private-token' };
const claude = { provider: 'claude', model: 'claude-opus-5-5', account: '/private/first' } as const;
const codex = { provider: 'codex', model: 'gpt-6.2-sol', account: '/private/last' } as const;
const call = { prompt: 'fixture', system: 'fixture' };
const groupOf = (report: Awaited<ReturnType<ReturnType<typeof refinementModels>['report']>>, name: string) =>
  Option.getOrThrow(Option.fromUndefinedOr(report[name]));

function fixture(subscriptions: readonly InferenceSubscriptionSetting[], options: {
  status?: (account: string) => WriterAvailability;
  refuse?: string;
  missing?: string;
  groups?: Parameters<typeof refinementWriters>[1];
} = {}) {
  const calls: string[] = [];
  const writers = refinementWriters({
    subscriptions, home: '/private', scratch: '/private/scratch', claudeCommand: UNSET,
    open: ({ setting, tool }) => setting.account === options.missing ? Option.none() : Option.some({
      provider: setting.provider, model: setting.model, tool, acpAgent: () => Option.none(),
      async available() {
        return Option.match(Option.fromUndefinedOr(options.status), {
          onNone: () => ({ ...WRITER_AVAILABILITY_DEFAULTS, available: true }),
          onSome: (status) => status(setting.account),
        });
      },
      *write() {
        calls.push(setting.account);
        if (setting.account === options.refuse) {
          return yield* unavailable(tool, setting.account + ' hit your weekly limit, retry at 2099-01-01T00:00:00Z');
        }
        return { text: 'answer', spend: {
          tool: Option.some(tool), model: setting.model, inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
        }, earlierAttempts: [] };
      },
    }),
  }, options.groups);
  const models = refinementModels(config, writers);
  const managed = managedWriter({ writers, runsOn: models.writer, now: () => Date.now() / 1000, onWithheldFailure: () => {} });
  const offers = () => Effect.runPromise(Effect.gen(() => models.modelOffers(skillRefinement)));
  return { calls, writers, models, managed, offers };
}

test('a subscription lookup reads only the exact bound writer and shares its public fields with both reports', async () => {
  const reads: string[] = [];
  const second = { ...claude, resource: 'writer2', account: '/private/second' };
  const target = { resource: second.resource, model: second.model };
  const windows = [{ window: 'weekly', remainingPercent: 0, resetsAt: 1_900_000_000_000 }, { window: 'daily', remainingPercent: NONE }];
  const { models, offers } = fixture([second, claude], {
    status: account => {
      reads.push(account);
      return account === second.account
        ? { ...WRITER_AVAILABILITY_DEFAULTS, available: false, reason: '/private/reason', retryAt: Option.none(), unauthorized: false, planCode: Option.some('max'), windows: Option.some(windows.map(window => ({ ...window, account }))) }
        : { ...WRITER_AVAILABILITY_DEFAULTS, available: true };
    },
  });
  for (const other of [
    { ...target, model: codex.model },
    { ...target, resource: 'writer3' },
    { resource: 'jev', model: config.jevModel },
  ]) expect(await models.findSubscription(other)).toEqual(Option.none());
  expect(reads).toEqual([]);
  expect(await models.findSubscription(target)).toEqual(Option.some({
    available: false, maybePlan: Option.some('Claude Max'), maybeWindows: Option.some(windows),
  }));
  expect(reads).toEqual([second.account]);
  const offered = await offers();
  expect(offered[1]).toEqual({
    ...target, available: false, connector: 'Claude-2', plan: 'Claude Max', windows,
  });
  const report = await models.report();
  expect(Option.getOrThrow(EffectArray.get(groupOf(report, 'drafting').choices, 1))).toMatchObject({ connector: 'Claude-2', subscription: { plan: 'Claude Max' }, windows });
  expect(Option.getOrThrow(EffectArray.head(groupOf(report, 'checking').choices))).toMatchObject({ connector: 'TypeSafe', windows: [] });
  expect(reads).toEqual([second.account, claude.account, second.account, claude.account, second.account]);
  expect(JSON.stringify([offered, report])).not.toContain('private');
});

test('a locally bound pair outside the packaged writer declarations is never probed or offered', async () => {
  const choice = { resource: 'writer4', model: claude.model };
  let reads = 0;
  const { writers, models, offers } = fixture([{ ...claude, ...choice }], {
    groups: { drafting: { kind: 'agent', choices: [choice] } },
    status: () => { reads++; return { ...WRITER_AVAILABILITY_DEFAULTS, available: true }; },
  });
  expect(writers.tools).toEqual(['Claude-4']);
  expect(await models.findSubscription(choice)).toEqual(Option.none());
  expect((await offers()).map(offer => offer.resource)).toEqual(['jev']);
  expect(reads).toBe(0);
});

test('a writer with unknown usage differs from one with no windows, and revocation hides the whole subscription', async () => {
  const choice = { resource: 'writer1', model: claude.model };
  let status: WriterAvailability = { ...WRITER_AVAILABILITY_DEFAULTS, available: true, planCode: Option.some('/private/plan'), windows: Option.none() };
  const { models, offers } = fixture([claude], { status: () => status });
  expect(await models.findSubscription(choice)).toEqual(Option.some({
    available: true, maybePlan: Option.none(), maybeWindows: Option.none(),
  }));
  status = { ...WRITER_AVAILABILITY_DEFAULTS, available: true, windows: Option.some([]) };
  expect(await models.findSubscription(choice)).toEqual(Option.some({
    available: true, maybePlan: Option.none(), maybeWindows: Option.some([]),
  }));
  status = { ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.none(), unauthorized: true, reason: '/private/revoked', planCode: Option.some('max'), windows: Option.some([]) };
  expect(await models.findSubscription(choice)).toEqual(Option.none());
  expect((await offers()).map(offer => offer.resource)).toEqual(['jev']);
  expect(Option.isNone(Option.fromNullOr(groupOf(await models.report(), 'drafting').active))).toBe(true);
});

test('a changed writer binding invalidates the in-flight subscription read and prevents another probe', async () => {
  let reads = 0;
  const { models, writers } = fixture([claude], { status: () => { reads++; return { ...WRITER_AVAILABILITY_DEFAULTS, available: true }; } });
  const choice = { resource: 'writer1', model: claude.model };
  const pending = models.findSubscription(choice);
  Object.assign(Option.getOrThrow(EffectArray.head(writers.backends)), { tool: 'Replaced' });
  expect(await pending).toEqual(Option.none());
  expect(await models.findSubscription(choice)).toEqual(Option.none());
  expect(reads).toBe(1);
});

test('local execution and worker offers follow the declared order, even with identical models and reversed settings', async () => {
  const second = { ...claude, resource: 'writer2', account: '/private/second' };
  const { calls, writers, models, offers, managed } = fixture([codex, second, claude]);
  const offered = await offers();
  const offeredFirst = Option.getOrThrow(EffectArray.get(offered, 0));
  const offeredSecond = Option.getOrThrow(EffectArray.get(offered, 1));
  expect(offered.map(entry => entry.resource)).toEqual(['writer1', 'writer2', 'writer4', 'jev']);
  expect(offeredFirst.model).toBe(offeredSecond.model);
  expect(offeredFirst.connector).not.toBe(offeredSecond.connector);
  const report = await models.report();
  const drafting = groupOf(report, 'drafting');
  expect(drafting.active).toBe(0);
  expect(drafting.choices.map(choice => choice.name)).toEqual(refinement.modelGroups.drafting.choices.map(c => c.model));
  expect(Option.getOrThrow(EffectArray.get(drafting.choices, 2))).toEqual({ icon: '', name: claude.model, windows: NONE });
  expect(report['checking']).toMatchObject({ active: 0, choices: [{ connector: 'TypeSafe', windows: [] }] });
  const first = await Effect.runPromise(Effect.gen(() => writers.writer.write(call)));
  expect(first.spend.tool).toEqual(Option.some(offeredFirst.connector));
  const selected = Option.getOrThrow(managed.selectionFor(offeredSecond));
  const answer = await Effect.runPromise(selected.run(backend => Effect.gen(() => backend.write(call))));
  expect(answer.spend.model).toBe('Claude-2 (claude-opus-5-5)');
  expect(calls).toEqual([claude.account, second.account]);
  expect(JSON.stringify([offered, report, managed.runsOn, answer])).not.toContain('private');
  expect(JSON.stringify(report)).not.toContain('writer1');
});

test('a missing CLI, signed-out account or mismatched binding cannot take another slot or a managed claim', async () => {
  const { writers, offers, models, managed } = fixture([
    claude, { ...claude, account: '/private/second' }, { ...claude, resource: 'writer3', model: 'not-approved' }, codex,
  ], {
    missing: claude.account,
    status: account => account === codex.account
      ? { ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.none(), unauthorized: true, reason: '/private/reason' } : { ...WRITER_AVAILABILITY_DEFAULTS, available: true },
  });
  expect((await offers()).map(entry => entry.resource)).toEqual(['writer2', 'jev']);
  expect(groupOf(await models.report(), 'drafting').active).toBe(1);
  const exact = { resource: 'writer2', model: claude.model, connector: 'Claude-2' };
  expect(Option.isSome(managed.selectionFor(exact))).toBe(true);
  for (const change of [{ model: 'other' }, { connector: 'Claude-1' }, { resource: 'writer3' }]) {
    expect(Option.isNone(managed.selectionFor({ ...exact, ...change }))).toBe(true);
  }
  expect((await writers.available()).map(b => b.tool)).toEqual(['Claude-2']);
  expect(fixture([{ ...claude, resource: 'writer1' }, { ...claude, resource: 'writer1' }]).writers.backends).toEqual([]);
  expect(fixture([{ ...codex, model: claude.model }]).writers.backends).toEqual([]);
  expect(fixture([claude, claude]).writers.tools).toEqual(['Claude-1']);
  expect(fixture([claude, { ...claude, resource: 'writer3' }]).writers.tools).toEqual(['Claude-3']);
  expect(fixture([claude, { ...claude, resource: 'writer3', model: 'not-approved' }]).writers.tools).toEqual(['Claude-1']);
  expect(fixture([claude, { ...claude, resource: 'writer99' }]).writers.tools).toEqual(['Claude-1']);
});

test('a reused managed selection rechecks the binding on each write and conceals a changed account', async () => {
  const { calls, offers, writers, managed } = fixture([claude, codex]);
  const choice = Option.getOrThrow(EffectArray.head(await offers()));
  const selected = Option.getOrThrow(managed.selectionFor(choice));
  const pair = selected.run(backend => Effect.gen(function* () {
    yield* backend.write(call);
    Object.assign(Option.getOrThrow(EffectArray.head(writers.backends)), { tool: '/private/replaced' });
    return yield* backend.write(call);
  }));
  const failure = await Effect.runPromise(Effect.flip(pair));
  expect(failure).toMatchObject({ service: choice.connector, retryAt: Option.none() });
  expect(JSON.stringify(failure)).not.toContain('private');
  expect(calls).toEqual([claude.account]);
});

test('a managed refusal blocks that account for local work without switching accounts inside the claim', async () => {
  const { calls, offers, writers, managed, models } = fixture([claude, codex], { refuse: claude.account });
  const choice = Option.getOrThrow(EffectArray.head(await offers()));
  const selected = Option.getOrThrow(managed.selectionFor(choice));
  const write = () => selected.run(backend => Effect.gen(() => backend.write(call)));
  const failure = await Effect.runPromise(Effect.flip(write()));
  expect(failure).toMatchObject({ service: choice.connector, retryAt: Option.some(Date.parse('2099-01-01T00:00:00Z')) });
  expect(JSON.stringify(failure)).not.toContain('private');
  expect(Option.getOrThrow(EffectArray.head(await offers())).available).toBe(false);
  expect(groupOf(await models.report(), 'drafting').active).toBe(3);
  await Effect.runPromise(Effect.flip(write()));
  expect(calls).toEqual([claude.account]);
  expect((await Effect.runPromise(Effect.gen(() => writers.writer.write(call)))).spend.model).toBe(codex.model);
  expect(calls).toEqual([claude.account, codex.account]);
});

test('window readings preserve zero and unknown, omit private labels, and distinguish unsupported from unavailable', async () => {
  const identity = { id: 'private-id', email: 'private@example.org', plan: 'max' };
  const now = Date.parse('2026-12-25T12:00:00Z');
  const resetsAt = Date.parse('2026-12-25T13:00:00Z');
  const passed = Date.parse('2026-12-25T11:00:00Z');
  const status = accountAvailability({
    model: claude.model, now,
    account: { identity, limits: { state: 'reading', asOf: passed, source: 'account', windows: [
      { name: 'weekly', usedPercent: 100, resetsAt, minutes: 10080 },
      { name: '5-hour', usedPercent: 23.5, resetsAt: NONE, minutes: 300 },
      { name: 'daily', usedPercent: Number.NaN, resetsAt: NONE, minutes: 1440 },
      { name: 'monthly', usedPercent: 102, resetsAt: NONE, minutes: NONE },
      { name: 'weekly Fable', usedPercent: 20, resetsAt: passed, minutes: 10080 },
      { name: 'daily Opus', usedPercent: 0, resetsAt, minutes: 1440 },
      { name: '/private/account', usedPercent: 99, resetsAt: NONE, minutes: NONE },
    ] } },
  });
  // The monthly reading over 100% has no reset, so the account waits for a fresh reading rather than a stated time.
  expect(status).toMatchObject({ available: false, reason: 'its monthly limit is used up', validUntil: Option.some(resetsAt / 1000), retryAt: Option.none() });
  const { models, offers } = fixture([claude, codex], {
    status: account => account === claude.account ? status : { ...WRITER_AVAILABILITY_DEFAULTS, available: true, planCode: Option.some('private') },
  });
  const report = await models.report();
  const offered = await offers();
  const drafting = groupOf(report, 'drafting');
  const firstChoice = Option.getOrThrow(EffectArray.get(drafting.choices, 0));
  const fourthChoice = Option.getOrThrow(EffectArray.get(drafting.choices, 3));
  expect(drafting.active).toBe(3);
  const windows = [
    { window: 'weekly', remainingPercent: 0, resetsAt }, { window: '5-hour', remainingPercent: 76.5 },
    { window: 'daily', remainingPercent: NONE }, { window: 'monthly', remainingPercent: NONE },
    { window: 'weekly Fable', remainingPercent: NONE, resetsAt: passed },
    { window: 'daily Opus', remainingPercent: 100, resetsAt },
  ];
  expect(firstChoice.windows).toEqual(windows);
  expect(offered[0]).toMatchObject({ available: false, plan: 'Claude Max', windows });
  expect(Option.getOrThrow(Option.fromUndefinedOr(firstChoice.subscription)).plan).toBe('Claude Max');
  expect(fourthChoice.subscription).not.toHaveProperty('plan');
  expect(offered[1]).not.toHaveProperty('plan');
  expect(JSON.stringify([offered, report])).not.toContain('private');
  expect(Option.isNone(Option.fromNullOr(fourthChoice.windows))).toBe(true);
  for (const state of ['none', 'unknown'] as const) {
    const reading = accountAvailability({ model: codex.model, now: 200, account: { identity, limits: { state, reason: 'private' } } });
    expect(reading.windows).toEqual(state === 'none' ? Option.some([]) : Option.none());
  }
});

test.each([
  { code: 'promax', plan: 'ChatGPT Pro 500' },
  { code: 'plus', plan: 'ChatGPT Plus' },
])('Codex reports the public name for $code even when usage is unavailable', async ({ code, plan }) => {
  const status = accountAvailability({
    model: codex.model, now: 200,
    account: {
      identity: { id: 'private-id', email: 'private@example.org', plan: code },
      limits: { state: 'unknown', reason: 'private' },
    },
  });
  const { models, offers } = fixture([codex], { status: () => status });
  expect((await offers())[0]).toMatchObject({ plan, windows: NONE });
  const fourth = Option.getOrThrow(EffectArray.get(groupOf(await models.report(), 'drafting').choices, 3));
  expect(Option.getOrThrow(Option.fromUndefinedOr(fourth.subscription)).plan).toBe(plan);
});

test.each(['private', 'unknown', 'plus', 'Max', 'constructor', '__proto__', 'private@example.org', '/private/account'])(
  'Claude omits unrecognized plan code %s from both reports and offers', async planCode => {
    const { models, offers } = fixture([claude], { status: () => ({ ...WRITER_AVAILABILITY_DEFAULTS, available: true, planCode: Option.some(planCode) }) });
    expect((await offers())[0]).not.toHaveProperty('plan');
    expect(Option.getOrThrow(EffectArray.head(groupOf(await models.report(), 'drafting').choices)).subscription).not.toHaveProperty('plan');
  },
);

test.each([0, -1, Number.NaN, Infinity, 300.5, Number.MAX_SAFE_INTEGER])(
  'a malformed reset %s never reaches a model offer or report', async resetsAt => {
    const status = accountAvailability({
      model: claude.model, now: 200,
      account: {
        identity: { id: 'private-id', email: 'private@example.org', plan: NONE },
        limits: { state: 'reading', asOf: 100, source: 'account', windows: [
          { name: 'weekly', usedPercent: 20, resetsAt, minutes: 10080 },
        ] },
      },
    });
    const { models, offers } = fixture([claude], { status: () => status });
    const windows = [{ window: 'weekly', remainingPercent: NONE }];
    expect(Option.getOrThrow(EffectArray.head(await offers())).windows).toEqual(windows);
    expect(Option.getOrThrow(EffectArray.head(groupOf(await models.report(), 'drafting').choices)).windows).toEqual(windows);
  },
);

test('the local classifier never sends an unbound request or passes a refusal to a writer', async () => {
  const { writers, calls } = fixture([claude]);
  const requests: Request[] = [];
  const fetch = Object.assign(async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
    requests.push(input instanceof Request ? input : new Request(String(input), init));
    return new Response('no credit', { status: 402 });
  }, { preconnect: () => { throw new Error('no connection in a fixture'); } });
  for (const settings of [{ ...config, typesafeApiKey: () => '' }, { ...config, jevModel: 'other' }, config]) {
    const modules = liveModules({
      ...settings, folders: { local: '/private/local', skills: '/private/skills' },
      subscriptions: [claude], opusJudgeGrades: [], opusActionJudgeGrades: [], intakes: [],
    }, { syncedSkills: async () => [], syncedNames: () => NONE, addToSynced: async () => {} }, writers);
    const ask = Effect.gen(function* () {
      return yield* (yield* Jev).ask({ state: {}, questions: { kept: { type: 'noul', instructions: 'Is it kept?' } } });
    });
    const layer = Layer.provide(modules, Layer.succeed(FetchHttpClient.Fetch, fetch));
    const failure = await Effect.runPromise(Effect.flip(Effect.provide(ask, layer)));
    expect(failure).toMatchObject({ _tag: 'OutsideServiceUnavailable', service: 'jev' });
  }
  expect(requests).toHaveLength(1);
  const firstRequest = Option.getOrThrow(EffectArray.head(requests));
  expect(firstRequest.url).toBe('https://api.typesafe.ai/v1/systemone');
  expect(firstRequest.headers.get('authorization')).toBe('Bearer private-token');
  expect(calls).toEqual([]);
});

test('revoking the key or changing the classifier model removes its offer and leaves no active choice', async () => {
  let key = 'private';
  const local = { ...config, typesafeApiKey: () => key };
  const models = refinementModels(local);
  expect(groupOf(await models.report(), 'checking').active).toBe(0);
  key = ' ';
  expect(classifierBindingOption(local)).toEqual(Option.none());
  expect(classifierBindingOption({ ...config, typesafeApiKey: () => { throw new Error('private'); } })).toEqual(Option.none());
  expect(classifierBindingOption({ ...config, jevModel: 'other' })).toEqual(Option.none());
  expect(Option.isNone(Option.fromNullOr(groupOf(await models.report(), 'checking').active))).toBe(true);
  expect(await Effect.runPromise(Effect.gen(() => models.modelOffers(skillRefinement)))).toEqual([]);
});

test('each group orders the same bound accounts independently, including resources absent from drafting', async () => {
  const first = { resource: 'writer1', model: claude.model };
  const second = { resource: 'writer2', model: claude.model };
  const fourth = { resource: 'writer4', model: codex.model };
  const { writers, models, offers, managed } = fixture([
    { ...claude, connector: 'Studio North' }, { ...claude, account: '/private/second' }, codex,
  ], { groups: {
    judging: { kind: 'agent', choices: [fourth, second, first] },
    drafting: { kind: 'agent', choices: [second, first] },
    reviewing: { kind: 'agent', choices: [first, fourth] },
  } });
  const pick = (group: string) => Effect.runPromise(Effect.provideService(
    writers.run(backend => Effect.succeed(backend.tool)), WriterGroup, group));
  expect(await Promise.all(['drafting', 'judging', 'reviewing'].map(pick))).toEqual(['Claude-2', 'Codex-4', 'Studio North']);
  expect((await offers()).map(choice => choice.connector)).toEqual(['Studio North', 'Claude-2', 'Codex-4', 'TypeSafe']);
  expect(Option.getOrThrow(EffectArray.head(groupOf(await models.report(), 'drafting').choices)).connector).toBe('Studio North');
  expect(Option.isSome(managed.selectionFor({ ...first, connector: 'Studio North' }))).toBe(true);
  expect(Option.isNone(managed.selectionFor({ ...second, connector: 'Studio North' }))).toBe(true);
  expect(Option.isNone(managed.selectionFor({ ...first, connector: 'Claude-1' }))).toBe(true);
  expect(JSON.stringify(await offers())).not.toContain('/private');
});

test('ambiguous names and invalid public labels cannot be offered, even with no CLI on one account', async () => {
  const second = { ...claude, account: '/private/second', connector: 'Studio' };
  const { offers, writers } = fixture([{ ...claude, connector: 'studio' }, second, { ...codex, connector: 'local@example.org' }],
    { missing: claude.account });
  expect(writers.backends).toEqual([]);
  expect((await offers()).map(choice => choice.resource)).toEqual(['jev']);
  expect(fixture([claude, { ...claude, account: '/private/./first' }]).writers.tools).toEqual(['Claude-1']);
});

test('an expired eligibility reading is checked between writes even within one managed comparison', async () => {
  let signedIn = true;
  const { calls, offers, managed } = fixture([claude, codex], {
    status: account => account === claude.account && !signedIn
      ? { ...WRITER_AVAILABILITY_DEFAULTS, available: false, retryAt: Option.none(), unauthorized: true, reason: 'revoked' }
      : { ...WRITER_AVAILABILITY_DEFAULTS, available: true, validUntil: Option.some(0) },
  });
  const choice = Option.getOrThrow(EffectArray.head(await offers()));
  const selected = Option.getOrThrow(managed.selectionFor(choice));
  const result = selected.run(backend => Effect.gen(function* () {
    yield* backend.write(call);
    signedIn = false;
    return yield* backend.write(call);
  }));
  expect(await Effect.runPromise(Effect.flip(result))).toMatchObject({ service: choice.connector });
  expect(calls).toEqual([claude.account]);
  expect((await offers()).map(offer => offer.resource)).toEqual(['writer4', 'jev']);
});

test.each<{
  readonly name: string;
  readonly subscriptions: readonly InferenceSubscriptionSetting[];
  readonly missing?: string;
  readonly unbound: { entry: string; reason: string }[];
  readonly drafting: Option.Option<string>;
}>([
  {
    name: 'a model no step offers', subscriptions: [{ ...claude, model: 'claude-opus-4' }],
    unbound: [{ entry: 'claude first claude-opus-4', reason: 'model not offered by any step' }],
    drafting: Option.some('no configured account is bound to a writer: claude first claude-opus-4 (model not offered by any step)'),
  },
  {
    name: "a duplicate of another entry's account", subscriptions: [claude, claude],
    unbound: [{ entry: 'claude first claude-opus-5-5', reason: "duplicate of another entry's account" }],
    drafting: Option.none(),
  },
  {
    name: 'a CLI that is not installed', subscriptions: [claude], missing: claude.account,
    unbound: [{ entry: 'claude first claude-opus-5-5', reason: 'CLI not installed' }],
    drafting: Option.some('no configured account is bound to a writer: claude first claude-opus-5-5 (CLI not installed)'),
  },
  {
    name: 'a connector name that is not allowed', subscriptions: [{ ...claude, connector: 'local@example.org' }],
    unbound: [{ entry: 'claude first claude-opus-5-5', reason: 'connector name not allowed' }],
    drafting: Option.some('no configured account is bound to a writer: claude first claude-opus-5-5 (connector name not allowed)'),
  },
  {
    name: 'a connector name another entry uses',
    subscriptions: [{ ...claude, connector: 'studio' }, { ...claude, account: '/private/second', connector: 'Studio' }],
    unbound: [
      { entry: 'claude first claude-opus-5-5', reason: 'connector name not allowed: another entry uses it' },
      { entry: 'claude second claude-opus-5-5', reason: 'connector name not allowed: another entry uses it' },
    ],
    drafting: Option.some('no configured account is bound to a writer: claude first claude-opus-5-5 (connector name not allowed: another entry uses it); '
      + 'claude second claude-opus-5-5 (connector name not allowed: another entry uses it)'),
  },
  {
    name: 'a slot that takes another model', subscriptions: [{ ...claude, resource: 'writer4' }],
    unbound: [{ entry: 'claude first claude-opus-5-5', reason: 'writer4 takes another model' }],
    drafting: Option.some('no configured account is bound to a writer: claude first claude-opus-5-5 (writer4 takes another model)'),
  },
  {
    name: 'a slot no step declares', subscriptions: [{ ...claude, resource: 'writer99' }],
    unbound: [{ entry: 'claude first claude-opus-5-5', reason: 'no step declares writer99' }],
    drafting: Option.some('no configured account is bound to a writer: claude first claude-opus-5-5 (no step declares writer99)'),
  },
  {
    name: 'more accounts than slots for their model',
    subscriptions: ['first', 'second', 'third', 'fourth'].map(name => ({ ...claude, account: '/private/' + name })),
    unbound: [{ entry: 'claude fourth claude-opus-5-5', reason: 'every writer slot for its model is already bound' }],
    drafting: Option.none(),
  },
  { name: 'no configured account', subscriptions: [], unbound: [], drafting: Option.some('no account is configured in inferenceSubscriptions') },
])('$name is reported with its reason, never a path outside the home folder', ({ subscriptions, missing, unbound, drafting }) => {
  const { writers } = fixture(subscriptions, Option.match(Option.fromUndefinedOr(missing), { onNone: () => ({}), onSome: (m) => ({ missing: m }) }));
  expect(writers.unbound).toEqual(unbound);
  expect(draftingNotRunningOption(writers)).toEqual(drafting);
  expect(JSON.stringify([writers.unbound, Option.getOrElse(draftingNotRunningOption(writers), () => '')])).not.toContain('/private');
});

test('Option helpers expose classifier bindings and exact writer matches cleanly', async () => {
  expect(Option.map(classifierBindingOption(config), ({ selected, key }) => ({ connector: selected.connector, key })))
    .toEqual(Option.some({ connector: 'TypeSafe', key: 'private-token' }));
  expect(classifierBindingOption({ ...config, typesafeApiKey: () => '   ' })).toEqual(Option.none());
  expect(classifierBindingOption({ ...config, jevModel: 'other' })).toEqual(Option.none());

  const { writers, offers } = fixture([claude, codex]);
  const first = Option.getOrThrow(EffectArray.head(await offers()));
  const matched = boundWriterOption(writers, first);
  expect(Option.map(matched, (backend) => ({ tool: backend.tool, model: backend.model })))
    .toEqual(Option.some({ tool: 'Claude-1', model: claude.model }));
  expect(boundWriterOption(writers, { ...first, connector: 'Claude-2' })).toEqual(Option.none());
  expect(boundWriterOption(writers, { ...first, resource: 'writer2' })).toEqual(Option.none());
  expect(boundWriterOption(writers, { ...first, model: 'unknown-model' })).toEqual(Option.none());
});
