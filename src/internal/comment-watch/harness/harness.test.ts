import * as acp from '@agentclientprotocol/sdk';
import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Option, Result } from 'effect';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ACP_ADAPTERS } from '../../writer/acp-adapter';
import { claudeWriter } from '../../writer/claude';
import { codexWriter } from '../../writer/codex';
import { WriterError, type AcpLaunch, type InferenceSubscription } from '../../writer/interface';
import { selectWriter } from '../../writer/selection';
import { DraftingDispatcher, DRAFTING_INSTRUCTIONS } from '../dispatch/drafting';
import { OUTSIDE, type IDispatchExperiment } from '../dispatch/experiment';
import type { DispatchRoutes } from '../dispatch/interface';
import { send } from '../dispatch/send';
import { T3Dispatcher } from '../dispatch/t3';
import { docPlace } from '../fakes/places.test';
import { FakeT3 } from '../fakes/fake-t3.test';
import { heldIn } from '../held';
import { harnessFolder, harnessLog, watchDatabase, watchHeld } from '../paths';
import type { SourceEvent } from '../source/interface';
import { SqliteCommentStore } from '../store/impl';
import { SubprocessAcpClient } from './acp';
import { FAKE_AGENT, FAKE_MODEL } from './fake-acp-agent.test';
import { AgentHarness } from './impl';
import { SqliteHarnessLog } from './log';

const folders: string[] = [];
const connections: Database[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
const scratch = () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-harness-'));
  folders.push(folder);
  return folder;
};
const run = <A, E>(f: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(f));
const source = docPlace().source();
const target = { kind: 'project' as const, id: 'p' };
const comment = (key: string, text = 'Which petals of the quincunx are fused?'): SourceEvent => ({
  key, kind: 'comment', post: key, target, ref: JSON.stringify({ commentId: key }), url: 'https://example.invalid/doc',
  title: 'Test', text, where: null, conversation: null, opening: null, acknowledgementLine: null,
});
const harnessOnly: IDispatchExperiment = { assignments: [OUTSIDE, 'harness'], *assignmentOf() { return 'harness'; } };

/** A subscription whose ACP agent is the fake, run with `env`, or `launch` where given. It never writes: the harness only drives its agent. */
const subscription = (tool: string, env: Readonly<Record<string, string>> = {}, launch?: { readonly command: string; readonly args: ReadonlyArray<string> }): InferenceSubscription => ({
  tool, provider: 'claude', model: FAKE_MODEL,
  acpAgent: () => Option.some({ command: launch?.command ?? process.execPath, args: launch?.args ?? [FAKE_AGENT], env: { PATH: process.env['PATH'] ?? '', ...env } }),
  async available() { return { available: true }; },
  *write() { return yield* Effect.fail(new WriterError({ reason: 'the harness never asks a subscription to write' })); },
});

