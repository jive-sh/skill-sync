import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { FakeService } from './fakes/fake-fetch.test';
import { pullsPlace, docPlace } from './fakes/places.test';
import { heldIn } from './held';
import { deliveryMessage } from './message';
import { acknowledgementLine } from './protocol';
import { handOver } from './replies';
import type { SourceEvent } from './source/interface';
import { SqliteCommentStore } from './store/impl';
import { readT3Settings, T3 } from './t3';

const root = path.join(import.meta.dir, '../../../.synctest', `watch-replies-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

const event = (over: Partial<SourceEvent>): SourceEvent => ({
  key: 'a'.repeat(24), kind: 'line comment', post: 'line:1', target: { kind: 'pull request', url: 'https://github.com/some-owner/some-repo/pull/1' }, ref: '{}', url: 'https://example.invalid/1',
  title: 'A change', text: '@clanker why is this here?', where: 'src/a.ts line 6', conversation: null, opening: null, acknowledgementLine: null, ...over,
});

// -------------------------------------------------------------------------------------------- what a thread is told

const message = (...events: ReadonlyArray<SourceEvent>) => deliveryMessage({ events, tag: 'clanker' });

test("a delivery holds each comment's link, words, file and line, and the command that replies there", () => {
  const text = message(event({}), event({ key: 'b'.repeat(24), kind: 'comment', url: 'https://example.invalid/2', text: 'and @Clanker this\nover lines', where: null }));
  expect(text).toContain('New comments for you on "A change" (https://github.com/some-owner/some-repo/pull/1)');
  expect(text).toContain(`1. line comment on src/a.ts line 6: https://example.invalid/1\n> clanker why is this here?\nReply with: skill-sync reply ${'a'.repeat(24)} <file holding your words>`);
  expect(text).toContain(`2. comment: https://example.invalid/2\n> and Clanker this\n> over lines\nReply with: skill-sync reply ${'b'.repeat(24)} <file holding your words>`);
  expect(text).toContain('React'.toLowerCase());
  expect(text).not.toContain('approved:');
});

test('a Doc comment carries its conversation, since whoever answers cannot read it', () => {
  const text = message(event({ kind: 'comment', target: { kind: 'project', id: 'p' }, where: 'some words', text: 'and this?', conversation: [{ author: 'The owner', text: 'a question' }, { author: 'agent', text: '🤖: an answer' }, { author: 'The owner', text: 'and this?' }] }));
  expect(text).toContain('1. comment on some words: https://example.invalid/1\nIts conversation so far:\n> The owner: a question\n> agent: 🤖: an answer\nAnd now:\n> and this?\nReply with:');
  expect(text).toContain('They reply "yes" to approve it');
  expect(text).not.toContain('👍');
});

test('an approval says to leave the acknowledgement, make the change and reply; a rejection, to do nothing', () => {
  const approved = message(event({ kind: 'plan approved', text: '🤖: **Plan**\nDo it.' }));
  expect(approved).toContain(`When it is done, reply with: skill-sync reply ${'a'.repeat(24)}`);
  expect(approved).toContain('"🤖: Plan is approved, working on it..." is already posted there. Leave it as it is.');
  const rejected = message(event({ kind: 'plan rejected', text: '🤖: **Plan**\nDo it.' }));
  expect(rejected).toContain('change nothing and post nothing');
  expect(rejected).toContain('Post nothing for this one.');
  expect(rejected).not.toContain('skill-sync reply');
});

