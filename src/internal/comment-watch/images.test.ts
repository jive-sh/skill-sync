import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FakeService, FakeSignIn } from '../fakes/fake-fetch.test';
import { HttpApi } from './source/http-api';
import { repositoryImages } from './source/github-pull-requests/images';
import { emptyDatabase, openStore } from './fakes/opened-store.test';
import { heldIn } from './held';
import { markdownImage, parseImageDraft, parseImageDraftOption, unavailableImages, type ImageProvider, type ImageReceipt } from './images';
import { handOver } from './replies';
import { ServiceUnavailable, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type SourceEvent, type ThreadPost } from './source/interface';
import { attachmentImage, storageImages, textToStorage } from './source/confluence-page/storage-text';
import { postedFiles, postedText } from '../slack/api';
import { keptOpen } from './source/kept-open';
import { untitled } from './source/untitled';
import { postOnce } from './workflow/post-once';

const key = '1'.repeat(24);
const NONE = Option.getOrNull(Option.none());
const root = path.join(import.meta.dir, '../../../.synctest', 'reply-images-' + crypto.randomUUID());
const directory = path.join(root, 'images', key, 'draft');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const draft = (file = 'draft/one.png') => JSON.stringify({ parts: [
  { text: '- This is the first image.' }, { path: file, alt: 'One' },
  { text: '- This is the second image.' }, { path: 'draft/two.png', alt: 'Two' },
] });
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function setup(limit?: number) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, 'one.png'), png);
  fs.writeFileSync(path.join(directory, 'two.png'), png);
  const db = emptyDatabase();
  const held = heldIn(root);
  const store = openStore(db, held);
  const posts: ThreadPost[] = [];
  const uploads: string[] = [];
  let seconds = 100;
  const now = () => seconds;
  const fail = () => new ServiceUnavailable({ service: 'example', plain: 'offline', reason: 'offline' });
  let partial = true;
  let visible = false;
  const source: ICommentSource = {
    ...SOURCE_DEFAULTS, ...untitled, ...keptOpen, settings: [], id: 'example', maxPostBytes: Option.fromNullishOr(limit),
    *newSince() { return { events: [], cursor: '', notes: [], watched: [], settles: [], threads: [] }; },
    *showReceived() { return { changed: 0, failed: [] }; },
    *removeNotices() { return { removed: 0, failed: [] }; },
    *thread() { return posts; },
    *reply(_event, text) {
      const made: ThreadPost = { ...THREAD_POST_DEFAULTS, text, post: String(posts.length + 1), mine: true, author: 'me', url: 'https://example.org/post' };
      posts.push(made);
      return made;
    },
    images: Option.some(function* (): Effect.fn.Return<ImageProvider> {
      return {
        *upload(file, receipt) {
          if (Option.isSome(receipt.previous)) return receipt.previous.value;
          if (partial && file.alt === 'Two') {
            partial = false;
            return yield* Effect.fail(fail());
          }
          uploads.push(file.alt);
          return 'https://example.org/' + file.alt;
        },
        reference: Option.some(markdownImage),
        *verify() { if (!visible) return yield* Effect.fail(unavailableImages('Cannot read back the upload.')); },
      };
    }),
  };
  const event: SourceEvent = { key, kind: 'comment', target: { kind: 'project', id: 'p' }, ref: '{}', post: 'comment', url: 'u',
    title: 'test', text: 'request', conversation: NONE, where: NONE, opening: NONE, acknowledgementLine: NONE };
  Effect.runSync(Effect.gen(() => store.take({ source: source.id, listing: { events: [{ before: false, reopens: false, event, conversation: 'thread' }],
    settles: [], threads: [], cursor: '1', watched: [], notes: [] }, pickup: Option.none(), *classify() { return 'queued'; }, tag: Option.none(), at: 1 })));
  const give = (text: string) => Effect.runSync(handOver({ sources: [source], store, tag: 'clanker', now })({ key, text }));
  const make = (id: string) => Effect.runPromise(Effect.result(postOnce({ sources: [source], store: openStore(db, held), now })(id)));
  return { store, event, posts, uploads, give, make, resume() { visible = true; seconds += 120; } };
}

