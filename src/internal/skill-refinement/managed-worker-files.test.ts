import { expect, test } from 'bun:test';
import { makeManagedWorkerFiles } from './managed-worker-files';

test('worker files use the proxy with the run binding on both upload and download', async () => {
  const files = makeManagedWorkerFiles(async (path, query, init) => {
    expect(path).toBe('/worker/files');
    if (init.method === 'POST') {
      expect(query).toEqual({ run: 'current/run', name: 'draft.json' });
      expect(await new Response(init.body).text()).toBe('body');
      return Response.json({ name: 'draft.json', ref: 'stored-file' });
    }
    expect(init.method).toBe('GET');
    expect(query).toEqual({ run: 'current/run', ref: 'stored-file' });
    return new Response('body');
  }).forRun('current/run');
  const saved = await files.write({
    name: 'draft.json',
    bytes: new TextEncoder().encode('body'),
  });
  expect(new TextDecoder().decode(await files.read(saved))).toBe('body');
});

test('worker files reject a mismatched upload receipt', async () => {
  const files = makeManagedWorkerFiles(async () => Response.json({ name: 'other.json', ref: 'stored-file' })).forRun('run');
  await expect(files.write({ name: 'draft.json', bytes: new Uint8Array() })).rejects.toThrow('invalid file receipt');
});
