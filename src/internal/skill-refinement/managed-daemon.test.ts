import { expect, spyOn, test } from 'bun:test';
import { Option } from 'effect';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { refinementVersion, runManagedTurn, skillRefinement } from 'skill-sync-managed-runtime';
import { refinementModels, refinementWriters } from './model-bindings';
import { managedDaemon } from './managed-daemon';
import { describeManagedFailure, runManagedWorker } from './managed-worker-loop';
import { ServiceBackoff } from '../service-backoff';

/** A fake jive-daemon on `jive`'s socket handling `GetSession` and `ProxyOrganizationWorkerFunction`. */
const startProxyingDaemon = async (
  jive: string,
  handleFunction: (req: { readonly organization: string; readonly kind: string; readonly path: string; readonly args: Record<string, unknown> }) => { readonly status: number; readonly bodyJson: string },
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
        });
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

/** These turns claim no run, so no step reads or installs a skill through skill-sync's service. */
const noSkillSyncService = async (): Promise<Response> => { throw new Error('the fixture has no skill-sync service'); };

const turnConfig = (home: string) => ({
  folders: { local: home, skills: home }, typesafeApiKey: () => '',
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
      ...turnConfig(home), jevModel: 'jev-latest', typesafeApiKey: () => 'private-fixture',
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
      { workflow: 'skillRefinement', resource: 'jev', model: 'jev-latest', connector: 'TypeSafe', available: true, windows: [] },
    ]]);
    expect(new Set(offered.map(step => step.workflow))).toEqual(new Set(['skillRefinement']));
    expect(seen.map((entry) => entry['_tag'])).toEqual([
      'GetSession',
      'ProxyOrganizationWorkerFunction',
      'ProxyOrganizationWorkerFunction',
    ]);
    expect(seen.some((entry) => entry['_tag'] === 'GetWorkerToken')).toBe(false);
    // The platform shows this label as "run by <label>", so it is the machine's ID and never its key.
    expect(labels).toEqual(['fixture-machine']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmdirSync(jive);
    rmdirSync(home);
  }
});

test.skipIf(process.platform === 'win32')('against a pre-0.42.0 jive-daemon, managedDaemon automatically falls back to GetWorkerToken for a full worker turn', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-fallback-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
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
        socket.end(JSON.stringify({
          requestId: '',
          response: { _tag: 'Failed', message: 'the daemon could not read that request' },
        }) + '\n');
        return;
      }
      if (request._tag === 'GetWorkerToken') {
        socket.end(JSON.stringify({
          requestId,
          response: {
            _tag: 'WorkerToken',
            organization: request.organization,
            purpose: request.purpose,
            deployment: 'https://fixture.convex.cloud',
            token: 'legacy.worker.token',
            expiresAt: Date.now() + 120_000,
          },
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
  const directCalls: Array<{ readonly url: string; readonly path: string; readonly auth: string | null }> = [];
  const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { readonly path?: string };
    directCalls.push({ url, path: String(parsed.path ?? ''), auth: headers.get('authorization') });
    const value = parsed.path === 'workers:budgets'
      ? [{ workflow: skillRefinement.name, budgets: skillRefinement.graph.budgets }]
      : null;
    return Response.json({ status: 'success', value, logLines: [] });
  }) as typeof fetch);
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', serviceBackoff: new ServiceBackoff(), signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const result = await worker.workOnce({
      deployment: connection.deployment,
      request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home),
      *modelOffers() { return []; },
      writer: unusedWriter,
    });
    expect(result).toEqual({ maybeStep: Option.none(), maybeInstalledTask: Option.none() });
    expect(directCalls).toEqual([
      { url: 'https://fixture.convex.cloud/api/query', path: 'workers:budgets', auth: 'Bearer legacy.worker.token' },
      { url: 'https://fixture.convex.cloud/api/mutation', path: 'workers:take', auth: 'Bearer legacy.worker.token' },
    ]);
    expect(seen.map((entry) => entry['_tag'])).toEqual([
      'GetSession',
      'ProxyOrganizationWorkerFunction',
      'GetWorkerToken',
      'ProxyOrganizationWorkerFunction',
      'GetWorkerToken',
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  } finally {
    fetchSpy.mockRestore();
    warnSpy.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});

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

test('a fresh skill copy starts its legacy intake when managed proxy is unavailable', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-fresh-'));
  const skill = join(home, '.claude', 'skills', 'autonomous-skill-refinement');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'Fixture skill');
  settingsIn(home);
  const service = JSON.stringify(join(import.meta.dir, 'service.ts'));
  const child = Bun.spawn([process.execPath, '-e', [
    'import { startSkillRefinement } from ' + service + ';',
    'await startSkillRefinement({',
    "  home: process.env.HOME, settingsFile: process.env.HOME + '/.jive/skill-sync.json', claudeCommand: 'unused', syncedSkills: async () => [],",
    "  managed: { signal: new AbortController().signal, connect: async () => { throw new Error('no proxy'); },",
    "    workOnce: async () => { throw new Error('no connection'); } },",
    '  onState: async state => {',
    "    if ('notRunning' in state) throw new Error(state.notRunning);",
    "    await state.addFeedback({ slug: 'fixture', text: 'test feedback' });",
    '    process.exit(0);',
    '  },',
    '});',
  ].join('\n')], {
    env: { HOME: home, TYPESAFE_API_KEY: '' },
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
    "    connect: async () => ({ deployment: new URL('https://jive-daemon-proxy.invalid/?token=deployment-secret'), request: fetch, sendHttp: async () => new Response('{}') }),",
    '    workOnce: async (input) => {',
    '      const turn = turns.shift();',
    '      if (turn === undefined) process.exit(0);',
    '      return await turn(input);',
    '    } },',
    "  onState: state => { if ('notRunning' in state) throw new Error(state.notRunning); },",
    '});',
  ].join('\n')], {
    env: { HOME: home, PATH: process.env['PATH'] ?? '/usr/bin:/bin', TYPESAFE_API_KEY: '' },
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
    env: { HOME: home, PATH: process.env['PATH'] ?? '/usr/bin:/bin', TYPESAFE_API_KEY: '' },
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
