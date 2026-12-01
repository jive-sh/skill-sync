import { expect, test } from 'bun:test';
import { decodeWorkerGrant } from './managed-worker-credentials';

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
