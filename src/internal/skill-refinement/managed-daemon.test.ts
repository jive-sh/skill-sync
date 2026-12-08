import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { managedDaemon } from './managed-daemon';

test.skipIf(process.platform === 'win32')('the daemon offers every refinement step and requeues parked work through the packaged worker', async () => {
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
  const calls: string[] = [];
  const readFiles: string[] = [];
  const skillSyncReads: string[] = [];
  const rpc = spyOn(globalThis, 'fetch').mockImplementation((async (...[url, init]: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.path);
    expect(new URL(String(url)).origin).toBe('https://fixture.convex.cloud');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture.work.' + (calls.length + 1));
    const args = body.args[0];
    let value: unknown;
    switch (body.path) {
      case 'workers:budgets':
        value = [];
        break;
      case 'workers:take':
        expect(args.steps.map(({ workflow, step }: { workflow: string; step: string }) => workflow + '.' + step).sort()).toEqual([
          'skillRefinement.ab', 'skillRefinement.calibrate', 'skillRefinement.choose', 'skillRefinement.classify',
          'skillRefinement.draft', 'skillRefinement.install', 'skillRefinement.judge', 'skillRefinementRetries.requeueDue',
        ]);
        value = { workflow: 'skillRefinementRetries', step: 'requeueDue', run: 'retry-run', task: { id: 'retry', fields: {}, files: [], notes: [] } };
        break;
      case 'workers:findTasks':
        expect(args).toMatchObject({ workflow: 'skillRefinementRetries', run: 'retry-run', in: 'skillRefinement' });
        value = args.at.end === 'noWinner' ? [{
          taskId: 'parked', workflow: 'skillRefinement', fields: { inputs: 'old-fingerprint' },
          files: [{ name: 'item.md', ref: 'parked-file' }], notes: [], at: { end: 'noWinner' },
        }] : [];
        break;
      case 'workers:complete':
        expect(args).toMatchObject({
          workflow: 'skillRefinementRetries', run: 'retry-run', endState: 'checked',
          others: [{ workflow: 'skillRefinement', task: 'parked', requeue: { event: 'request' } }],
        });
        value = null;
        break;
      default:
        throw new Error('Unexpected worker RPC ' + body.path);
    }
    return Response.json({ status: 'success', value, logLines: [] });
  }) as typeof fetch);
  try {
    const worker = managedDaemon({ home, machine: 'fixture-machine', signal: new AbortController().signal });
    const grant = await worker.connect();
    const result = await worker.workOnce({
      deployment: grant.deployment,
      token: grant.workToken,
      filesForRun: run => {
        expect(run).toBe('retry-run');
        return {
          read: async ({ ref }) => {
            readFiles.push(ref);
            return new TextEncoder().encode('parked feedback');
          },
          write: async () => { throw new Error('Requeue Due writes no file'); },
        };
      },
      config: {
        folders: { local: home, skills: home }, typesafeApiKey: () => '',
        jevModel: 'fixture-jev', writerModel: 'fixture-claude', claudeConfigDir: home,
        opusJudgeGrades: [], opusActionJudgeGrades: [], intakes: [],
      },
      live: {
        claudeCommand: 'unused', syncedSkills: async () => { throw new Error('the managed worker reads from the service'); },
        skillSync: async path => {
          skillSyncReads.push(path);
          if (path === '/files?since=0') return Response.json({ cursor: 0, files: [] });
          if (path === '/skills') return Response.json({ skills: [] });
          throw new Error('Unexpected skill-sync path ' + path);
        },
      },
    });
    expect(result).toEqual({ worked: true, installedTask: undefined });
    expect(calls).toEqual([
      'workers:budgets', 'workers:take', ...Array.from({ length: 6 }, () => 'workers:findTasks'), 'workers:complete',
    ]);
    expect(readFiles).toEqual(['parked-file']);
    expect(skillSyncReads).toEqual(['/files?since=0', '/skills']);
    expect(grants).toEqual(Array.from({ length: 1 + calls.length }, () => ({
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
    "  skillSync: async () => { throw new Error('the legacy worker does not use the managed service'); },",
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
