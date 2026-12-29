import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { JiveDaemonAnswer } from '../jive-daemon';
import {
  decodeProxiedFunction,
  decodeProxiedHttp,
  decodeWorkerGrant,
  isUnsupportedProxyRequestAnswer,
  makeJiveDaemonConvexFetch,
  makeJiveDaemonSiteSender,
  managedWorkerProxy,
} from './managed-worker-credentials';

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

  // Unsupported proxy request detection matches only pre-0.42.0 unreadable-request answers, never auth/permission refusals.
  expect(isUnsupportedProxyRequestAnswer({ requestId: '', response: { _tag: 'Failed', message: 'the daemon could not read that request' } })).toBe(true);
  expect(isUnsupportedProxyRequestAnswer({ requestId: 'r1', response: { _tag: 'Refused', reason: 'the daemon could not read that request' } })).toBe(true);
  expect(isUnsupportedProxyRequestAnswer({ requestId: 'r1', response: { _tag: 'Refused', reason: 'not signed in' } })).toBe(false);
  expect(isUnsupportedProxyRequestAnswer({ requestId: 'r1', response: { _tag: 'Refused', reason: 'caller refused' } })).toBe(false);
  expect(isUnsupportedProxyRequestAnswer({ requestId: 'r1', response: { _tag: 'Failed', message: 'the daemon could not read that request' } })).toBe(false);
  expect(isUnsupportedProxyRequestAnswer({ requestId: '', response: { _tag: 'Failed', message: 'the client speaks protocol 2 and jive-daemon 1; upgrade jive' } })).toBe(false);

  // Worker grant decoder validates organization, purpose, token shape, expiry, and HTTPS Convex target.
  const grantResponse = { _tag: 'WorkerToken', organization: 'jive-sh', purpose: 'work', deployment: 'https://fixture.convex.cloud', token: 'one.two.three', expiresAt: 120_000 };
  expect(decodeWorkerGrant({ requestId: 'r3', response: grantResponse }, 'r3', 'work', 100_000).site.href).toBe('https://fixture.convex.site/');
  expect(() => decodeWorkerGrant({ requestId: 'r3', response: { ...grantResponse, purpose: 'intake' } }, 'r3', 'work', 100_000)).toThrow('current worker grant');
  expect(() => decodeWorkerGrant({ requestId: 'r3', response: { ...grantResponse, deployment: 'http://127.0.0.1:3250' } }, 'r3', 'work', 100_000)).toThrow('managed Convex target');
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

