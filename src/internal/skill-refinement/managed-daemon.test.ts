import { expect, jest, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { refinement, refinementVersion, runManagedTurn, skillRefinement } from 'skill-sync-managed-runtime';
import { refinementModels, refinementWriters } from './model-bindings';
import { managedDaemon } from './managed-daemon';
import { describeManagedFailure, runManagedWorker } from './managed-worker-loop';
import { managedWriter } from './managed-writer';
import { ServiceBackoff } from '../service-backoff';
import { accountAvailability } from '../writer/selection';
// These turns claim no run, so no step reads or installs a skill through skill-sync's service.
import { noSkillSyncService } from '../fakes/fake-fetch.test';

interface WorkerCall {
  readonly organization: string;
  readonly kind: string;
  readonly path: string;
  readonly args: Record<string, unknown>;
}

/** A fake jive-daemon on `jive`'s socket handling `GetSession` and `ProxyOrganizationWorkerFunction`. */
const startProxyingDaemon = async (
  jive: string,
  handleFunction: (req: WorkerCall, onClose: (done: () => void) => void) => { readonly status: number; readonly bodyJson: string } | { readonly unreadable: true },
) => {
  const seen: Array<Record<string, unknown>> = [];
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const { requestId, request } = JSON.parse(line);
      seen.push(request);
      if (request._tag === 'GetSession') {
        socket.end(JSON.stringify({
          requestId,
          response: { _tag: 'SignedIn', username: 'fixture', expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmedByServer: true },
        }) + '\n');
        return;
      }
      if (request._tag === 'ProxyOrganizationWorkerFunction') {
        const parsedArgs: unknown = JSON.parse(request.argsJson);
        if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) {
          socket.end(JSON.stringify({ requestId, response: { _tag: 'Refused', reason: 'Worker proxy arguments must be a JSON object.' } }) + '\n');
          return;
        }
        const answer = handleFunction({
          organization: request.organization,
          kind: request.kind,
          path: request.path,
          args: parsedArgs as Record<string, unknown>,
        }, done => socket.once('close', done));
        if ('unreadable' in answer) {
          socket.end(JSON.stringify({ requestId: '', response: { _tag: 'Failed', message: 'the daemon could not read that request' } }) + '\n');
          return;
        }
        socket.end(JSON.stringify({
          requestId,
          response: { _tag: 'ProxiedWorkerFunction', status: answer.status, bodyJson: answer.bodyJson },
        }) + '\n');
        return;
      }
      socket.end(JSON.stringify({ requestId, response: { _tag: 'Refused', reason: `unexpected ${request._tag}` } }) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(jive, 'jive-daemon.sock'), resolve);
  });
  return { seen, server };
};

/** These turns claim no run, so no step calls a model. */
const unusedWriter = { maybeSelection: Option.none(), selectionFor: () => Option.none(), runsOn: 'claude:.claude (fixture-claude)', write: async () => { throw new Error('the fixture claims no run'); } };

const turnConfig = (home: string) => ({
  folders: { local: home, skills: home },
  jevModel: 'fixture-jev',
  subscriptions: [{ provider: 'claude' as const, account: home, model: 'fixture-claude' }],
  opusJudgeGrades: [], opusActionJudgeGrades: [], intakes: [],
});