/** A watch folder with its store, and the harness on `subscriptions`, in their order, under a clock the test moves. */
const setUp = (subscriptions: ReadonlyArray<InferenceSubscription>) => {
  const folder = scratch();
  let clock = Date.parse('2026-12-17T12:00:00Z') / 1000;
  const now = () => clock;
  const db = new Database(watchDatabase(folder), { create: true });
  connections.push(db);
  const store = new SqliteCommentStore(db, heldIn(watchHeld(folder)), harnessOnly);
  const log = new SqliteHarnessLog(harnessLog(folder), now);
  const harness = new AgentHarness({
    folder: harnessFolder(folder), log, acp: new SubprocessAcpClient(), selection: selectWriter(subscriptions, now), timeoutMs: 20_000,
  });
  const told = new FakeT3();
  const routes: DispatchRoutes = {
    outside: new T3Dispatcher(told), variants: new Map([['harness', new DraftingDispatcher({ session: harness, sources: [source] })]]), unavailable: new Map(),
  };
  let taken = 0;
  /** A new comment, delivered: its first Tell starts the harness turn, and the Tell it wakes hands the draft over. */
  const draft = async (key: string, text?: string) => {
    await run(() => store.take({
      source: source.id, at: clock, classify: () => 'queued',
      listing: { cursor: String(++taken), notes: [], watched: [], events: [{ event: comment(key, text), before: false, conversation: key }], settles: [] },
    }));
    const queue = (await run(() => store.toDeliver()))[0]!;
    const delivery = await run(() => store.prepare({ target, queue, events: [key], sentBack: [], message: `New comment ${key}: ${text ?? comment(key).text}`, at: clock }));
    let woken!: () => void;
    const ended = new Promise<void>((resolve) => { woken = resolve; });
    const tell = async () => Effect.runPromise(Effect.result(send({ store, routes, sources: [source], tag: 'tag', now })(
      delivery, await run(() => store.deliveryEvents(delivery.id)), () => woken(),
    )));
    const started = await tell();
    expect(Result.isSuccess(started) && started.success).toBe('waiting');
    await ended;
    const told = await tell();
    if (Result.isSuccess(told)) await run(() => store.recordTold({ id: delivery.id, at: clock }));
    return { delivery, told };
  };
  const logRows = <A>(sql: string): ReadonlyArray<A> => {
    const opened = new Database(harnessLog(folder), { readonly: true });
    try { return opened.query(sql).all() as ReadonlyArray<A>; } finally { opened.close(); }
  };
  const drafts = async () => (await Promise.all((await run(() => store.toPost(clock + 3600))).map((id) => run(() => store.post({ id, now: clock })))))
    .map((post) => post.text);
  return { folder, db, store, log, told, draft, logRows, drafts, later: (seconds: number) => { clock += seconds; } };
};

test('the harness drafts a reply through an ACP agent, keeping every message of the turn verbatim, and finds a turn by full-text search', async () => {
  const reply = '- Zygomorphic flowers have petals fused in one plane.';
  const { draft, logRows, drafts, log, told, db } = setUp([subscription('claude:.claude-a', { FAKE_ACP_REPLY: reply })]);
  const { delivery, told: result } = await draft('a');
  expect(Result.isSuccess(result) && result.success).toBe('accepted');
  expect(await drafts()).toEqual([`🤖: ${reply}`]);
  expect(told.posts).toEqual([]);

  expect(logRows('SELECT delivery, subscription FROM sessions')).toEqual([{ delivery: delivery.id, subscription: 'claude:.claude-a' }]);
  const messages = logRows<{ direction: string; message: string }>('SELECT direction, message FROM messages ORDER BY position').map((m) => ({ direction: m.direction, message: JSON.parse(m.message) }));
  const sent = (method: string) => messages.find((m) => m.direction === 'sent' && m.message.method === method)?.message;
  const received = (method: string) => messages.filter((m) => m.direction === 'received' && m.message.method === method).map((m) => m.message);
  // The prompt went as the delivery's message, word for word, the drafting rules as the session's system prompt.
  expect(sent('session/prompt').params.prompt).toEqual([{ type: 'text', text: delivery.message }]);
  expect(sent('session/new').params).toEqual({ cwd: expect.stringContaining('/harness/sessions/'), mcpServers: [], systemPrompt: { mode: 'append', content: [{ type: 'text', text: DRAFTING_INSTRUCTIONS }] } });
  // No file system or terminal was offered, the subscription's model was picked, and the agent's permission request was refused.
  expect(sent('initialize').params.clientCapabilities).toEqual({});
  expect(sent('session/set_config_option').params).toEqual({ sessionId: 'fake-session', configId: 'model', value: FAKE_MODEL });
  const permission = received('session/request_permission')[0];
  expect(messages.find((m) => m.direction === 'sent' && m.message.id === permission.id && m.message.result !== undefined)?.message.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
  // The reply came in two chunks, each kept as it came.
  expect(received('session/update').map((m) => m.params.update)).toEqual([
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, Math.floor(reply.length / 2)) } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(Math.floor(reply.length / 2)) } },
  ]);
  expect(messages.at(-1)).toMatchObject({ direction: 'received', message: { result: { stopReason: 'end_turn' } } });

  const byComment = await run(() => log.search({ query: 'quincunx', limit: 10 }));
  expect(byComment.map((m) => ({ direction: m.direction, delivery: m.delivery, method: JSON.parse(m.message).method }))).toEqual([{ direction: 'sent', delivery: delivery.id, method: 'session/prompt' }]);
  expect(byComment[0]!.snippet).toContain('[quincunx]');
  const byReply = await run(() => log.search({ query: 'zygomorphic', limit: 10 }));
  expect(byReply).toHaveLength(1);
  expect(JSON.parse(byReply[0]!.message).params.update.content.text).toContain('Zygomorphic');
  expect(await run(() => log.search({ query: 'nonexistentword', limit: 10 }))).toEqual([]);
  // The watch's own database holds no part of the log.
  expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('sessions', 'messages', 'messages_search')").all()).toEqual([]);
}, 30_000);