test.skipIf(process.platform === 'win32').each([
  {
    label: 'Failed with empty requestId (real pre-0.42.0 jive-daemon wire format)',
    unsupportedReply: () => ({ requestId: '', response: { _tag: 'Failed', message: 'the daemon could not read that request' } }),
  },
  {
    label: 'Refused with unreadable-request reason',
    unsupportedReply: (requestId: string) => ({ requestId, response: { _tag: 'Refused', reason: 'the daemon could not read that request' } }),
  },
])('managedWorkerProxy automatically falls back to GetWorkerToken on pre-0.42.0 jive-daemon ($label)', async ({ unsupportedReply }) => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-fallback-'));
  try {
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
        if (request._tag === 'ProxyOrganizationWorkerFunction' || request._tag === 'ProxyOrganizationWorkerHttp') {
          socket.end(JSON.stringify(unsupportedReply(requestId)) + '\n');
          return;
        }
        if (request._tag === 'GetWorkerToken') {
          const token = request.purpose === 'work' ? 'work.token.jwt' : 'intake.token.jwt';
          socket.end(JSON.stringify({
            requestId,
            response: {
              _tag: 'WorkerToken',
              organization: request.organization,
              purpose: request.purpose,
              deployment: 'https://fixture.convex.cloud',
              token,
              expiresAt: Date.now() + 120_000,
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
      const fallbackNotices: string[] = [];
      const directCalls: Array<{ readonly url: string; readonly method: string; readonly auth: string | null; readonly body: string | null }> = [];
      const fallbackFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
        const method = input instanceof Request ? input.method : (init?.method ?? 'GET');
        const body = init?.body === undefined || init?.body === null
          ? null
          : typeof init.body === 'string'
            ? init.body
            : new TextDecoder().decode(init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer()));
        expect(init?.redirect).toBe('error');
        directCalls.push({ url, method, auth: headers.get('authorization'), body });
        if (url === 'https://fixture.convex.cloud/api/query') {
          return Response.json({ status: 'success', value: [{ workflow: 'skillRefinement', budgets: { agents: 0, cpu: 1 } }], logLines: [] });
        }
        if (url === 'https://fixture.convex.cloud/api/mutation') {
          return Response.json({ status: 'success', value: null, logLines: [] });
        }
        if (url === 'https://fixture.convex.site/worker/feedback') {
          return Response.json({ task: 'task_fallback_1', added: true });
        }
        if (url === 'https://fixture.convex.site/worker/feedback/retract') {
          return Response.json({ outcome: 'retracted', task: 'task_fallback_1' });
        }
        if (url.startsWith('https://fixture.convex.site/worker/files') && method === 'POST') {
          return Response.json({ name: 'transcript.json', ref: 'ref_1' });
        }
        if (url.startsWith('https://fixture.convex.site/worker/files') && method === 'GET') {
          return new Response(new TextEncoder().encode('file-contents'), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      const proxy = await managedWorkerProxy(home, 'jive-sh', {
        fallbackFetch,
        onFallback: (message) => { fallbackNotices.push(message); },
      });

      // Convex RPC query + mutation fall back cleanly with `work` token.
      const budgetsRes = await proxy.request('https://jive-daemon-proxy.invalid/api/query', {
        method: 'POST',
        body: JSON.stringify({ path: 'workers:budgets', args: [{}] }),
      });
      expect(await budgetsRes.json()).toEqual({ status: 'success', value: [{ workflow: 'skillRefinement', budgets: { agents: 0, cpu: 1 } }], logLines: [] });

      const takeRes = await proxy.request('https://jive-daemon-proxy.invalid/api/mutation', {
        method: 'POST',
        body: JSON.stringify({ path: 'workers:take', args: [{ worker: 'm1', steps: [] }] }),
      });
      expect(await takeRes.json()).toEqual({ status: 'success', value: null, logLines: [] });

      // HTTP /worker/feedback + /worker/feedback/retract fall back cleanly with `intake` token.
      const feedbackRes = await proxy.sendHttp('/worker/feedback', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ item: 'item-1', text: 'hello from pre-0.42 daemon' }),
      });
      expect(await feedbackRes.json()).toEqual({ task: 'task_fallback_1', added: true });

      const retractRes = await proxy.sendHttp('/worker/feedback/retract', {}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ item: 'item-1' }),
      });
      expect(await retractRes.json()).toEqual({ outcome: 'retracted', task: 'task_fallback_1' });

      // HTTP /worker/files upload + download fall back cleanly with `work` token.
      const uploadRes = await proxy.sendHttp('/worker/files', { run: 'run-1', name: 'transcript.json' }, {
        method: 'POST',
        body: new TextEncoder().encode('file-contents'),
      });
      expect(await uploadRes.json()).toEqual({ name: 'transcript.json', ref: 'ref_1' });

      const downloadRes = await proxy.sendHttp('/worker/files', { run: 'run-1', ref: 'ref_1' }, { method: 'GET' });
      expect(await downloadRes.text()).toBe('file-contents');

      // Fallback warning logged strictly once (never spammed across RPC + HTTP calls).
      expect(fallbackNotices.length).toBe(1);
      expect(fallbackNotices[0]).toContain('pre-0.42.0');
      expect(fallbackNotices[0]).toContain('GetWorkerToken');

      // Verify every call tried proxy first, then requested the right GetWorkerToken purpose.
      expect(received.filter((r) => r['_tag'] === 'GetWorkerToken').map((r) => ({ org: r['organization'], purpose: r['purpose'] }))).toEqual([
        { org: 'jive-sh', purpose: 'work' },
        { org: 'jive-sh', purpose: 'work' },
        { org: 'jive-sh', purpose: 'intake' },
        { org: 'jive-sh', purpose: 'intake' },
        { org: 'jive-sh', purpose: 'work' },
        { org: 'jive-sh', purpose: 'work' },
      ]);
      expect(directCalls).toEqual([
        { url: 'https://fixture.convex.cloud/api/query', method: 'POST', auth: 'Bearer work.token.jwt', body: JSON.stringify({ path: 'workers:budgets', args: [{}] }) },
        { url: 'https://fixture.convex.cloud/api/mutation', method: 'POST', auth: 'Bearer work.token.jwt', body: JSON.stringify({ path: 'workers:take', args: [{ worker: 'm1', steps: [] }] }) },
        { url: 'https://fixture.convex.site/worker/feedback', method: 'POST', auth: 'Bearer intake.token.jwt', body: JSON.stringify({ item: 'item-1', text: 'hello from pre-0.42 daemon' }) },
        { url: 'https://fixture.convex.site/worker/feedback/retract', method: 'POST', auth: 'Bearer intake.token.jwt', body: JSON.stringify({ item: 'item-1' }) },
        { url: 'https://fixture.convex.site/worker/files?run=run-1&name=transcript.json', method: 'POST', auth: 'Bearer work.token.jwt', body: 'file-contents' },
        { url: 'https://fixture.convex.site/worker/files?run=run-1&ref=ref_1', method: 'GET', auth: 'Bearer work.token.jwt', body: null },
      ]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32').each([
  'not signed in',
  'caller refused',
])('managedWorkerProxy does not fall back or swallow refusal reason "%s"', async (reason) => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-refused-'));
  try {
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
        if (request._tag === 'ProxyOrganizationWorkerFunction' || request._tag === 'ProxyOrganizationWorkerHttp') {
          socket.end(JSON.stringify({ requestId, response: { _tag: 'Refused', reason } }) + '\n');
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
      const fallbackNotices: string[] = [];
      let directFetchCalls = 0;
      const proxy = await managedWorkerProxy(home, 'jive-sh', {
        fallbackFetch: (async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
          directFetchCalls += 1;
          throw new Error('fallbackFetch must not be called on auth/permission refusal');
        }) as typeof fetch,
        onFallback: (message) => { fallbackNotices.push(message); },
      });

      await expect(
        proxy.request('https://jive-daemon-proxy.invalid/api/query', {
          method: 'POST',
          body: JSON.stringify({ path: 'workers:budgets', args: [{}] }),
        }),
      ).rejects.toThrow(`jive-daemon refused the worker function proxy request: ${reason}`);

      await expect(
        proxy.sendHttp('/worker/feedback', {}, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ item: 'item-1', text: 'hello' }),
        }),
      ).rejects.toThrow(`jive-daemon refused the worker HTTP proxy request: ${reason}`);

      expect(received.map((r) => r['_tag'])).toEqual([
        'GetSession',
        'ProxyOrganizationWorkerFunction',
        'ProxyOrganizationWorkerHttp',
      ]);
      expect(received.some((r) => r['_tag'] === 'GetWorkerToken')).toBe(false);
      expect(directFetchCalls).toBe(0);
      expect(fallbackNotices).toEqual([]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
