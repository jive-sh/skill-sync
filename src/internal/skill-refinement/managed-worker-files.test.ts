import { expect, test } from 'bun:test';
import { makeManagedWorkerFiles } from './managed-worker-files';

test('worker files are sent to the configured origin with the current token and run binding', async () => {
  let token = 0;
  const files = makeManagedWorkerFiles({
    site: new URL('https://organization.example/'),
    token: async () => 'token-' + ++token,
    request: (async (url: URL, init: RequestInit) => {
      expect(url.origin).toBe('https://organization.example');
      expect(url.pathname).toBe('/worker/files');
      expect(url.searchParams.get('run')).toBe('current/run');
      expect(init.redirect).toBe('error');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer token-' + token);
      if (init.method === 'POST') {
        expect(url.searchParams.get('name')).toBe('draft.json');
        expect(await new Response(init.body).text()).toBe('body');
        return Response.json({ name: 'draft.json', ref: 'stored-file' });
      }
      expect(url.searchParams.get('ref')).toBe('stored-file');
      return new Response('body');
    }) as typeof fetch,
  }).forRun('current/run');
  const saved = await files.write({ name: 'draft.json', bytes: new TextEncoder().encode('body') });
  expect(new TextDecoder().decode(await files.read(saved))).toBe('body');
  expect(token).toBe(2);
});

test('worker files reject a mismatched upload receipt', async () => {
  const files = makeManagedWorkerFiles({
    site: new URL('https://organization.example/'), token: async () => 'test-token',
    request: (async () => Response.json({ name: 'other.json', ref: 'stored-file' })) as unknown as typeof fetch,
  }).forRun('run');
  await expect(files.write({ name: 'draft.json', bytes: new Uint8Array() })).rejects.toThrow('invalid file receipt');
});
