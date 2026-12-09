import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { managedDaemon } from './managed-daemon';

test.skipIf(process.platform === 'win32')('the daemon loads the packaged workflow and takes a turn with a fresh Jive grant', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-managed-'));
  const jive = join(home, '.jive');
  mkdirSync(jive);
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
      config: {
        folders: { local: home, skills: home }, typesafeApiKey: () => '',
        jevModel: 'fixture-jev', writerModel: 'fixture-claude', claudeConfigDir: home,
        opusJudgeGrades: [], opusActionJudgeGrades: [], intakes: [],
      },
      live: { claudeCommand: 'unused', syncedSkills: async () => [], syncedNames: () => null },
    });
    expect(result).toEqual({ worked: false, installedTask: undefined });
    expect(requests).toEqual([
      { url: 'https://fixture.convex.cloud/api/query', rpc: 'workers:budgets', authorization: 'Bearer fixture.work.2' },
      { url: 'https://fixture.convex.cloud/api/mutation', rpc: 'workers:take', authorization: 'Bearer fixture.work.3' },
    ]);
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
    expect({ code: await child.exited, error }).toEqual({ code: 0, error: '' });
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(home, { recursive: true, force: true });
  }
});