test('a usage limit moves the draft to the next subscription in order, which is skipped until the reset the agent gave', async () => {
  const resetsAt = '2026-12-17T18:00:00.000Z';
  const { draft, logRows, drafts, later } = setUp([
    subscription('claude:.claude-a', { FAKE_ACP_QUOTA_RESETS_AT: resetsAt }),
    subscription('codex:.codex', { FAKE_ACP_REPLY: '- Gentian blue answers it.' }),
  ]);
  const sessions = () => logRows<{ subscription: string }>('SELECT subscription FROM sessions ORDER BY rowid').map((s) => s.subscription);
  const first = await draft('a');
  expect(Result.isSuccess(first.told) && first.told.success).toBe('accepted');
  expect(await drafts()).toEqual(['🤖: - Gentian blue answers it.']);
  expect(sessions()).toEqual(['claude:.claude-a', 'codex:.codex']);
  // The limited agent's refusal is in the log, as it answered.
  const refusal = logRows<{ message: string }>("SELECT m.message FROM messages m JOIN sessions s USING (session) WHERE s.subscription = 'claude:.claude-a' AND m.direction = 'received'")
    .map((m) => JSON.parse(m.message)).find((m) => m.error !== undefined);
  expect(refusal.error).toEqual({ code: -32003, message: '5-hour limit reached', data: { resetsAt } });
  // Until its reset, the limited subscription is not started again.
  later(3600);
  await draft('b');
  expect(sessions()).toEqual(['claude:.claude-a', 'codex:.codex', 'codex:.codex']);
  // After it, it is tried first again.
  later(6 * 3600);
  await draft('c');
  expect(sessions()).toEqual(['claude:.claude-a', 'codex:.codex', 'codex:.codex', 'claude:.claude-a', 'codex:.codex']);
}, 30_000);

test('an agent that will not start, or dies before it initializes, moves the draft to the next subscription with no hold', async () => {
  const { draft, logRows, drafts } = setUp([
    subscription('claude:.claude-missing', {}, { command: '/nonexistent/claude-agent-acp', args: [] }),
    subscription('claude:.claude-dying', {}, { command: process.execPath, args: ['-e', 'process.exit(3)'] }),
    subscription('codex:.codex', { FAKE_ACP_REPLY: '- Petals open at dawn.' }),
  ]);
  const sessions = () => logRows<{ subscription: string }>('SELECT subscription FROM sessions ORDER BY rowid').map((s) => s.subscription);
  await draft('a');
  expect(await drafts()).toEqual(['🤖: - Petals open at dawn.']);
  expect(sessions()).toEqual(['claude:.claude-missing', 'claude:.claude-dying', 'codex:.codex']);
  // Neither is held: each is tried again on the next draft.
  await draft('b');
  expect(sessions()).toEqual(['claude:.claude-missing', 'claude:.claude-dying', 'codex:.codex', 'claude:.claude-missing', 'claude:.claude-dying', 'codex:.codex']);
}, 30_000);