test.each(['title', 'text', 'where', 'conversation'] as const)('no delivery holds the bare tag, wherever it comes from: %p', (field) => {
  const words = 'x @clanker @CLANKER &#64;clanker `@clanker` x@clanker.io @clankers';
  const text = message(event({ [field]: field === 'conversation' ? [{ author: '@clanker', text: words }, { author: 'b', text: words }] : words }));
  expect(/(?:@|&#64;)clanker/i.test(text)).toBe(false);
  expect(text.toLowerCase()).toContain('clanker');
});

// -------------------------------------------------------------------------------------------------- telling T3

const ROUTER = 'https://t3.example.invalid/hooks/router-secret';
const PROJECT = 'https://t3.example.invalid/hooks/project-secret';
const t3 = (agents: () => Promise<ReadonlyArray<string>> = async () => ['codex', 'claude']) => {
  const service = new FakeService('https://t3.example.invalid', async () => new Response('ok'));
  // A webhook takes no sign-in of ours.
  service.tokens.add('');
  return { service, t3: new T3({ settings: { router: ROUTER, projects: { 'a-project': PROJECT } }, client: service.client(), availableAgents: agents }) };
};
const tell = (to: T3, target: SourceEvent['target']) => Effect.runPromise(Effect.result(Effect.gen(() => to.tell({ id: 'delivery-1', target, message: 'words' }))));
const told = async (service: FakeService) => ({ url: service.requests[0]!.url, body: await service.requests[0]!.json(), authorization: service.requests[0]!.headers.get('authorization') });

test("a pull request's delivery goes to the router, with the id T3 drops a second one by and the agent that can work", async () => {
  const { service, t3: to } = t3();
  await tell(to, { kind: 'pull request', url: 'https://github.com/o/r/pull/1' });
  expect(await told(service)).toEqual({ url: ROUTER, authorization: null, body: { kind: 'thread-prompt', deliveryId: 'delivery-1', message: 'words', prUrl: 'https://github.com/o/r/pull/1', projectId: '', agent: 'codex' } });
});

test.each([
  { name: 'with a webhook of its own goes straight to its command thread', id: 'a-project', url: PROJECT },
  { name: 'with none goes to the router, by its id', id: 'another', url: ROUTER },
])("a project's delivery $name", async ({ id, url }) => {
  const { service, t3: to } = t3();
  await tell(to, { kind: 'project', id });
  expect(await told(service)).toMatchObject({ url, body: { prUrl: '', projectId: id } });
});

test.each([
  { name: 'none can work', agents: async () => [] },
  { name: 'which can is not known', agents: async () => { throw new Error('no'); } },
])('a delivery goes on where $name', async ({ agents }) => {
  const { service, t3: to } = t3(agents);
  expect(Result.isSuccess(await tell(to, { kind: 'project', id: 'p' }))).toBe(true);
  expect((await told(service)).body).toMatchObject({ agent: '' });
});

test.each([
  { name: 'a refusal', does: { answer: () => new Response('no', { status: 404 }) } },
  { name: 'a fault', does: { answer: () => new Response('', { status: 503 }) } },
  { name: 'no answer', does: 'unreachable' as const },
])('$name of T3 is tried again, and its reason never holds the address', async ({ does }) => {
  const { service, t3: to } = t3();
  service.faults.push({ on: () => true, does });
  const got = await tell(to, { kind: 'project', id: 'a-project' });
  expect(Result.isFailure(got) && got.failure._tag).toBe('ServiceUnavailable');
  expect(JSON.stringify(got)).not.toContain('secret');
});

test.each([
  { name: 'as it is written', text: JSON.stringify({ router: ROUTER, projects: { p: PROJECT } }), ok: true },
  { name: 'with no project of its own', text: JSON.stringify({ router: ROUTER }), ok: true },
  { name: 'with no router', text: '{}', ok: false },
  { name: 'with a mistyped key', text: JSON.stringify({ router: ROUTER, project: {} }), ok: false },
  { name: 'with no address', text: JSON.stringify({ router: 'somewhere' }), ok: false },
  { name: 'that is not JSON', text: ROUTER, ok: false },
])('the T3 file $name', ({ text, ok }) => {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 't3.json');
  fs.writeFileSync(file, text);
  const read = Effect.runSync(Effect.result(readT3Settings(file)));
  expect(Result.isSuccess(read)).toBe(ok);
  if (Result.isFailure(read)) expect(read.failure).not.toContain('secret');
});

test('no T3 file says what it is for', () => {
  const read = Effect.runSync(Effect.result(readT3Settings(path.join(root, 'none.json'))));
  expect(Result.isFailure(read) && read.failure).toContain('names no T3 webhook');
});

// --------------------------------------------------------------------------------------- what a thread hands back

let folders = 0;
const setUp = (over: Partial<SourceEvent>) => {
  folders += 1;
  const store = new SqliteCommentStore(new Database(':memory:'), heldIn(path.join(root, `held-${folders}`)));
  const pulls = pullsPlace().source();
  const doc = docPlace().source();
  const e = event(over);
  const source = e.target.kind === 'project' ? doc : pulls;
  Effect.runSync(Effect.gen(() => store.take({ source: source.id, listing: { events: [{ event: e, before: false }], cursor: '1', watched: [], notes: [] }, classify: () => 'queued', at: 1 })));
  const give = (text: string, key = e.key) => Effect.runSync(handOver({ store, sources: [pulls, doc], tag: 'clanker', now: () => 2 })({ key, text }));
  const kept = (id: string) => Effect.runSync(Effect.gen(() => store.post({ id, now: 3 })));
  return { store, give, kept, source: source.id };
};

test.each([
  { name: 'in a line thread', over: {}, text: 'Because @clanker.', posted: '🤖: Because clanker.' },
  { name: 'in the conversation, with the link to what it answers', over: { kind: 'comment' as const, opening: 'https://example.invalid/1' }, text: 'Because.', posted: '🤖: https://example.invalid/1 Because.' },
  { name: 'a plan', over: {}, text: '**Plan**\nRename it.', posted: '🤖: **Plan**\nRename it.' },
  { name: 'that starts with 🤖: already', over: {}, text: '🤖: Because.', posted: '🤖: Because.' },
])('a reply $name is posted as an agent posts', ({ over, text, posted }) => {
  const { give, kept } = setUp(over);
  const handed = give(text);
  expect('id' in handed && kept(handed.id)).toMatchObject({ purpose: 'reply', text: posted });
});

test('words for an approved plan are a reply of their own, without the acknowledgement\'s hidden line', () => {
  const line = acknowledgementLine('REA_1');
  const { give, kept } = setUp({ kind: 'plan approved', acknowledgementLine: line, opening: 'https://example.invalid/plan' });
  const handed = give('Done in https://example.invalid/commit: renamed it.');
  expect('id' in handed && kept(handed.id)).toMatchObject({ purpose: 'reply', text: '🤖: https://example.invalid/plan Done in https://example.invalid/commit: renamed it.' });
});

test.each([
  { name: 'for a rejected plan', over: { kind: 'plan rejected' as const }, text: 'But I think so.' },
  { name: 'that mix an answer and a plan', over: {}, text: 'Because.\n\n**Plan**\nRename it.' },
  { name: 'that are none', over: {}, text: ' \n' },
  { name: 'too long for a Doc', over: { target: { kind: 'project' as const, id: 'p' } }, text: 'é'.repeat(1022) },
])('words $name are refused, with nothing kept to post', ({ over, text }) => {
  const { store, give } = setUp(over);
  expect('refused' in give(text)).toBe(true);
  expect(Effect.runSync(Effect.gen(() => store.toPost(Infinity)))).toEqual([]);
});

test("after a 👎 no words go into that conversation until they write there again, but the approved plan's Done in still does", () => {
  const { store, give, source } = setUp({});
  const there = (key: string, kind: SourceEvent['kind']) => event({ key, kind, ref: event({}).ref });
  const take = (e: SourceEvent, at: number) => Effect.runSync(Effect.gen(() => store.take({ source, listing: { events: [{ event: e, before: false }], cursor: String(at), watched: [], notes: [] }, classify: () => 'queued', at })));
  take(there('d'.repeat(24), 'plan approved'), 2);
  take(there('b'.repeat(24), 'plan rejected'), 3);
  const rejected = give('Because.');
  expect(rejected).toEqual({ refused: 'the plan was rejected: change nothing and post nothing until their next comment there' });
  expect(give('Done in https://example.invalid/commit.', 'd'.repeat(24))).toHaveProperty('id');
  take(there('c'.repeat(24), 'line comment'), 4);
  expect(give('Because.')).toHaveProperty('id');
  // The 👎 itself takes none, whatever they write after it.
  expect(give('But I think so.', 'b'.repeat(24))).toHaveProperty('refused');
});

test('words for a comment this machine was not told of are refused', () => {
  const { give } = setUp({});
  expect('refused' in give('Because.', 'f'.repeat(24))).toBe(true);
});

test('the longest words a Doc takes are taken', () => {
  const { give, kept } = setUp({ target: { kind: 'project', id: 'p' } });
  const handed = give('x'.repeat(2048 - Buffer.byteLength('🤖: ')));
  expect('id' in handed && Buffer.byteLength(kept(handed.id).text)).toBe(2048);
  expect(Option.isNone(kept('id' in handed ? handed.id : '').posted)).toBe(true);
});
