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
        _tag: 'WorkerToken', organization: 'jive-sh', purpose: request.purpose,
        deployment: 'https://fixture.convex.cloud', token: 'fixture.work.' + grants.length,
        expiresAt: Date.now() + 60_000,
      } }) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(jive, 'jive-priv.sock'), resolve);
  });
  return { grants, server };
};

const turnConfig = (home: string) => ({
  folders: { local: home, skills: home }, typesafeApiKey: () => '',
  jevModel: 'fixture-jev', writerModel: 'fixture-claude', claudeConfigDir: home,
  opusJudgeGrades: [], opusActionJudgeGrades: [], intakes: [],
});

test.skipIf(process.platform === 'win32')('the daemon loads the packaged workflow and takes a turn with a fresh Jive grant', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
  const { grants, server } = await startGrantingDaemon(jive);
  const requests: unknown[] = [];
  const rpc = spyOn(globalThis, 'fetch').mockImplementation((async (...[url, init]: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(init?.body));
    requests.push({
      url: String(url), rpc: body.path, authorization: new Headers(init?.headers).get('authorization'),
    });
    return Response.json({ status: 'success', value: body.path === 'workers:budgets' ? [] : null, logLines: [] });
  }) as typeof fetch);
  try {
    const worker = managedDaemon({ home, machine: 'fixture-machine', signal: new AbortController().signal });
    const grant = await worker.connect();
    const result = await worker.workOnce({
      deployment: grant.deployment,
      token: grant.workToken,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home),
      live: { claudeCommand: 'unused', syncedSkills: async () => [], syncedNames: () => null },
    });
    expect(result).toEqual({ worked: false, installedTask: undefined });
    expect(requests).toEqual([
      { url: 'https://fixture.convex.cloud/api/query', rpc: 'workers:budgets', authorization: 'Bearer fixture.work.2' },
      { url: 'https://fixture.convex.cloud/api/mutation', rpc: 'workers:take', authorization: 'Bearer fixture.work.3' },
    ]);
    await expect(grant.intakeToken()).resolves.toBe("fixture.work.4");
    expect(grants.pop()).toEqual({ _tag: "GetWorkerToken", organization: "jive-sh", purpose: "intake" });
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
    const worker = managedDaemon({ home, machine: 'fixture-machine', signal: new AbortController().signal });
    const grant = await worker.connect();
    const failure = await worker.workOnce({
      deployment: grant.deployment,
      token: grant.workToken,
      filesForRun: () => { throw new Error('the fixture has no claimed run'); },
      config: turnConfig(home),
      live: { claudeCommand: 'unused', syncedSkills: async () => [], syncedNames: () => null },
    }).then(() => 'the turn succeeded', describeManagedFailure);
    expect(failure).toBe('PlatformCallFailed: call=take; cause: the managed deployment answered /api/mutation with HTTP 502, not JSON');
  } finally {
    rpc.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test('a fresh skill copy starts its legacy intake when managed grants are unavailable', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-fresh-'));
  const skill = join(home, '.claude', 'skills', 'autonomous-skill-refinement');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'Fixture skill');
  const service = JSON.stringify(join(import.meta.dir, 'service.ts'));
  const child = Bun.spawn([process.execPath, '-e', [
    'import { startSkillRefinement } from ' + service + ';',
    'await startSkillRefinement({',
    "  home: process.env.HOME, claudeCommand: 'unused', syncedSkills: async () => [],",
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