/** This checkout: skill-sync's own install when it runs from source, as the tests do. */
const CHECKOUT = path.resolve(import.meta.dir, '../../../..');
/** The script `command` runs, from this checkout's install of `packageName`, as its manifest names it. */
const installedScript = (input: { readonly packageName: string; readonly command: string }) => {
  const folder = fs.realpathSync(path.join(CHECKOUT, 'node_modules', input.packageName));
  return path.join(folder, JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf-8')).bin[input.command]);
};
/** Each adapter skill-sync ships, and the subscription that starts it, built where `home` names the home folder. */
const ADAPTERS = [
  { ...ACP_ADAPTERS.claude, subscription: 'claudeWriter({ claudeCommand: join(home, "claude"), claudeConfigDir: join(home, ".claude-test"), model: "m", scratch: join(home, "scratch"), tool: "claude:.claude-test" })' },
  { ...ACP_ADAPTERS.codex, subscription: 'codexWriter({ home, scratch: join(home, "scratch"), account: join(home, ".codex"), model: "m", tool: "codex:.codex", command: join(home, "codex") })' },
];

test.skipIf(process.platform === 'win32').each(ADAPTERS)(
  'the $command adapter starts from skill-sync\'s own install on the node an installer put in the home folder, though the service manager PATH has neither',
  async ({ packageName, command, subscription }) => {
    const home = scratch();
    const serviceBin = path.join(home, 'service-bin');
    const shellBin = path.join(home, 'shell-bin');
    const nodeBin = path.join(home, '.local', 'bin');
    for (const folder of [serviceBin, shellBin, nodeBin]) fs.mkdirSync(folder, { recursive: true });
    // This node runs the fake agent, whatever script it is given.
    fs.writeFileSync(path.join(nodeBin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'shell'), `#!/bin/sh\necho "PATH=${shellBin}"\n`, { mode: 0o755 });
    // The daemon as a service manager starts it: a PATH with nothing on it, and the user's login shell.
    const printed = spawnSync(process.execPath, ['-e', [
      'import { join } from "node:path";',
      `import { claudeWriter } from ${JSON.stringify(path.join(import.meta.dir, '../../writer/claude.ts'))};`,
      `import { codexWriter } from ${JSON.stringify(path.join(import.meta.dir, '../../writer/codex.ts'))};`,
      'const home = process.env.HOME;',
      `const launch = ${subscription}.acpAgent();`,
      'console.log(JSON.stringify(launch._tag === "Some" ? launch.value : null));',
    ].join('\n')], { env: { PATH: serviceBin, SHELL: path.join(home, 'shell'), HOME: home }, encoding: 'utf-8' });
    expect({ status: printed.status, stderr: printed.stderr }).toMatchObject({ status: 0 });
    const launch: AcpLaunch = JSON.parse(printed.stdout);
    // The adapter is skill-sync's own, on the node found, whose folder goes first on its PATH: then the daemon's, then the shell's.
    expect(launch).toMatchObject({ command: path.join(nodeBin, 'node'), args: [installedScript({ packageName, command })] });
    expect(launch.env['PATH']).toBe([nodeBin, serviceBin, shellBin].join(':'));
    const reply = await run(() => new SubprocessAcpClient().draft({
      launch, cwd: home, instructions: DRAFTING_INSTRUCTIONS, message: 'Which petals are fused?', model: FAKE_MODEL, timeoutMs: 20_000, record: () => {},
    }));
    expect(reply).toBe('- The fake agent answered.');
  },
  30_000,
);

/** What `launch`'s agent answers to ACP's `initialize`. The agent and whatever it started are stopped after. */
const initialized = async (input: { readonly launch: AcpLaunch; readonly cwd: string }) => {
  const { launch } = input;
  const child = spawn(launch.command, [...launch.args], { cwd: input.cwd, env: { ...launch.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let said = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { said = (said + chunk).slice(-4096); });
  child.stdin.on('error', () => {});
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  try {
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    return await acp.client({ name: 'skill-sync test' }).connectWith(stream, (ctx) => ctx.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'skill-sync test', version: '0' },
    }));
  } catch (e) {
    throw new Error(`the agent did not initialize: ${String(e)}; it said: ${said}`);
  } finally {
    // Its stdin ending stops each adapter, and the Codex it started; whatever is left of its process group goes after.
    child.stdin.end();
    await Promise.race([closed, Bun.sleep(5_000)]);
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* The group is gone already. */ }
  }
};