test.skipIf(process.platform === 'win32')('with local jive-daemon proxy and the packaged zero agent budget, the daemon reports writers, asks only for code, and requests zero worker tokens', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const proxiedCalls: Array<{ readonly organization: string; readonly kind: string; readonly path: string }> = [];
  const offered: { workflow: string; step: string }[] = [];
  const { budgets } = skillRefinement.graph;
  const windows = [{ window: 'Weekly', remainingPercent: 63, resetsAt: 1_900_000_000_000 }];
  const exhausted = [{ window: 'Weekly', remainingPercent: 0, resetsAt: 1_900_000_000_000 }];
  const versions: unknown[] = [];
  const modelOffers: unknown[] = [];
  const labels: string[] = [];
  const { seen, server } = await startProxyingDaemon(jive, ({ organization, kind, path, args }) => {
    proxiedCalls.push({ organization, kind, path });
    if (path === 'workers:take') {
      offered.push(...(args['steps'] as { workflow: string; step: string }[]));
      versions.push(args['packageVersions']);
      modelOffers.push(args['modelOffers']);
      labels.push(String(args['worker']));
    }
    const value = path === 'workers:budgets' ? [{ workflow: skillRefinement.name, budgets }] : null;
    return {
      status: 200,
      bodyJson: JSON.stringify({ status: 'success', value, logLines: [] }),
    };
  });
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', serviceBackoff: new ServiceBackoff(), signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const config = {
      ...turnConfig(home), jevModel: 'jev-latest',
      subscriptions: [
        ...['one', 'two', 'three'].map(account => ({ provider: 'claude' as const, account, model: 'claude-opus-5-5' })),
        { provider: 'codex' as const, account: 'four', model: 'gpt-6.2-sol' },
      ],
    };
    const writers = refinementWriters({
      subscriptions: config.subscriptions, home, scratch: home, claudeCommand: undefined,
      open: ({ setting, tool }) => ({
        provider: setting.provider, model: setting.model, tool, acpAgent: () => Option.none(),
        async available() {
          if (tool === 'Claude-1') return { available: false, reason: 'limit reached', planCode: 'max', windows: exhausted };
          if (tool === 'Claude-3') return { available: true, planCode: 'team', windows: null };
          if (setting.provider === 'codex') return { available: true, planCode: 'plus', windows: [] };
          return { available: true, planCode: 'max', windows };
        },
        *write() { throw new Error('the agent budget is zero'); },
      }),
    });
    const models = refinementModels(config, writers);
    expect((await models.report())['drafting']?.active).toBe(1);
    const result = await worker.workOnce({
      deployment: connection.deployment,
      request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config, modelOffers: models.modelOffers,
      writer: unusedWriter,
    });
    expect(result).toEqual({ maybeStep: Option.none(), maybeInstalledTask: Option.none() });
    expect(proxiedCalls).toEqual([
      { organization: 'jive-sh', kind: 'query', path: 'workers:budgets' },
      { organization: 'jive-sh', kind: 'mutation', path: 'workers:take' },
    ]);
    // The jive-sh organization installs only skillRefinement since its 0.12.0; a step of any other workflow, as the
    // bundled worker's skillRefinementRetries was, made every take fail.
    expect(budgets).toEqual({ agents: 0, cpu: 1 });
    const code = skillRefinement.graph.steps.filter(step => step.kind === 'code').map(step => step.id);
    expect(code).toContain('requeueDue');
    expect(offered.map(step => step.step).sort()).toEqual(code.sort());
    expect(versions).toEqual([{ skillRefinement: refinementVersion }]);
    expect(modelOffers).toEqual([[
      { workflow: 'skillRefinement', resource: 'writer1', model: 'claude-opus-5-5', connector: 'Claude-1', available: false, plan: 'Claude Max', windows: exhausted },
      { workflow: 'skillRefinement', resource: 'writer2', model: 'claude-opus-5-5', connector: 'Claude-2', available: true, plan: 'Claude Max', windows },
      { workflow: 'skillRefinement', resource: 'writer3', model: 'claude-opus-5-5', connector: 'Claude-3', available: true, plan: 'Claude Team', windows: null },
      { workflow: 'skillRefinement', resource: 'writer4', model: 'gpt-6.2-sol', connector: 'Codex-4', available: true, plan: 'ChatGPT Plus', windows: [] },
    ]]);
    expect(new Set(offered.map(step => step.workflow))).toEqual(new Set(['skillRefinement']));
    expect(seen.map((entry) => entry['_tag'])).toEqual([
      'GetSession',
      'ProxyOrganizationWorkerFunction',
      'ProxyOrganizationWorkerFunction',
    ]);
    // The platform shows this label as "run by <label>", so it is the machine's ID and never its key.
    expect(labels).toEqual(['fixture-machine']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmdirSync(jive);
    rmdirSync(home);
  }
});

test.skipIf(process.platform === 'win32')('a managed draft cannot use a classifier this machine did not offer', () => checkManagedClaim('draft'));
test.skipIf(process.platform === 'win32')('managed A/B renews its own lease and sends only fresh public usage through the organization proxy', () => checkManagedClaim('ab'));

