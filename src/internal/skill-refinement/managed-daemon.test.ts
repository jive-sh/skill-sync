import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { managedDaemon } from './managed-daemon';
import { describeManagedFailure } from './managed-worker-loop';

/** A jive-daemon on `jive`'s socket that grants every worker token request; `grants` holds each request. */
const startGrantingDaemon = async (jive: string) => {
  const grants: unknown[] = [];
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const { requestId, request } = JSON.parse(line);
      grants.push(request);
      socket.end(JSON.stringify({ requestId, response: {
        _tag: 'WorkerToken', organization: 'jive-sh', purpose: 'work',
        deployment: 'https://fixture.convex.cloud', token: 'fixture.work.' + grants.length,
        expiresAt: Date.now() + 60_000,
      } }) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(jive, 'jive-daemon.sock'), resolve);
  });
  return { grants, server };
};

/** These turns claim no run, so no step reads or installs a skill through skill-sync's service. */
const noSkillSyncService = async (): Promise<Response> => { throw new Error('the fixture has no skill-sync service'); };

const turnConfig = (home: string) => ({
  folders: { local: home, skills: home }, typesafeApiKey: () => '',
  jevModel: 'fixture-jev', writerModel: 'fixture-claude', claudeConfigDir: home,
  subscriptions: [{ provider: 'claude' as const, account: home, model: 'fixture-claude' }],
  opusJudgeGrades: [], opusActionJudgeGrades: [], intakes: [],
});

test.skipIf(process.platform === 'win32')('the daemon loads the packaged workflow and takes a turn with a fresh Jive grant', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { grants, server } = await startGrantingDaemon(jive);
  const requests: unknown[] = [];
  const offered: string[] = [];
  const rpc = spyOn(globalThis, 'fetch').mockImplementation((async (...[url, init]: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(init?.body));
    requests.push({
      url: String(url), rpc: body.path, authorization: new Headers(init?.headers).get('authorization'),
    });
    if (body.path === 'workers:take') offered.push(...body.args[0].steps.map((step: { workflow: string }) => step.workflow));
    return Response.json({ status: 'success', value: body.path === 'workers:budgets' ? [] : null, logLines: [] });
  }) as typeof fetch);
  try {
    const worker = managedDaemon({ home, machine: 'fixture-machine', signal: new AbortController().signal, skillSync: noSkillSyncService });
    const grant = await worker.connect();
    const result = await worker.workOnce({
      deployment: grant.deployment,
      token: grant.workToken,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home),
      live: { claudeCommand: 'unused', syncedSkills: async () => [], syncedNames: () => null, addToSynced: async () => {} },
    });
    expect(result).toEqual({ worked: false, installedTask: undefined });
    expect(requests).toEqual([
      { url: 'https://fixture.convex.cloud/api/query', rpc: 'workers:budgets', authorization: 'Bearer fixture.work.2' },
      { url: 'https://fixture.convex.cloud/api/mutation', rpc: 'workers:take', authorization: 'Bearer fixture.work.3' },
    ]);
    // The jive-sh organization installs only skillRefinement since its 0.12.0; a step of any other workflow, as the
    // bundled worker's skillRefinementRetries was, made every take fail.
    expect(offered.length).toBeGreaterThan(0);
    expect(new Set(offered)).toEqual(new Set(['skillRefinement']));
    expect(grants).toEqual(Array.from({ length: 3 }, () => ({
      _tag: 'GetWorkerToken', organization: 'jive-sh', purpose: 'work',
    })));
  } finally {
    rpc.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmdirSync(jive);
    rmdirSync(home);
  }
});

// The platform retries a failed take for about 5 seconds before the turn fails, hence the longer timeout.
test.skipIf(process.platform === 'win32')("a deployment's raw error page reaches the log as its path and status, never quoted", async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { server } = await startGrantingDaemon(jive);
  const rpc = spyOn(globalThis, 'fetch').mockImplementation((async (..._request: Parameters<typeof fetch>) =>
    new Response('<html>upstream proxy page fixture.work.1</html>', { status: 502 })) as typeof fetch);
  try {
    const worker = managedDaemon({ home, machine: 'fixture-machine', signal: new AbortController().signal, skillSync: noSkillSyncService });
    const grant = await worker.connect();
    const failure = await worker.workOnce({
      deployment: grant.deployment,
      token: grant.workToken,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home),
      live: { claudeCommand: 'unused', syncedSkills: async () => [], syncedNames: () => null, addToSynced: async () => {} },
    }).then(() => 'the turn succeeded', describeManagedFailure);
    expect(failure).toBe('PlatformCallFailed: call=take; cause: the managed deployment answered /api/mutation with HTTP 502, not JSON');
  } finally {
    rpc.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

// A production deployment's every error message is "Server Error"; the organization's reason is in the error's data.
test.skipIf(process.platform === 'win32')("the organization's refusal of a take reaches the log with its tag and message", async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { server } = await startGrantingDaemon(jive);
  const rpc = spyOn(globalThis, 'fetch').mockImplementation((async (...[, init]: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(init?.body));
    if (body.path === 'workers:budgets') return Response.json({ status: 'success', value: [], logLines: [] });
    return Response.json({
      status: 'error', errorMessage: '[Request ID: fixture] Server Error',
      errorData: { tag: 'WorkflowNotRegistered', message: 'workflow fixture is not installed in this organization' }, logLines: [],
    }, { status: 560 });
  }) as typeof fetch);
  try {
    const worker = managedDaemon({ home, machine: 'fixture-machine', signal: new AbortController().signal, skillSync: noSkillSyncService });
    const grant = await worker.connect();
    const failure = await worker.workOnce({
      deployment: grant.deployment,
      token: grant.workToken,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home),
      live: { claudeCommand: 'unused', syncedSkills: async () => [], syncedNames: () => null, addToSynced: async () => {} },
    }).then(() => 'the turn succeeded', describeManagedFailure);
    expect(failure).toBe('PlatformCallFailed: call=take; cause: [Request ID: fixture] Server Error (WorkflowNotRegistered: workflow fixture is not installed in this organization)');
  } finally {
    rpc.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

/** The settings file a started runner reads its order of subscriptions from: Claude on the fixture's account. */
const settingsIn = (home: string) => {
  mkdirSync(join(home, '.jive'), { recursive: true });
  writeFileSync(join(home, '.jive', 'skill-sync.json'), JSON.stringify({ inferenceSubscriptions: [{ provider: 'claude', account: '.claude', model: 'fixture-claude' }] }));
};

test('a fresh skill copy starts its legacy intake when managed grants are unavailable', async () => {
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
    "  managed: { signal: new AbortController().signal, connect: async () => { throw new Error('no grant'); },",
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
      error: '[skill refinement] the managed worker could not connect: no grant; it tries again in 5 seconds; this failure is logged again only when its reason changes or the worker recovers\n',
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
    "    connect: async () => ({ deployment: new URL('https://fixture.convex.cloud/'), site: new URL('https://fixture.convex.site'),",
    "      workToken: async () => 'fixture', intakeToken: async () => 'fixture' }),",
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