test.skipIf(process.platform === 'win32').each([
  { ...ACP_ADAPTERS.claude, subscription: (home: string) => claudeWriter({ claudeCommand: path.join(home, 'claude'), claudeConfigDir: path.join(home, '.claude-test'), model: 'm', scratch: path.join(home, 'scratch'), tool: 'claude:.claude-test' }) },
  { ...ACP_ADAPTERS.codex, subscription: (home: string) => codexWriter({ home, scratch: path.join(home, 'scratch'), account: path.join(home, '.codex'), model: 'm', tool: 'codex:.codex', command: path.join(home, 'codex') })! },
])('a fresh install of skill-sync starts its $command, installed nowhere else, and it answers ACP\'s initialize on this machine\'s node', async ({ packageName, command, subscription }) => {
  const home = scratch();
  // The account folders, as a configured subscription has them: Codex refuses a CODEX_HOME that does not exist.
  for (const account of ['.claude-test', '.codex']) fs.mkdirSync(path.join(home, account));
  // Nothing outside skill-sync's own install provides the adapter: no folder on the PATH but this checkout's own (`bun
  // run` puts its `node_modules/.bin` there), and none of the folders global installs put commands in.
  const globalFolders = ['/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.bun', 'bin'), path.join(os.homedir(), '.npm-global', 'bin')];
  expect([...(process.env['PATH'] ?? '').split(':'), ...globalFolders]
    .filter((folder) => folder !== '' && !folder.startsWith(CHECKOUT) && fs.existsSync(path.join(folder, command)))).toEqual([]);
  const launch = Option.getOrThrow(subscription(home).acpAgent());
  expect(launch.args).toEqual([installedScript({ packageName, command })]);
  const answer = await initialized({ launch, cwd: home });
  expect(answer.protocolVersion).toBe(acp.PROTOCOL_VERSION);
}, 60_000);

test.skipIf(process.platform === 'win32').each([
  { layout: 'beside skill-sync, as bun and pnpm install globally', adapters: path.join('node_modules', '@agentclientprotocol') },
  { layout: 'inside skill-sync\'s own folder, as npm installs globally', adapters: path.join('node_modules', '@jive-sh', 'skill-sync', 'node_modules', '@agentclientprotocol') },
])('a compiled skill-sync finds each adapter it ships where the package manager put it, $layout, and nowhere else', ({ adapters }) => {
  const root = scratch();
  // Run from a folder of its own, as the service manager starts the daemon: nothing is found from where it runs.
  const elsewhere = scratch();
  const executable = path.join(root, 'node_modules', '@jive-sh', 'skill-sync', 'bin', 'skill-sync-daemon');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  // Compiled as skill-sync is, so the code that looks is inside the executable, not on disk.
  const entry = path.join(root, 'probe.ts');
  fs.writeFileSync(entry, [
    `import { findDependencyScript } from ${JSON.stringify(path.join(CHECKOUT, 'src', 'internal', 'agents', 'command.ts'))};`,
    `const found = ${JSON.stringify(Object.values(ACP_ADAPTERS))}.map((adapter) => findDependencyScript(adapter));`,
    'console.log(JSON.stringify(found.map((script) => (script._tag === "Some" ? script.value : null))));',
  ].join('\n'));
  const built = spawnSync(process.execPath, ['build', '--compile', entry, '--outfile', executable], { encoding: 'utf-8' });
  expect({ status: built.status, stderr: built.stderr }).toMatchObject({ status: 0 });
  // Each run is a process of its own: Bun keeps what it resolved for the life of a process.
  const found = (): ReadonlyArray<string | null> => {
    const ran = spawnSync(executable, [], { cwd: elsewhere, encoding: 'utf-8' });
    expect({ status: ran.status, stderr: ran.stderr }).toMatchObject({ status: 0 });
    return JSON.parse(ran.stdout);
  };
  expect(found()).toEqual([null, null]);
  fs.mkdirSync(path.join(root, adapters), { recursive: true });
  for (const adapter of Object.values(ACP_ADAPTERS)) {
    fs.symlinkSync(fs.realpathSync(path.join(CHECKOUT, 'node_modules', adapter.packageName)), path.join(root, adapters, path.basename(adapter.packageName)));
  }
  expect(found().map((script) => (script === null ? null : fs.realpathSync(script)))).toEqual(Object.values(ACP_ADAPTERS).map(installedScript));
}, 120_000);

