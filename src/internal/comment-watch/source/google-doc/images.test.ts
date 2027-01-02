import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { FakeService, FakeSignIn } from '../../../fakes/fake-fetch.test';
import type { ImageReceipt, ReplyImage } from '../../images';
import { keyOf } from '../../key';
import { HttpApi } from '../http-api';
import { DRIVE, DriveImages } from './images';

const image: ReplyImage = { name: 'reply-one.png', digest: 'digest', bytes: Buffer.from('image'), path: 'draft/image.png', alt: 'The gate', after: 1, mime: 'image/png' };
const tracked = { name: image.name, digest: image.digest, id: 'draft', slot: 0, ref: '{"commentId":"thread"}', remote: 'file' };
const owner = { id: 'one', type: 'user', role: 'owner', emailAddress: 'owner@example.org' };
const member = { id: 'two', type: 'group', role: 'writer', emailAddress: 'group@example.org' };

function fixture() {
  const state = { deleted: false, owned: true, marker: keyOf({ of: 'doc', id: JSON.stringify(['thread', image.name, image.digest]) }),
    uploaded: false, grants: [] as unknown[], deletes: [] as string[], readers: [owner, member], remote: Option.none<string>() };
  const service = new FakeService(DRIVE, async request => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.endsWith('/generateIds')) return Response.json({ ids: ['file'] });
    if (path.endsWith('/comments/thread')) {
      expect(url.searchParams.get('includeDeleted')).toBe('true');
      return Response.json({ id: 'thread', deleted: state.deleted });
    }
    if (path.endsWith('/doc/permissions')) return Response.json({ permissions: state.readers });
    if (path.endsWith('/file/permissions')) {
      if (request.method === 'GET') return Response.json({ permissions: state.grants.length ? [owner, { ...member, role: 'reader' }] : [owner] });
      state.grants.push(await request.json());
      return Response.json({ id: 'two' });
    }
    if (path === '/upload/drive/v3/files') {
      expect(url.searchParams.get('ignoreDefaultVisibility')).toBe('true');
      expect(await request.text()).toContain(state.marker);
      state.uploaded = true;
      return Response.json({ id: 'file' });
    }
    if (path.endsWith('/file')) {
      if (request.method === 'DELETE') {
        state.deletes.push(path);
        return new Response(Option.getOrNull(Option.none()), { status: 204 });
      }
      if (!state.uploaded) return new Response(Option.getOrNull(Option.none()), { status: 404 });
      return Response.json({ id: 'file', ownedByMe: state.owned, trashed: false, name: image.name,
        sha256Checksum: image.digest, appProperties: { skillSyncReply: state.marker } });
    }
    throw new Error('unexpected request');
  });
  const drive = new DriveImages(new HttpApi({ client: service.client(), signIn: new FakeSignIn(), origin: DRIVE, headers: {}, scheme: 'Bearer', service: 'Drive' }), 'doc');
  const receipt = (): ImageReceipt<never> => ({ previous: state.remote, *save(remote) { state.remote = Option.some(remote); } });
  return { state, drive, service, upload: () => Effect.gen(() => drive.provider('thread').upload(image, receipt())) };
}

test('Drive refuses a document shared by link before sending any image bytes', async () => {
  const { state, upload } = fixture();
  state.readers.push({ ...member, type: 'anyone' });
  const result = await Effect.runPromise(Effect.result(upload()));
  expect(result._tag === 'Failure' && result.failure._tag).toBe('Refused');
  expect(state.uploaded).toBe(false);
  expect(state.grants).toEqual([]);
});

test('a lost Drive response reuses the reserved file and grants only named readers', async () => {
  const { state, service, upload, drive } = fixture();
  service.faults.push({ on: request => request.url.includes('/upload/'), does: 'lost' });
  expect((await Effect.runPromise(Effect.result(upload())))._tag).toBe('Failure');
  expect(state.remote).toEqual(Option.some('file'));
  expect(await Effect.runPromise(upload())).toBe('file');
  expect(service.requests.filter(r => r.url.includes('/upload/'))).toHaveLength(1);
  expect(state.grants).toEqual([{ type: 'group', emailAddress: member.emailAddress, role: 'reader' }]);
  expect(await Effect.runPromise(Effect.gen(() => drive.removeDeleted('thread', tracked)))).toBe(false);
  expect(state.deletes).toEqual([]);
  state.deleted = true;
  expect(await Effect.runPromise(Effect.gen(() => drive.removeDeleted('thread', tracked)))).toBe(true);
  expect(state.deletes).toEqual(['/drive/v3/files/file']);
});

test.each(['owner', 'marker', 'digest'] as const)('Drive refuses deletion without a matching %s', async missing => {
  const { state, drive } = fixture();
  state.uploaded = state.deleted = true;
  if (missing === 'owner') state.owned = false;
  if (missing === 'marker') state.marker = 'someone-else';
  const result = await Effect.runPromise(Effect.result(Effect.gen(() =>
    drive.removeDeleted('thread', missing === 'digest' ? { ...tracked, digest: 'changed' } : tracked))));
  expect(result._tag).toBe('Failure');
  expect(state.deletes).toEqual([]);
});
