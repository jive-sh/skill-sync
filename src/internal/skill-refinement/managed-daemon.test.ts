import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { refinementVersion, runManagedTurn } from 'skill-sync-managed-runtime';
import { refinementModels } from './model-bindings';
import { managedDaemon } from './managed-daemon';
import { describeManagedFailure } from './managed-worker-loop';

/** A fake jive-daemon on `jive`'s socket handling `GetSession` and `ProxyOrganizationWorkerFunction`. */
const startProxyingDaemon = async (
  jive: string,
  handleFunction: (req: { readonly kind: string; readonly path: string; readonly args: Record<string, unknown> }) => { readonly status: number; readonly bodyJson: string },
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
        const answer = handleFunction({ kind: request.kind, path: request.path, args: parsedArgs as Record<string, unknown> });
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
const unusedWriter = { runsOn: 'claude:.claude (fixture-claude)', write: async () => { throw new Error('the fixture claims no run'); } };

/** These turns claim no run, so no step reads or installs a skill through skill-sync's service. */
const noSkillSyncService = async (): Promise<Response> => { throw new Error('the fixture has no skill-sync service'); };

const turnConfig = (home: string) => ({
  folders: { local: home, skills: home }, typesafeApiKey: () => '',
  jevModel: 'fixture-jev',
  subscriptions: [{ provider: 'claude' as const, account: home, model: 'fixture-claude' }],
  opusJudgeGrades: [], opusActionJudgeGrades: [], intakes: [],
});

test.skipIf(process.platform === 'win32')('the daemon loads the packaged workflow and proxies worker RPCs through jive-daemon with zero worker tokens', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const proxiedCalls: Array<{ readonly kind: string; readonly path: string }> = [];
  const offered: string[] = [];
  const versions: unknown[] = [];
  const modelOffers: unknown[] = [];
  const labels: string[] = [];
  const { seen, server } = await startProxyingDaemon(jive, ({ kind, path, args }) => {
    proxiedCalls.push({ kind, path });
    if (path === 'workers:take') {
      offered.push(...(args['steps'] as Array<{ workflow: string }>).map((step) => step.workflow));
      versions.push(args['packageVersions']);
      modelOffers.push(args['modelOffers']);
      labels.push(String(args['worker']));
    }
    return {
      status: 200,
      bodyJson: JSON.stringify({ status: 'success', value: path === 'workers:budgets' ? [] : null, logLines: [] }),
    };
  });
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', signal: new AbortController().signal, skillSync: noSkillSyncService });
    const connection = await worker.connect();
    const config = { ...turnConfig(home), jevModel: 'jev-latest', typesafeApiKey: () => 'private-fixture' };
    const result = await worker.workOnce({
      deployment: connection.deployment,
      request: connection.request,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config, modelOffers: refinementModels(config).modelOffers,
      writer: unusedWriter,
    });
    expect(result).toEqual({ worked: false, installedTask: undefined });
    expect(proxiedCalls).toEqual([
      { kind: 'query', path: 'workers:budgets' },
      { kind: 'mutation', path: 'workers:take' },
    ]);
    expect(offered.length).toBeGreaterThan(0);
    expect(versions).toEqual([{ skillRefinement: refinementVersion }]);
    expect(modelOffers).toEqual([[
      { workflow: 'skillRefinement', resource: 'jev', model: 'jev-latest', connector: 'TypeSafe', available: true, windows: [] },
    ]]);
    expect(new Set(offered)).toEqual(new Set(['skillRefinement']));
    expect(seen.map((entry) => entry['_tag'])).toEqual([
      'GetSession',
      'ProxyOrganizationWorkerFunction',
      'ProxyOrganizationWorkerFunction',
    ]);
    expect(seen.some((entry) => entry['_tag'] === 'GetWorkerToken')).toBe(false);
    expect(labels).toEqual(['fixture-machine']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmdirSync(jive);
    rmdirSync(home);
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
    const worker = managedDaemon({ home, machineId: () => undefined, signal: new AbortController().signal, skillSync: noSkillSyncService });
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

test.skipIf(process.platform === 'win32')("a deployment's raw error page reaches the log as its path and status, never quoted", async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { server } = await startProxyingDaemon(jive, () => ({
    status: 502,
    bodyJson: '<html>upstream proxy page</html>',
  }));
  try {
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', signal: new AbortController().signal, skillSync: noSkillSyncService });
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
    const worker = managedDaemon({ home, machineId: () => 'fixture-machine', signal: new AbortController().signal, skillSync: noSkillSyncService });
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

test('a managed turn that takes a step says so in the log, and an idle turn says nothing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-turn-'));
  const skill = join(home, '.claude', 'skills', 'autonomous-skill-refinement');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'Fixture skill');
  settingsIn(home);
  const service = JSON.stringify(join(import.meta.dir, 'service.ts'));
  const child = Bun.spawn([process.execPath, '-e', [
    'import { startSkillRefinement } from ' + service + ';',
    "const turns = [{ worked: false }, { worked: true }, { worked: true, installedTask: 'task-1' }];",
    'await startSkillRefinement({',
    "  home: process.env.HOME, settingsFile: process.env.HOME + '/.jive/skill-sync.json', claudeCommand: 'unused', syncedSkills: async () => [],",
    '  managed: { signal: new AbortController().signal,',
    "    connect: async () => ({ deployment: new URL('https://jive-daemon-proxy.invalid/'), request: fetch, sendHttp: async () => new Response('{}') }),",
    '    workOnce: async () => {',
    '      const turn = turns.shift();',
    '      if (turn === undefined) process.exit(0);',
    '      return { worked: turn.worked, installedTask: turn.installedTask };',
    '    } },',
    "  onState: state => { if ('notRunning' in state) throw new Error(state.notRunning); },",
    '});',
  ].join('\n')], {
    env: { HOME: home, TYPESAFE_API_KEY: '' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
  });
  try {
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(output.split('\n').filter((line) => line.includes('the managed worker'))).toEqual([
      '[skill refinement] the managed worker took a step of managed work and reported it',
      '[skill refinement] the managed worker took a step of managed work and reported it; it installed task task-1',
    ]);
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
    } } };
    expect(turn).toEqual({ runsOn: 'Claude-1 (claude-opus-5-5), Claude-2 (claude-opus-5-5)', first: answer, second: answer });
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
      jev: { apiKey: () => '', model: 'fixture-jev' },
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
