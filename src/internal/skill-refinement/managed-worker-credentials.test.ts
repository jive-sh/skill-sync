import { expect, test } from 'bun:test';
import { Array as EffectArray, Option, Predicate } from 'effect';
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

  const UNSET = Option.getOrUndefined(Option.none());
  const badFn = (envelope: JiveDaemonAnswer) => () => decodeProxiedFunction(envelope, 'request');
  expect(badFn({ requestId: 'request', response: UNSET }))
    .toThrow('jive-daemon did not return a ProxiedWorkerFunction answer');
  expect(badFn({ requestId: 'request', response: { _tag: 'ProxiedWorkerFunction', status: 200.5, bodyJson: '{}' } }))
    .toThrow('malformed worker function proxy response');
  expect(badFn({ requestId: 'request', response: { _tag: 'Refused', reason: 'worker proxy requests are available only to the installed skill-sync daemon' } }))
    .toThrow('jive-daemon refused the worker function proxy request: worker proxy requests are available only to the installed skill-sync daemon');
  expect(badFn({ requestId: 'request', response: { _tag: 'Failed', message: 'jive-daemon could not answer ProxyOrganizationWorkerFunction' } }))
    .toThrow('jive-daemon could not answer the worker function proxy request: jive-daemon could not answer ProxyOrganizationWorkerFunction');
  expect(badFn({ requestId: 'wrong-id', response: { _tag: 'ProxiedWorkerFunction', status: 200, bodyJson: '{}' } }))
    .toThrow('ProxiedWorkerFunction');

  expect(() => decodeProxiedHttp({ requestId: 'request', response: UNSET }, 'request'))
    .toThrow('jive-daemon did not return a ProxiedWorkerHttp answer');
  expect(() => decodeProxiedHttp({ requestId: 'request', response: { _tag: 'ProxiedWorkerHttp', status: 200 } }, 'request'))
    .toThrow('malformed worker HTTP proxy response');
});

