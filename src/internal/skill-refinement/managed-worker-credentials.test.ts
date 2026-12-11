import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { decodeWorkerGrant, managedWorkerCredentials } from './managed-worker-credentials';

test('worker grants bind the request and purpose to one configured managed deployment', () => {
  const response = { _tag: 'WorkerToken', organization: 'jive-sh', purpose: 'work', deployment: 'https://fixture.convex.cloud', token: 'one.two.three', expiresAt: 120_000 };
  const decode = (change = {}) => decodeWorkerGrant(JSON.stringify({
    requestId: 'request', response: { ...response, ...change },
  }), 'request', 'work', 100_000);
  expect(decode().site.href).toBe('https://fixture.convex.site/');
  expect(() => decode({ purpose: 'intake' })).toThrow('current worker grant');
  expect(() => decode({ organization: 'elsewhere' })).toThrow('current worker grant');
  expect(() => decode({ expiresAt: 99_999 })).toThrow('current worker grant');
  expect(() => decode({ deployment: 'http://127.0.0.1:3250' })).toThrow('managed Convex target');
  expect(() => decode({ deployment: 'https://fixture.convex.cloud/another' })).toThrow('managed Convex target');
});

test("a refused or failed worker grant carries jive-daemon's own reason", () => {
  const decode = (envelope: object) => () => decodeWorkerGrant(JSON.stringify(envelope), 'request', 'work', 100_000);
  expect(decode({ requestId: 'request', response: { _tag: 'Refused', reason: 'worker grants are unavailable' } }))
    .toThrow('jive-daemon refused the worker grant: worker grants are unavailable');
  expect(decode({ requestId: 'request', response: { _tag: 'Failed', message: 'jive-daemon could not answer GetWorkerToken' } }))
    .toThrow('jive-daemon could not answer the worker grant: jive-daemon could not answer GetWorkerToken');
  // Names whose answer was unreadable, never the parser's bare message or the answer itself.
  expect(() => decodeWorkerGrant('{"token":"secret.part.here"', 'request', 'work', 100_000))
    .toThrow(/^jive-daemon answered the worker grant request with something other than JSON$/);
});

test.skipIf(process.platform === 'win32')('a jive-daemon without the worker grant request, or none at all, is named as the reason', async () => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-grant-'));
  try {
    await expect(managedWorkerCredentials(home)).rejects.toThrow(`could not reach jive-daemon: connect ENOENT ${join(home, '.jive', 'jive-daemon.sock')}`);
    mkdirSync(join(home, '.jive'));
    // jive-daemon 0.21.0's answer to a request it cannot decode, as GetWorkerToken was to it.
    const server = createServer(socket => {
      createInterface({ input: socket }).once('line', () => {
        socket.write(JSON.stringify({ requestId: '', response: { _tag: 'Failed', message: 'the daemon could not read that request' } }) + '\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(join(home, '.jive', 'jive-daemon.sock'), resolve);
    });
    try {
      await expect(managedWorkerCredentials(home)).rejects.toThrow(
        'jive-daemon could not read the GetWorkerToken request ("the daemon could not read that request"); jive-daemon before 0.23.0 does not have that request',
      );
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