async function checkManagedClaim(step: 'draft' | 'ab') {
  const home = mkdtempSync(join(tmpdir(), 'usage-proxy-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const started = Date.parse('2026-12-30T12:00:00Z');
  const workflow = skillRefinement.name;
  const run = 'fixture-run';
  const leaseMs = 120_000;
  const machine = 'fixture-machine';
  const item = '2026-12-30T12-00-00-report-usage';
  const modelChoice = { ...refinement.modelGroups.drafting.choices[0], connector: 'Claude-1' };
  const { model } = modelChoice;
  const { model: jevModel } = refinement.modelGroups.checking.choices[0];
  const skill = refinement.OWNING_SKILL;
  const text = '## Reports\nReport usage.\n';
  const hash = refinement.skillText.shaOf(text);
  const classified = { skill, section: skill + ' § Reports', sectionConfidence: 1, kind: 'new', kindConfidence: 1, jevModel };
  const candidate = { summary: 'Keep account names private.', edits: [{ find: 'Report usage.', replace: 'Report usage without account names.' }] };
  const draft = JSON.stringify({
    candidates: [candidate], history: candidate.summary, example: { name: 'usage.md', text: 'Usage' },
    eval_case: {
      his_question: 'Usage?', original_reply: 'Account name', his_reaction: 'Keep it private.',
      state_before: ['A reading is available.'], wanted: 'Usage only', went_wrong: 'Named the account',
    },
  });
  // A/B replays the earlier activities and compares the current skill with one applicable edit.
  const drafted = {
    skill, draftedOn: hash, file: 'draft.json',
    candidates: [{ summary: candidate.summary, applies: true, why: '' }],
  };
  const progress = JSON.stringify({ entries: [
    { key: 'CALIBRATE', value: {
      fingerprint: 'fixture', file: 'judge-calibration/fixture.json', usable: true,
      agreed: 1, graded: 1, opusAgreed: 1, opusGraded: 1,
      actionAgreed: 0, actionGraded: 0, actionBaselineAgreed: 1, actionBaselineGraded: 1,
    } },
    { key: 'CLASSIFY', value: classified },
    ...(step === 'ab' ? [
      { key: 'DRAFT', value: { ...drafted, costUsd: 0.01 } },
      { key: 'CHOOSE', value: { cases: [], considered: 0 } },
      { key: 'RETIRE', value: { retired: [], kept: [], quote: '' } },
    ] : []),
  ] });
  const files = new Map([['item.md', 'Keep the account name private.'], ['progress.json', progress]]);
  if (step === 'ab') files.set(drafted.file, draft);
  const claim = {
    workflow, run, step, modelChoice, modelResource: modelChoice.resource,
    task: {
      id: 'fixture-task', fields: {
        item, machine, classified, progressSha: refinement.skillText.shaOf(progress),
        ...(step === 'ab' ? { draft: { ...drafted, sha: refinement.skillText.shaOf(draft) }, chosenCases: [] } : {}),
      },
      files: [...files.keys()].map(name => ({ name, ref: name })), notes: [],
    },
    resources: {
      [modelChoice.resource]: { connection: 'worker', provider: 'agentic', type: 'generative-inference', instance: model },
      ...(step === 'draft' ? { jev: { connection: 'worker', provider: 'classifier', type: 'classifier', instance: jevModel } } : {}),
    },
  };
  const received = Promise.withResolvers<void>();
  const calls: WorkerCall[] = [];
  const { seen, server } = await startProxyingDaemon(jive, (call, onClose) => {
    calls.push(call);
    const success = (value: unknown) => ({ status: 200, bodyJson: JSON.stringify({ status: 'success', value, logLines: [] }) });
    if (call.path === 'workers:budgets') return success([{ workflow, budgets: { agents: 1, cpu: 1 } }]);
    if (call.path === 'workers:take' && call.args['reportOnly'] === undefined) return success(claim);
    if (call.path === 'workers:take') onClose(received.resolve);
    return success(null);
  });
  const stop = new AbortController();
  // Release the stub even if reporting regresses, so the turn finishes and its actual calls are visible.
  const deadline = setTimeout(() => received.resolve(), 3_000);
  try {
    const worker = managedDaemon({
      home, organization: 'fixture-org', machineId: () => machine, serviceBackoff: new ServiceBackoff(), signal: stop.signal,
      async skillSync(path) {
        if (path === '/files?since=0') return Response.json({ cursor: 1, files: [{ path: skill + '/SKILL.md', hash }] });
        if (path === '/files?since=1') return Response.json({ cursor: 1, files: [] });
        if (path === '/skills') return Response.json({ skills: [{ name: skill, files: 1, editedAt: null, editedBy: null }] });
        if (path === '/content/' + hash) return new Response(text);
        return new Response(null, { status: 404 });
      },
    });
    const connection = await worker.connect();
    const config = {
      ...turnConfig(home), jevModel,
      subscriptions: ['.claude-private', '.claude-saved', '.claude-stale'].map(account => ({ provider: 'claude' as const, model, account })),
    };
    const writes: string[] = [];
    const observations = new Map<string, number>();
    const writers = refinementWriters({
      subscriptions: config.subscriptions,
      home, scratch: home, claudeCommand: undefined,
      open: ({ setting, tool }) => ({
        provider: setting.provider, model: setting.model, tool, acpAgent: () => Option.none(),
        async available(read) {
          if (!read) return { available: true, windows: [{ window: 'weekly', remainingPercent: 87 }] };
          observations.set(tool, read.observedAt);
          return accountAvailability({
            model, now: read.observedAt,
            account: {
              identity: { id: setting.account, email: 'private@example.org', plan: 'max' },
              limits: {
                state: 'reading', source: tool === 'Claude-2' ? 'saved' : 'account',
                asOf: tool === 'Claude-3' ? started : read.observedAt,
                windows: [
                  { name: 'weekly', minutes: 10080, usedPercent: 100, resetsAt: null },
                  { name: 'private@example.org', minutes: null, usedPercent: 10, resetsAt: null },
                ],
              },
            },
          });
        },
        *write() {
          writes.push(tool);
          // Let the pinned worker issue its first heartbeat while the writer is still busy.
          if (writes.length === 1) jest.advanceTimersByTime(leaseMs / 3);
          yield* Effect.promise(() => received.promise);
          return {
            text: 'Your weekly usage is 13%.',
            spend: { model, inputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 2, costUsd: 0.01 },
          };
        },
      }),
    });
    const models = refinementModels(config, writers);
    jest.useFakeTimers({ now: started });
    const turn = await worker.workOnce({
      ...connection, config, modelOffers: models.modelOffers,
      usage: { signal: stop.signal, *enabled() { return true; }, observeOffers: models.observeOffers },
      writer: managedWriter({ writers, runsOn: models.writer, now: () => Date.now() / 1000, onWithheldFailure: () => {} }),
      filesForRun: claimedRun => {
        expect(claimedRun).toBe(run);
        return {
          async read({ ref }) { return new TextEncoder().encode(Option.getOrThrow(Option.fromUndefinedOr(files.get(ref)))); },
          async write({ name, bytes }) {
            files.set(name, new TextDecoder().decode(bytes));
            return { name, ref: name };
          },
        };
      },
    });
    expect(calls[1]?.args['steps']).toContainEqual({ workflow, step });
    expect(calls[1]?.args['modelOffers']).toContainEqual({
      ...modelChoice, workflow, available: true, windows: [{ window: 'weekly', remainingPercent: 87 }],
    });
    if (step === 'draft') {
      expect(Option.getOrThrow(turn.maybeStep)).toEqual({
        workflow, run, step, maybeItem: Option.some(item),
        end: { _tag: 'Failed', reason: 'the organization and worker do not agree on a bound inference resource for this step' },
      });
      expect(writes).toEqual([]);
      expect(calls.map(call => call.path)).toEqual(['workers:budgets', 'workers:take', 'workers:fail']);
      return;
    }
    expect(Option.getOrThrow(turn.maybeStep)).toEqual({
      workflow, run, step, maybeItem: Option.some(item), end: { _tag: 'Completed', endState: 'written' },
    });
    const requests = 2 * refinement.SAMPLES;
    expect(writes).toEqual(Array.from({ length: requests }, () => modelChoice.connector));
    expect(calls.map(call => call.path)).toEqual(['workers:budgets', 'workers:take', 'workers:heartbeat', 'workers:take', 'workers:complete']);
    expect(calls[2]?.args).toEqual({ workflow, run, leaseMs });
    const observedAt = started + leaseMs / 3;
    expect(Object.fromEntries(observations)).toEqual({ 'Claude-1': observedAt, 'Claude-2': observedAt, 'Claude-3': observedAt });
    expect(calls[3]).toEqual({
      organization: 'fixture-org', kind: 'mutation', path: 'workers:take',
      args: {
        steps: [], leaseMs, modelGroups: true, packageVersions: { [workflow]: refinementVersion },
        reportOnly: { workflow, run, observedAt },
        modelOffers: [
          { ...modelChoice, workflow, available: false, plan: 'Claude Max', windows: [{ window: 'weekly', remainingPercent: 0 }] },
        ],
      },
    });
    expect(calls[4]?.args).toMatchObject({
      workflow, run, endState: 'written',
      measurements: { spend: { requests, fresh: 3 * requests, cacheRead: requests, cacheWrite: 0, output: 2 * requests, costUsd: 0.01 * requests } },
    });
    expect(seen.map(entry => entry['_tag'])).toEqual(['GetSession', ...calls.map(() => 'ProxyOrganizationWorkerFunction')]);
  } finally {
    jest.useRealTimers();
    clearTimeout(deadline);
    stop.abort();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === 'win32')('an unsupported worker turn reports how to upgrade jive-daemon and stops at the proxy', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { seen, server } = await startProxyingDaemon(jive, () => ({ unreadable: true }));
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', serviceBackoff: new ServiceBackoff(), signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const failure = await worker.workOnce({
      deployment: connection.deployment,
      request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home), *modelOffers() { return []; },
      writer: unusedWriter,
    }).then(() => 'the turn succeeded', describeManagedFailure);
    expect(failure).toContain('jive-daemon could not read the worker function proxy request');
    expect(failure).toContain('run `jive upgrade`');
    // The runtime retries a failed claim. Every attempt must stay on the daemon socket.
    expect(seen[0]?.['_tag']).toBe('GetSession');
    expect(seen[1]?.['path']).toBe('workers:budgets');
    expect(seen[2]?.['path']).toBe('workers:take');
    for (const request of seen.slice(1)) expect(request['_tag']).toBe('ProxyOrganizationWorkerFunction');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(process.platform === 'win32')('a signed-out machine takes no step, since it has no ID to work under', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  let proxied = 0;
  const { server } = await startProxyingDaemon(jive, () => {
    proxied += 1;
    throw new Error('a signed-out machine reached the proxy');
  });
  try {
    const worker = managedDaemon({ home, machineId: () => undefined, serviceBackoff: new ServiceBackoff(), signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const failure = await worker.workOnce({
      deployment: connection.deployment,
      request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home), *modelOffers() { return []; },
      writer: unusedWriter,
    }).then(() => 'the turn succeeded', (error: Error) => error.message);
    expect(failure).toBe('this machine is not signed in to skill-sync, so it has no ID to work under');
    expect(proxied).toBe(0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('while the Skill Sync service refuses requests the worker loop takes no step and says once until when, and its first turn after the wait asks for one', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  let clock = Date.parse('2026-12-28T12:00:00Z');
  const serviceBackoff = new ServiceBackoff(() => clock);
  // The service's first refusal holds every request for 30 s, until 12:00:30.
  serviceBackoff.refused({ retryAfter: null });
  const stop = new AbortController();
  const calls: string[] = [];
  const { server } = await startProxyingDaemon(jive, ({ path }) => {
    calls.push(path);
    if (path === 'workers:take') stop.abort();
    return {
      status: 200,
      bodyJson: JSON.stringify({ status: 'success', value: path === 'workers:budgets' ? [] : null, logLines: [] }),
    };
  });
  const logged: string[] = [];
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', serviceBackoff, signal: stop.signal, skillSync: noSkillSyncService });
    await runManagedWorker({
      signal: stop.signal,
      // Each wait between turns moves the daemon's clock 20 s, so the second ends the refusal's wait.
      wait: async () => { calls.push('wait'); clock += 20_000; },
      connect: async () => {
        const connection = await worker.connect();
        return {
          sendFeedback: async () => { throw new Error('the fixture queues no feedback'); },
          workOnce: async () => Option.isSome((await worker.workOnce({
            deployment: connection.deployment, request: connection.request,
            filesForRun: () => { throw new Error('the fixture has no claimed run'); },
            config: turnConfig(home), *modelOffers() { return []; }, writer: unusedWriter,
          })).maybeStep),
        };
      },
      deliverNext: async () => false,
      onUnavailable: () => {},
      onFailing: ({ operation, cause }) => { logged.push(`${operation} failing: ${cause}`); },
      onRecovered: ({ operation, lastFailure }) => { logged.push(`${operation} recovered after: ${lastFailure}`); },
    });
    // Two turns inside the wait send nothing to the organization; the first after it asks for a step.
    expect(calls).toEqual(['wait', 'wait', 'workers:budgets', 'workers:take']);
    const held = "the Skill Sync service is refusing this machine's requests, so it takes nothing until 2026-12-28T12:00:30.000Z, when the wait after its last refusal ends";
    expect(logged).toEqual([`work failing: ${held}`, `work recovered after: ${held}`]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});

// The platform retries a failed take for about 5 seconds before the turn fails, hence the longer timeout.
test.skipIf(process.platform === 'win32')("a deployment's raw error page reaches the log as its path and status, never quoted", async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { server } = await startProxyingDaemon(jive, () => ({
    status: 502,
    bodyJson: '<html>upstream proxy page</html>',
  }));
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', serviceBackoff: new ServiceBackoff(), signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const failure = await worker.workOnce({
      deployment: connection.deployment,
      request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home), *modelOffers() { return []; },
      writer: unusedWriter,
    }).then(() => 'the turn succeeded', describeManagedFailure);
    expect(failure).toBe('PlatformCallFailed: call=take; cause: the managed deployment answered /api/mutation with HTTP 502, not JSON');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

// A production deployment's every error message is "Server Error"; the organization's reason is in the error's data.
test.skipIf(process.platform === 'win32')("the organization's refusal of a take reaches the log with its tag and message", async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { server } = await startProxyingDaemon(jive, ({ path }) => {
    if (path === 'workers:budgets') return { status: 200, bodyJson: JSON.stringify({ status: 'success', value: [], logLines: [] }) };
    return {
      status: 560,
      bodyJson: JSON.stringify({
        status: 'error', errorMessage: '[Request ID: fixture] Server Error',
        errorData: { tag: 'WorkflowNotRegistered', message: 'workflow fixture is not installed in this organization' }, logLines: [],
      }),
    };
  });
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', serviceBackoff: new ServiceBackoff(), signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const failure = await worker.workOnce({
      deployment: connection.deployment,
      request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home), *modelOffers() { return []; },
      writer: unusedWriter,
    }).then(() => 'the turn succeeded', describeManagedFailure);
    expect(failure).toBe('PlatformCallFailed: call=take; cause: [Request ID: fixture] Server Error (WorkflowNotRegistered: workflow fixture is not installed in this organization)');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

/** The settings file a started runner reads its order of subscriptions from: Claude on the fixture's account. */
const settingsIn = (home: string) => {
  mkdirSync(join(home, '.jive'), { recursive: true });
  writeFileSync(join(home, '.jive', 'skill-sync.json'), JSON.stringify({ inferenceSubscriptions: [{ provider: 'claude', account: '.claude', model: 'claude-opus-5-5' }] }));
};

test('a fresh skill copy advertises and enforces the feedback slug pattern and starts legacy intake without a managed proxy', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-fresh-'));
  const skill = join(home, '.claude', 'skills', 'autonomous-skill-refinement');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'Fixture skill');
  settingsIn(home);
  const service = JSON.stringify(join(import.meta.dir, 'service.ts'));
  const child = Bun.spawn([process.execPath, '-e', [
    "import { strict as assert } from 'node:assert';",
    'import { startSkillRefinement } from ' + service + ';',
    'await startSkillRefinement({',
    "  home: process.env.HOME, settingsFile: process.env.HOME + '/.jive/skill-sync.json', claudeCommand: 'unused', syncedSkills: async () => [],",
    "  managed: { signal: new AbortController().signal, awaitAnswer: async () => ({ _tag: 'Failed', reason: 'no proxy' }), renewReport: async () => { throw new Error('no proxy'); },",
    "    connect: async () => { throw new Error('no proxy'); },",
    "    workOnce: async () => { throw new Error('no connection'); } },",
    '  onState: async state => {',
    "    if ('notRunning' in state) throw new Error(state.notRunning);",
    "    const feedback = state.workflows.events.find(event => event.event === 'feedback');",
    '    assert.ok(feedback);',
    '    const { slug } = (await feedback.schema()).properties;',
    "    assert.equal(slug.pattern, '^[a-z0-9]+(?:-[a-z0-9]+)*$');",
    '    assert.equal(slug.maxLength, 42);',
    "    const checkSlug = slug => feedback.validate({ slug, text: 'test feedback' });",
    "    checkSlug('a-1');",
    "    checkSlug('a'.repeat(42));",
    "    for (const invalid of ['a--1', 'a-', 'A', 'é', 'a'.repeat(43)]) {",
    "      assert.throws(() => checkSlug(invalid), /Invalid request arguments/);",
    '    }',
    "    await state.addFeedback({ slug: 'fixture', text: 'test feedback' });",
    '    process.exit(0);',
    '  },',
    '});',
  ].join('\n')], {
    env: { HOME: home },
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', signal: AbortSignal.timeout(4_000),
  });
  try {
    const error = await new Response(child.stderr).text();
    // The daemon's log gets the failed connect once, with its cause and what the worker does next.
    expect({ code: await child.exited, error }).toEqual({
      code: 0,
      error: '[skill refinement] the managed worker could not connect: no proxy; it tries again in 5 seconds; this failure is logged again only when its reason changes or the worker recovers\n',
    });
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test("each managed turn that takes a step logs one line with its step, run, item and end, the writer's own words stay in this machine's log, and no credential reaches it", async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-turn-'));
  const skill = join(home, '.claude', 'skills', 'autonomous-skill-refinement');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'Fixture skill');
  settingsIn(home);
  // Signed in with room left, and every call fails in words naming an account and a folder, which the task never gets.
  const claude = join(home, 'claude');
  writeFileSync(claude, [
    '#!/bin/sh',
    `if [ "$1" = auth ]; then printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org","orgId":"org-fixture","subscriptionType":"max"}'; exit 0; fi`,
    `if [ "$2" = /usage ]; then printf '%s\\n' 'Current session: 2% used'; exit 0; fi`,
    'cat > /dev/null',
    `printf '%s\\n' '{"is_error":true,"result":"the account fixture@example.org has no access to /home/fixture/.claude-work","total_cost_usd":0,"usage":{"input_tokens":3,"cache_creation_input_tokens":4,"cache_read_input_tokens":5,"output_tokens":6}}'`,
  ].join('\n'));
  chmodSync(claude, 0o700);
  const service = JSON.stringify(join(import.meta.dir, 'service.ts'));
  const child = Bun.spawn([process.execPath, '-e', [
    "import { Option } from 'effect';",
    'import { startSkillRefinement } from ' + service + ';',
    "const step = (input) => Option.some({ workflow: 'skillRefinement', step: 'draft', ...input });",
    'const turns = [',
    '  async () => ({ maybeStep: Option.none(), maybeInstalledTask: Option.none() }),',
    "  async () => ({ maybeStep: step({ run: 'run-1', maybeItem: Option.some('item-1'), end: { _tag: 'Completed', endState: 'drafted' } }), maybeInstalledTask: Option.none() }),",
    "  async () => ({ maybeStep: step({ run: 'run-2', maybeItem: Option.some('item-2'), end: { _tag: 'Completed', endState: 'installed' } }), maybeInstalledTask: Option.some('task-1') }),",
    // As the bundled runtime's steps do: the writer fails, the task records only that, and the run fails.
    '  async ({ writer }) => {',
    "    const written = await writer.write({ system: 'the rules', prompt: 'the request' });",
    "    return { maybeStep: Option.some({ workflow: 'skillRefinement', step: 'requeueDue', run: 'run-3', maybeItem: Option.none(), end: { _tag: 'Failed', reason: 'WriterError: ' + written.failed } }), maybeInstalledTask: Option.none() };",
    '  },',
    "  async () => ({ maybeStep: step({ run: 'run-4', maybeItem: Option.some('item-4'), end: { _tag: 'Unreported' } }), maybeInstalledTask: Option.none() }),",
    '];',
    'await startSkillRefinement({',
    "  home: process.env.HOME, settingsFile: process.env.HOME + '/.jive/skill-sync.json', claudeCommand: " + JSON.stringify(claude) + ', syncedSkills: async () => [],',
    '  managed: { signal: new AbortController().signal,',
    // Every wait ends at once with a new task, so the turns follow one another as they did before the live wait.
    "    awaitAnswer: (() => { let next = 0; return async () => ({ _tag: 'Answer', valueJson: JSON.stringify([{ workflow: 'skillRefinement', step: 'draft', heads: ['f' + next++] }]) }); })(),",
    "    renewReport: async () => { throw new Error('the fixture renews no report'); },",
    "    connect: async () => ({ deployment: new URL('https://jive-daemon-proxy.invalid/?token=deployment-secret'), request: fetch, sendHttp: async () => new Response('{}') }),",
    '    workOnce: async (input) => {',
    '      const turn = turns.shift();',
    '      if (turn === undefined) process.exit(0);',
    '      return await turn(input);',
    '    } },',
    "  onState: state => { if ('notRunning' in state) throw new Error(state.notRunning); },",
    '});',
  ].join('\n')], {
    env: { HOME: home, PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
  });
  try {
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, error: error.split('\n').filter((line) => line.includes('the managed worker')) }).toEqual({ code: 0, error: [] });
    // The idle turn logs nothing.
    expect(output.split('\n').filter((line) => line.includes('the managed worker'))).toEqual([
      '[skill refinement] the managed worker took step draft of skillRefinement run run-1 for feedback item item-1: it ended drafted',
      '[skill refinement] the managed worker took step draft of skillRefinement run run-2 for feedback item item-2: it ended installed; it installed task task-1',
      "[skill refinement] the managed worker took step requeueDue of skillRefinement run run-3: it failed: WriterError: the writer failed to write; the writer failed, in its own words, which only this machine's log keeps: claude failed: the account fixture@example.org has no access to /home/fixture/.claude-work",
      "[skill refinement] the managed worker took step draft of skillRefinement run run-4 for feedback item item-4: neither its end nor its failure reached the organization, which gives the step out again once the run's lease ends",
    ]);
    for (const secret of ['deployment-secret', 'token=', 'jive-daemon-proxy.invalid']) {
      expect(output + error).not.toContain(secret);
    }
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("the managed worker's runner gets the machine's order of subscriptions, and its calls follow it", async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-order-'));
  const skill = join(home, '.claude', 'skills', 'autonomous-skill-refinement');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'Fixture skill');
  mkdirSync(join(home, '.jive'), { recursive: true });
  writeFileSync(join(home, '.jive', 'skill-sync.json'), JSON.stringify({ inferenceSubscriptions: [
    { provider: 'claude', account: '.claude-first', model: 'claude-opus-5-5' },
    { provider: 'claude', account: '.claude', model: 'claude-opus-5-5' },
  ] }));
  // Both accounts signed in with room left; the first refuses every call for a usage limit, as a used-up account answers,
  // with a reset half a year off in Claude's words, so the clock never reaches it while the test runs.
  // Each call is logged as the account it ran on (its CLAUDE_CONFIG_DIR, none for the default account) and its request.
  const reset = new Date(Date.now() + 182 * 24 * 60 * 60 * 1000);
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][reset.getUTCMonth()];
  const claude = join(home, 'claude');
  writeFileSync(claude, [
    '#!/bin/sh',
    `if [ "$1" = auth ]; then printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org","orgId":"org-fixture","subscriptionType":"max"}'; exit 0; fi`,
    `if [ "$2" = /usage ]; then printf '%s\\n' 'Current session: 2% used'; exit 0; fi`,
    'account=${CLAUDE_CONFIG_DIR:-.claude}; account=${account##*/}',
    `printf '%s %s\\n' "$account" "$(cat)" >> "$HOME/calls"`,
    'usage=\'"usage":{"input_tokens":3,"cache_creation_input_tokens":4,"cache_read_input_tokens":5,"output_tokens":6}\'',
    `if [ "$account" = .claude-first ]; then printf '%s\\n' '{"is_error":true,"result":"You hit your weekly limit · resets ${month} ${reset.getUTCDate()}, 6am (UTC)","total_cost_usd":0,'"$usage"'}'; exit 0; fi`,
    `printf '%s\\n' '{"is_error":false,"result":"answered on .claude","total_cost_usd":0.01,'"$usage"'}'`,
  ].join('\n'));
  chmodSync(claude, 0o700);
  const service = JSON.stringify(join(import.meta.dir, 'service.ts'));
  const child = Bun.spawn([process.execPath, '-e', [
    'import { startSkillRefinement } from ' + service + ';',
    'await startSkillRefinement({',
    "  home: process.env.HOME, settingsFile: process.env.HOME + '/.jive/skill-sync.json', claudeCommand: " + JSON.stringify(claude) + ', syncedSkills: async () => [],',
    '  managed: { signal: new AbortController().signal,',
    // Every wait ends at once with a new task, so the turns follow one another as they did before the live wait.
    "    awaitAnswer: (() => { let next = 0; return async () => ({ _tag: 'Answer', valueJson: JSON.stringify([{ workflow: 'skillRefinement', step: 'draft', heads: ['f' + next++] }]) }); })(),",
    "    renewReport: async () => { throw new Error('the fixture renews no report'); },",
    "    connect: async () => ({ deployment: new URL('https://jive-daemon-proxy.invalid/'), request: fetch, sendHttp: async () => new Response('{}') }),",
    // As the bundled runner's steps call the writer they are handed: twice, the second while the first account's limit holds.
    '    workOnce: async ({ writer }) => {',
    "      const first = await writer.write({ system: 'the rules', prompt: 'first' });",
    "      const second = await writer.write({ system: 'the rules', prompt: 'second' });",
    '      console.log(JSON.stringify({ runsOn: writer.runsOn, first, second }));',
    '      process.exit(0);',
    '    } },',
    "  onState: state => { if ('notRunning' in state) throw new Error(state.notRunning); },",
    '});',
  ].join('\n')], {
    env: { HOME: home, PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
  });
  try {
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const reported = output.split('\n').find((line) => line.startsWith('{"runsOn"'));
    if (code !== 0 || reported === undefined) throw new Error(`the runner reported no turn (exit ${code}): ${error}`);
    const turn: unknown = JSON.parse(reported);
    const answer = { written: { text: 'answered on .claude', spend: {
      model: 'Claude-2 (claude-opus-5-5)', inputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 4, outputTokens: 6, costUsd: 0.01,
    }, maybeUsage: { _id: 'Option', _tag: 'None' } } };
    expect(turn).toEqual({ runsOn: 'Claude-1 (claude-opus-5-5), Claude-2 (claude-opus-5-5)', first: answer, second: answer });
    // The first account was asked first, and once: its refusal's reset keeps it skipped until then.
    const calls = readFileSync(join(home, 'calls'), 'utf8').split('\n').filter((line) => / (first|second)$/.test(line));
    expect(calls).toEqual(['.claude-first first', '.claude first', '.claude second']);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test.each([
  { version: '0.7.0', unsupported: 'packageVersions' },
  { version: '0.8.0', unsupported: 'modelGroups' },
])('a $version server rejecting grouped claims never receives a downgraded retry', async ({ unsupported }) => {
  const offers: unknown[] = [];
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-old-deployment-'));
  try {
    const refusal = await runManagedTurn({
      deployment: new URL('https://fixture.convex.cloud'), worker: 'new-worker', token: async () => '',
      cacheRoot: home, skillSync: noSkillSyncService, writer: unusedWriter,
      *modelOffers() { return []; },
      jev: { apiKey: () => '', model: 'fixture-jev', maybeConnector: Option.none() },
      filesForRun: () => { throw new Error('an incompatible worker must never claim a run'); },
      request: (async (...[, init]: Parameters<typeof fetch>) => {
        const body = JSON.parse(String(init?.body));
        if (body.path === 'workers:budgets') return Response.json({ status: 'success', value: [], logLines: [] });
        offers.push(body.args[0]);
        return Response.json({
          status: 'error', errorMessage: 'ArgumentValidationError: Object contains extra field ' + unsupported, logLines: [],
        }, { status: 560 });
      }) as typeof fetch,
    }).then(() => 'unexpected success', describeManagedFailure);
    expect(refusal).toContain('ArgumentValidationError');
    expect(offers.length).toBeGreaterThan(0);
    for (const claim of offers) expect(claim).toMatchObject({
      packageVersions: { skillRefinement: refinementVersion }, modelGroups: true,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(process.platform === 'win32')('a waiting machine watches the steps its take asks for, and renews the model report its take sends', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-wait-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const asked: Array<WorkerCall> = [];
  const { seen, server } = await startProxyingDaemon(jive, (call) => {
    asked.push(call);
    const value = call.path === 'workers:budgets' ? [{ workflow: skillRefinement.name, budgets: { agents: 1, cpu: 1 } }]
      : call.path === 'workers:reportModels' ? { renewInMs: 120_000 } : null;
    return { status: 200, bodyJson: JSON.stringify({ status: 'success', value, logLines: [] }) };
  });
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', serviceBackoff: new ServiceBackoff(), signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const config = turnConfig(home);
    const writers = refinementWriters({
      subscriptions: config.subscriptions, home, scratch: home, claudeCommand: undefined,
      open: ({ setting, tool }) => ({
        provider: setting.provider, model: setting.model, tool, acpAgent: () => Option.none(),
        async available() { return { available: true, planCode: 'max', windows: [{ window: 'Weekly', remainingPercent: 40, resetsAt: 1_900_000_000_000 }] }; },
        *write() { throw new Error('the fixture writes nothing'); },
      }),
    });
    const models = refinementModels(config, writers);
    await worker.workOnce({
      deployment: connection.deployment, request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config, modelOffers: models.modelOffers, writer: unusedWriter,
    });
    const take = asked.find(call => call.path === 'workers:take');
    expect(take).toBeDefined();
    // Renewed while it waits, the report is the one the take sent: the same versions and offers.
    expect(await worker.renewReport(models.modelOffers)).toEqual(Option.some(120_000));
    expect(asked.find(call => call.path === 'workers:reportModels')?.args).toEqual({
      packageVersions: take?.args['packageVersions'], modelOffers: take?.args['modelOffers'],
    });
    // This fake jive-daemon holds no live wait, as one older than 0.48.0 doesn't: the worker then asks on a timer.
    expect(await worker.awaitAnswer({ maybeSkipJson: Option.none(), waitSeconds: 600, signal: new AbortController().signal }))
      .toEqual({ _tag: 'Unsupported', reason: 'the live wait was refused: unexpected AwaitOrganizationWorkerQuery' });
    const wait = seen.find(request => request['_tag'] === 'AwaitOrganizationWorkerQuery');
    expect(wait).toMatchObject({ organization: 'jive-sh', path: 'workers:waiting', waitSeconds: 600 });
    expect(JSON.parse(String(wait?.['argsJson']))).toEqual({ steps: take?.args['steps'] });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});