test('a restart after a partial upload or failed verification neither uploads nor posts twice', async () => {
  const { give, make, resume, posts, uploads } = setup();
  const handed = give(draft());
  if (!('id' in handed)) throw new Error('missing draft');
  expect((await make(handed.id))._tag).toBe('Failure');
  expect(uploads).toEqual(['One']);
  expect(posts).toEqual([]);
  expect((await make(handed.id))._tag).toBe('Failure');
  expect(uploads).toEqual(['One', 'Two']);
  expect(Option.map(EffectArray.head(posts), (post) => post.text)).toEqual(Option.some('🤖: - This is the first image.\n![One](https://example.org/One)\n- This is the second image.\n![Two](https://example.org/Two)'));
  expect(fs.readdirSync(directory).sort()).toEqual(['one.png', 'two.png']);
  expect(give('- A replacement must not take over a visible reply.')).toHaveProperty('refused');
  resume();
  const recovered = await make(handed.id);
  expect(recovered._tag === 'Success' && recovered.success.outcome).toBe('already there');
  expect(give(draft())).toEqual(handed);
  expect(posts).toHaveLength(1);
  expect(uploads).toEqual(['One', 'Two']);
  expect(fs.existsSync(directory)).toBe(false);
});

test('image links count toward the byte limit before the workflow attaches its timing receipt', async () => {
  const { store, event, give, make, resume, posts, uploads } = setup(140);
  Effect.runSync(Effect.gen(function* () {
    const delivery = yield* store.prepare({ queue: Option.none(), target: event.target, events: [key], sentBack: [], message: 'draft', at: 2 });
    yield* store.recordDispatch({ id: delivery.id, at: 3, exclusive: false });
    yield* store.recordTold({ id: delivery.id, at: 4 });
  }));
  const handed = give(draft());
  if (!('id' in handed)) throw new Error('missing draft');
  expect((await make(handed.id))._tag).toBe('Failure');
  resume();
  expect((await make(handed.id))._tag).toBe('Success');
  expect(uploads).toEqual(['One', 'Two']);
  expect(posts).toHaveLength(2);
  expect(Option.getOrThrow(EffectArray.head(posts)).text).toEndWith('![Two](https://example.org/Two)');
  expect(Option.getOrThrow(EffectArray.get(posts, 1)).text).toContain('**Harness:** t3');
  expect(posts.every(post => Buffer.byteLength(post.text) <= 140)).toBeTrue();
});

test.each(['../one.png', '/private/one.png', 'draft/../two.png', 'draft/sub/one.png', 'draft/one.svg', 'other/one.png', 'draft/missing.png'])(
  'rejects an invalid image path %s before reserving a reply', file => {
    const { give } = setup();
    expect(give(draft(file))).toHaveProperty('refused');
    expect(give('- Plain text still works.')).toHaveProperty('id');
  });

test('links, changed bytes and corrupt images never reach a provider', async () => {
  const { give, make, posts, uploads } = setup();
  const original = path.join(directory, 'one.png');
  fs.symlinkSync(original, path.join(directory, 'link.png'));
  expect(give(draft('draft/link.png'))).toHaveProperty('refused');
  const handed = give(draft());
  if (!('id' in handed)) throw new Error('missing draft');
  fs.writeFileSync(original, 'changed');
  const changed = await make(handed.id);
  expect(changed._tag === 'Success' && changed.success.outcome).toBe('refused');
  fs.writeFileSync(path.join(directory, 'corrupt.png'), 'not an image');
  const corrupt = give(draft('draft/corrupt.png'));
  if (!('id' in corrupt)) throw new Error('missing corrupt draft');
  const broken = await make(corrupt.id);
  expect(broken._tag === 'Success' && broken.success.outcome).toBe('refused');
  expect([posts, uploads]).toEqual([[], []]);
  expect(fs.existsSync(original)).toBe(true);
});