test('makeJiveDaemonConvexFetch rejects invalid RPC paths, non-JSON bodies, and missing paths before calling jive-daemon', async () => {
  const convexFetch = makeJiveDaemonConvexFetch('/nonexistent-home');
  await expect(convexFetch('https://jive-daemon-proxy.invalid/api/other', { method: 'POST', body: '{}' }))
    .rejects.toThrow('Unexpected Convex RPC path');
  await expect(convexFetch('https://jive-daemon-proxy.invalid/api/query', { method: 'POST', body: 'not-json' }))
    .rejects.toThrow('non-JSON Convex RPC body');
  await expect(convexFetch('https://jive-daemon-proxy.invalid/api/query', { method: 'POST', body: 'null' }))
    .rejects.toThrow('without function path');
  await expect(convexFetch('https://jive-daemon-proxy.invalid/api/query', { method: 'POST', body: '{}' }))
    .rejects.toThrow('without function path');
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

      await customProxy.sendHttp('/worker/feedback/retract', {}, { method: 'POST', body: '{"item":"item-2"}' });
      await customProxy.sendHttp('/worker/files', { run: 'a/b', name: 'draft' }, { method: 'POST', body: new Uint8Array([0, 255]) });
      await customProxy.sendHttp('/worker/files', { run: 'a/b', ref: 'stored' }, { method: 'GET' });

      expect(received.map((r) => r['_tag'])).toEqual([
        'GetSession',
        'ProxyOrganizationWorkerFunction',
        'ProxyOrganizationWorkerFunction',
        'ProxyOrganizationWorkerHttp',
        'GetSession',
        'ProxyOrganizationWorkerFunction',
        'ProxyOrganizationWorkerHttp',
        'ProxyOrganizationWorkerHttp',
        'ProxyOrganizationWorkerHttp',
        'ProxyOrganizationWorkerHttp',
      ]);
      // Assert every proxied RPC sent a plain JSON object in argsJson (never an array).
      const rpcRequests = received.filter((r) => r['_tag'] === 'ProxyOrganizationWorkerFunction');
      for (const rpc of rpcRequests) {
        const parsed: unknown = JSON.parse(String(rpc['argsJson']));
        expect(Predicate.isObject(parsed) && !Array.isArray(parsed)).toBe(true);
      }
      expect(rpcRequests.map((r) => r['organization'])).toEqual(['jive-sh', 'jive-sh', 'custom-org']);
      const httpRequests = received.filter((r) => r['_tag'] === 'ProxyOrganizationWorkerHttp');
      expect(Option.getOrThrow(EffectArray.head(httpRequests))['organization']).toBe('jive-sh');
      for (const request of httpRequests.slice(1)) expect(request['organization']).toBe('custom-org');
      expect(httpRequests[2]).toMatchObject({ method: 'POST', pathAndQuery: '/worker/feedback/retract' });
      expect(httpRequests[3]).toMatchObject({ method: 'POST', pathAndQuery: '/worker/files?run=a%2Fb&name=draft', bodyBase64: 'AP8=' });
      expect(httpRequests[4]).toMatchObject({ method: 'GET', pathAndQuery: '/worker/files?run=a%2Fb&ref=stored' });
      expect(httpRequests[4]).not.toHaveProperty('bodyBase64');
      expect(JSON.parse(String(Option.getOrThrow(EffectArray.get(rpcRequests, 1))['argsJson']))).toEqual({
        steps: [{ workflow: 'skillRefinement', step: 'draft' }],
        leaseMs: 60_000,
      });
      expect(proxy.deployment.href).toBe('https://jive-daemon-proxy.invalid/');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const SIGN_IN = 'jive-daemon is not signed in to Jive; run `jive user login`';
const NOT_LEARNED = 'could not learn from jive-daemon whether this machine is signed in to Jive: ';

test.skipIf(process.platform === 'win32').each([
  { label: 'a signed-out answer', answeredId: (sent: string) => sent, response: { _tag: 'SignedOut' }, message: SIGN_IN },
  {
    label: 'a sign-in waiting for approval',
    answeredId: (sent: string) => sent,
    response: { _tag: 'SigningIn', loginUrl: 'https://jive.sh/login/approve', expiresAt: new Date(Date.now() + 600_000).toISOString() },
    message: SIGN_IN,
  },
  {
    label: 'a signed-out answer to another request',
    answeredId: () => 'another-request',
    response: { _tag: 'SignedOut' },
    message: `${NOT_LEARNED}it answered another request`,
  },
  {
    label: 'a session check that failed',
    answeredId: (sent: string) => sent,
    response: { _tag: 'Failed', message: 'Jive\'s server could not check this machine\'s session: HTTP 503' },
    message: `${NOT_LEARNED}Jive's server could not check this machine's session: HTTP 503`,
  },
  {
    label: 'an unreadable request',
    answeredId: () => '',
    response: { _tag: 'Failed', message: 'the daemon could not read that request' },
    message: `${NOT_LEARNED}it could not read the request, so it is older than skill-sync needs; run \`jive upgrade\``,
  },
  {
    label: 'an answer of another kind',
    answeredId: (sent: string) => sent,
    response: { _tag: 'Posted' },
    message: `${NOT_LEARNED}its answer was neither signed in nor signed out`,
  },
])('managedWorkerProxy answers $label with its own reason and sends nothing more', async ({ answeredId, response, message }) => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-session-'));
  try {
    mkdirSync(join(home, '.jive'));
    const received: Array<Record<string, unknown>> = [];
    const server = createServer((socket) => {
      createInterface({ input: socket }).once('line', (line) => {
        const { requestId, request } = JSON.parse(line);
        received.push(request);
        socket.end(JSON.stringify({ requestId: answeredId(requestId), response }) + '\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(join(home, '.jive', 'jive-daemon.sock'), resolve);
    });
    try {
      await expect(managedWorkerProxy(home)).rejects.toThrow(message);
      expect(received.map((r) => r['_tag'])).toEqual(['GetSession']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32').each([
  {
    label: 'unreadable request',
    response: {
      _tag: 'Failed',
      message: 'the daemon could not read that request',
    },
    emptyId: true,
    hint: 'run `jive upgrade`',
  },
  {
    label: 'unsupported request',
    response: {
      _tag: 'Refused',
      reason: 'the daemon could not read that request',
    },
    emptyId: false,
    hint: 'run `jive upgrade`',
  },
  {
    label: 'daemon failure',
    response: { _tag: 'Failed', message: 'proxy unavailable' },
    emptyId: false,
    hint: 'proxy unavailable. Check `jive daemons` and retry',
  },
  {
    label: 'sign-in refusal',
    response: { _tag: 'Refused', reason: 'not signed in' },
    emptyId: false,
    hint: 'not signed in',
  },
  {
    label: 'permission refusal',
    response: { _tag: 'Refused', reason: 'caller refused' },
    emptyId: false,
    hint: 'caller refused',
  },
])('managedWorkerProxy surfaces $label without additional requests', async ({ response, emptyId, hint }) => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-refused-'));
  try {
    mkdirSync(join(home, '.jive'));
    const received: Array<Record<string, unknown>> = [];
    const server = createServer((socket) => {
      createInterface({ input: socket }).once('line', (line) => {
        const { requestId, request } = JSON.parse(line);
        received.push(request);
        if (request._tag === 'GetSession') {
          socket.end(
            JSON.stringify({
              requestId,
              response: {
                _tag: 'SignedIn',
                username: 'alex',
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                confirmedByServer: true,
              },
            }) + '\n',
          );
          return;
        }
        if (request._tag === 'ProxyOrganizationWorkerFunction' || request._tag === 'ProxyOrganizationWorkerHttp') {
          socket.end(
            JSON.stringify({
              requestId: emptyId ? '' : requestId,
              response,
            }) + '\n',
          );
          return;
        }
        socket.end(
          JSON.stringify({
            requestId: '',
            response: { _tag: 'Failed', message: 'unexpected request' },
          }) + '\n',
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(join(home, '.jive', 'jive-daemon.sock'), resolve);
    });
    try {
      const proxy = await managedWorkerProxy(home);

      await expect(
        proxy.request('https://jive-daemon-proxy.invalid/api/query', {
          method: 'POST',
          body: JSON.stringify({ path: 'workers:budgets', args: [{}] }),
        }),
      ).rejects.toThrow(hint);

      await expect(
        proxy.sendHttp(
          '/worker/feedback',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ item: 'item-1', text: 'hello' }),
          },
        ),
      ).rejects.toThrow(hint);

      expect(received.map((r) => r['_tag'])).toEqual(['GetSession', 'ProxyOrganizationWorkerFunction', 'ProxyOrganizationWorkerHttp']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