test('skill-sync\'s package depends on each adapter it starts, at the exact version a fresh install brings', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(CHECKOUT, 'package.json'), 'utf-8'));
  for (const { packageName } of Object.values(ACP_ADAPTERS)) {
    const pinned: string = manifest.dependencies[packageName];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.devDependencies[packageName]).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(CHECKOUT, 'node_modules', packageName, 'package.json'), 'utf-8')).version).toBe(pinned);
  }
});

test('with every subscription at its limit the turn fails with each reason, and a retry checks its receipt instead of running it again', async () => {
  const { draft, logRows } = setUp([
    subscription('claude:.claude-a', { FAKE_ACP_QUOTA_RESETS_AT: '2026-12-17T18:00:00.000Z' }),
    subscription('codex:.codex', { FAKE_ACP_QUOTA_RESETS_AT: '2026-12-17T20:00:00.000Z' }),
  ]);
  const { told } = await draft('a');
  expect(Result.isFailure(told) && told.failure).toMatchObject({ _tag: 'ServiceUnavailable', service: 'agent harness' });
  const reason = Result.isFailure(told) ? (told.failure as { reason: string }).reason : '';
  expect(reason).toContain('the original turn failed, and no turn is repeated');
  expect(reason).toContain('claude:.claude-a usage limit: 5-hour limit reached; retry at 2026-12-17T18:00:00.000Z');
  expect(reason).toContain('codex:.codex usage limit: 5-hour limit reached; retry at 2026-12-17T20:00:00.000Z');
  expect(logRows('SELECT subscription FROM sessions')).toHaveLength(2);
}, 30_000);

test('deleting the harness log leaves the watch database untouched, and the next turn makes the log again', async () => {
  const { folder, db, draft, logRows, drafts } = setUp([subscription('claude:.claude-a', { FAKE_ACP_REPLY: '- Sepals guard the bud.' })]);
  await draft('a');
  // Nothing but the log is written to its file.
  expect(logRows<{ name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'messages_search_%' ORDER BY name").map((t) => t.name))
    .toEqual(['messages', 'messages_search', 'sessions']);
  const watchTables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
  const snapshot = () => Object.fromEntries(watchTables.map((name) => [name, db.query(`SELECT * FROM "${name}"`).all()]));
  const before = snapshot();
  expect(before['comment_posts']).toHaveLength(1);
  for (const file of fs.readdirSync(folder).filter((name) => name.startsWith('harness-log.db'))) fs.rmSync(path.join(folder, file));
  expect(fs.existsSync(harnessLog(folder))).toBe(false);
  expect(snapshot()).toEqual(before);
  expect(await drafts()).toEqual(['🤖: - Sepals guard the bud.']);
  await draft('b');
  expect(logRows('SELECT session FROM sessions')).toHaveLength(1);
  expect(await drafts()).toEqual(['🤖: - Sepals guard the bud.', '🤖: - Sepals guard the bud.']);
}, 30_000);