test('GitHub links only matching bytes on the same repository and never uploads a missing image', async () => {
  const origin = 'https://api.github.com';
  const head = 'a'.repeat(40);
  const oid = createHash('sha1').update('blob ' + png.length + '\0').update(png).digest('hex');
  const service = new FakeService(origin, async request => {
    const path = new URL(request.url).pathname;
    if (path === '/repos/team/private/commits/HEAD') return Response.json({ sha: head, commit: { tree: { sha: head } } });
    if (path === '/repos/team/private/git/trees/' + head) return Response.json({ tree: [{ path: 'a (b).png', type: 'blob', sha: oid }] });
    if (path === '/repos/team/private/git/blobs/' + oid) return Response.json({ encoding: 'base64', content: png.toString('base64') });
    throw new Error('unexpected request');
  });
  const provider = repositoryImages(new HttpApi({ client: service.client(), origin, service: 'GitHub', headers: {},
    signIn: new FakeSignIn(), scheme: 'Bearer' }), 'team/private');
  const image = { bytes: png, after: 1, path: 'local/gate.png', name: 'gate.png', digest: 'digest', mime: 'image/png', alt: 'Gate' };
  const receipt: ImageReceipt<never> = { previous: Option.none(), *save() {} };
  const remote = await Effect.runPromise(Effect.gen(() => provider.upload(image, receipt)));
  expect(remote).toBe('https://github.com/team/private/blob/' + head + '/a%20%28b%29.png?raw=true');
  await Effect.runPromise(Effect.gen(() => provider.verify({ ...image, remote })));
  const missing = await Effect.runPromise(Effect.result(Effect.gen(() => provider.upload({ ...image, bytes: Buffer.from('private') }, receipt))));
  expect(missing._tag === 'Failure' && missing.failure._tag).toBe('Refused');
  expect(service.requests.every(request => request.method === 'GET')).toBe(true);
});

test('Slack reads image placement from the actual blocks, including adjacent images', () => {
  const section = (text: string) => ({ type: 'section', text: { type: 'plain_text', text } });
  const image = (id: string) => ({ type: 'image', slack_file: { id }, alt_text: 'Picture ' + id });
  const message = { ts: '1.0', blocks: [section('First'), image('A'), image('B'), section('Second'), image('C')] };
  expect(postedText(message)).toBe('First\nSecond');
  expect(postedFiles(message)).toEqual([
    { remote: 'A', alt: 'Picture A', after: 1 }, { remote: 'B', alt: 'Picture B', after: 1 },
    { remote: 'C', alt: 'Picture C', after: 2 },
  ]);
});

test('Confluence recovers placement and escaped alt text from page attachments', () => {
  const alt = 'Gate "A" < step & gate B';
  const first = attachmentImage('gate.png', alt);
  const second = attachmentImage('step.png', 'Step');
  const storage = textToStorage('First') + first + textToStorage('Second') + second;
  expect(storageImages(storage)).toEqual([{ remote: 'gate.png', alt, after: 1 }, { remote: 'step.png', alt: 'Step', after: 2 }]);
});

test('malformed image drafts never fall through to text and plain or titled replies keep their format', () => {
  expect(Option.fromUndefinedOr(parseImageDraft('- These are words.'))).toEqual(Option.none());
  expect(Option.fromUndefinedOr(parseImageDraft('{"text":"- These are words.","threadTitle":"Title"}'))).toEqual(Option.none());
  expect(Option.isNone(parseImageDraftOption('- These are words.'))).toBe(true);
  expect(Option.isNone(parseImageDraftOption('null'))).toBe(true);
  const validWithTitle = parseImageDraftOption(JSON.stringify({ parts: [{ text: '- Text.' }, { path: 'a/b.png', alt: 'Photo' }], threadTitle: 'Photos' }));
  expect(Option.isSome(validWithTitle) && 'threadTitle' in validWithTitle.value && validWithTitle.value.threadTitle).toBe('Photos');
  const validWithoutTitle = parseImageDraftOption(JSON.stringify({ parts: [{ text: '- Text.' }, { path: 'a/b.png', alt: 'Photo' }] }));
  expect(Option.isSome(validWithoutTitle) && !('threadTitle' in validWithoutTitle.value)).toBe(true);
  for (const input of ['{"parts":[', '{"parts":[]}', '{"parts":[{"text":"- Text."},{"path":"a/b.png","alt":" "}]}',
    '{"text":"- Silent fallback.","parts":[{"text":"- Text."},{"path":"a/b.png","alt":"Photo"}]}']) {
    expect(parseImageDraft(input)).toHaveProperty('refused');
    const parsed = parseImageDraftOption(input);
    expect(Option.isSome(parsed) && 'refused' in parsed.value).toBe(true);
  }
});
