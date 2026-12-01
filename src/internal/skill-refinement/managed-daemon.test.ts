import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmdirSync } from 'node:fs';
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
      live: { claudeCommand: 'unused', syncedSkills: async () => [] },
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
