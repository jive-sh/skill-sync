import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { JiveDaemonAnswer } from '../jive-daemon';
import { decodeProxiedFunction, decodeProxiedHttp, makeJiveDaemonConvexFetch, makeJiveDaemonSiteSender, managedWorkerProxy } from './managed-worker-credentials';

test('proxied worker function and HTTP decoders validate requestId, tags, and refusal messages', async () => {
  expect(decodeProxiedFunction({ requestId: 'r1', response: { _tag: 'ProxiedWorkerFunction', status: 200, bodyJson: '{"status":"success","value":[]}' } }, 'r1'))
    .toEqual({ status: 200, bodyJson: '{"status":"success","value":[]}' });

  const httpResponse = decodeProxiedHttp(
    {
      requestId: 'r2',
      response: {
        _tag: 'ProxiedWorkerHttp',
        status: 200,
        contentType: 'application/json',
        bodyBase64: Buffer.from('{"task":"task_1"}', 'utf8').toString('base64'),
      },
    },
    'r2',
  );
  expect(httpResponse.status).toBe(200);
  expect(await httpResponse.json()).toEqual({ task: 'task_1' });

  const badFn = (envelope: JiveDaemonAnswer) => () => decodeProxiedFunction(envelope, 'request');
  expect(badFn({ requestId: 'request', response: { _tag: 'Refused', reason: 'worker proxy requests are available only to the installed skill-sync daemon' } }))
    .toThrow('jive-daemon refused the worker function proxy request: worker proxy requests are available only to the installed skill-sync daemon');
  expect(badFn({ requestId: 'request', response: { _tag: 'Failed', message: 'jive-daemon could not answer ProxyOrganizationWorkerFunction' } }))
    .toThrow('jive-daemon could not answer the worker function proxy request: jive-daemon could not answer ProxyOrganizationWorkerFunction');
  expect(badFn({ requestId: 'wrong-id', response: { _tag: 'ProxiedWorkerFunction', status: 200, bodyJson: '{}' } }))
    .toThrow('ProxiedWorkerFunction');
});

test.skipIf(process.platform === 'win32')('managedWorkerProxy checks jive-daemon session and routes Convex RPCs and HTTP calls without worker tokens', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-proxy-'));
  try {
    await expect(managedWorkerProxy(home)).rejects.toThrow('jive-daemon is not running on this computer: run `jive upgrade`');
    mkdirSync(join(home, '.jive'));

    const received: Array<Record<string, unknown>> = [];
    const server = createServer(socket => {
      createInterface({ input: socket }).once('line', line => {
        const { requestId, request } = JSON.parse(line);
        received.push(request);
        if (request._tag === 'GetSession') {
          socket.end(JSON.stringify({
            requestId,
            response: { _tag: 'SignedIn', username: 'alex', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), confirmedByServer: true },
          }) + '\n');
          return;
        }
        if (request._tag === 'ProxyOrganizationWorkerFunction') {
          socket.end(JSON.stringify({
            requestId,
            response: { _tag: 'ProxiedWorkerFunction', status: 200, bodyJson: JSON.stringify({ status: 'success', value: [] }) },
          }) + '\n');
          return;
        }
        if (request._tag === 'ProxyOrganizationWorkerHttp') {
          socket.end(JSON.stringify({
            requestId,
            response: {
              _tag: 'ProxiedWorkerHttp',
              status: 200,
              contentType: 'application/json',
              bodyBase64: Buffer.from(JSON.stringify({ task: 'task_proxy_1', added: true }), 'utf8').toString('base64'),
            },
          }) + '\n');
          return;
        }
        socket.end(JSON.stringify({ requestId: '', response: { _tag: 'Failed', message: 'unexpected request' } }) + '\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(join(home, '.jive', 'jive-daemon.sock'), resolve);
    });
    try {
      const proxy = await managedWorkerProxy(home);
      const rpcRes = await makeJiveDaemonConvexFetch(home)('https://jive-daemon-proxy.invalid/api/query', {
        method: 'POST',
        body: JSON.stringify({ path: 'workers:budgets', args: {} }),
      });
      expect(await rpcRes.json()).toEqual({ status: 'success', value: [] });

      // ConvexHttpClient sends 1-element array args (`[{ ... }]`); verify we unwrap to a plain JSON object on the wire.
      const arrayArgsRes = await makeJiveDaemonConvexFetch(home)('https://jive-daemon-proxy.invalid/api/mutation', {
        method: 'POST',
        body: JSON.stringify({ path: 'workers:take', args: [{ steps: [{ workflow: 'skillRefinement', step: 'draft' }], leaseMs: 60_000 }] }),
      });
      expect(await arrayArgsRes.json()).toEqual({ status: 'success', value: [] });

      // Multi-element or non-object arrays must be refused before calling jive-daemon.
      await expect(
        makeJiveDaemonConvexFetch(home)('https://jive-daemon-proxy.invalid/api/mutation', {
          method: 'POST',
          body: JSON.stringify({ path: 'workers:take', args: [{}, {}] }),
        }),
      ).rejects.toThrow('unsupported Convex RPC args shape');

      const httpRes = await makeJiveDaemonSiteSender(home)('/worker/feedback', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ item: 'item-1', text: 'hello' }),
      });
      expect(await httpRes.json()).toEqual({ task: 'task_proxy_1', added: true });

      // Verify organization parameterization passes through to both RPC and HTTP proxy requests.
      const customProxy = await managedWorkerProxy(home, 'custom-org');
      await customProxy.request('https://jive-daemon-proxy.invalid/api/query', {
        method: 'POST',
        body: JSON.stringify({ path: 'workers:budgets', args: [{}] }),
      });
      await customProxy.sendHttp('/worker/feedback', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ item: 'item-2', text: 'hi' }),
      });

      expect(received.map((r) => r['_tag'])).toEqual([
        'GetSession',
        'ProxyOrganizationWorkerFunction',
        'ProxyOrganizationWorkerFunction',
        'ProxyOrganizationWorkerHttp',
        'GetSession',
        'ProxyOrganizationWorkerFunction',
        'ProxyOrganizationWorkerHttp',
      ]);
      // Assert every proxied RPC sent a plain JSON object in argsJson (never an array).
      const rpcRequests = received.filter((r) => r['_tag'] === 'ProxyOrganizationWorkerFunction');
      for (const rpc of rpcRequests) {
        const parsed: unknown = JSON.parse(String(rpc['argsJson']));
        expect(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)).toBe(true);
      }
      expect(rpcRequests.map((r) => r['organization'])).toEqual(['jive-sh', 'jive-sh', 'custom-org']);
      expect(received.filter((r) => r['_tag'] === 'ProxyOrganizationWorkerHttp').map((r) => r['organization'])).toEqual(['jive-sh', 'custom-org']);
      expect(JSON.parse(String(rpcRequests[1]?.['argsJson']))).toEqual({
        steps: [{ workflow: 'skillRefinement', step: 'draft' }],
        leaseMs: 60_000,
      });
      // Never sends GetWorkerToken!
      expect(received.some((r) => r['_tag'] === 'GetWorkerToken')).toBe(false);
      expect(proxy.deployment.href).toBe('https://jive-daemon-proxy.invalid/');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
