/** The Slack harness commands from the message an agent posts to the result it reads, over a fake Slack and a real workflow directory. */
import { afterEach, expect, test } from 'bun:test';
import { Array, Effect, Option, Schema, String as EffectString } from 'effect';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { commentWatchPlatform } from '../comment-watch/platform';
import { SlackApi, type Message } from '../slack/api';
import { CHANNEL, FakeSlack, tokens } from '../slack/fake-slack.test';
import { workflowDirectory, type WorkflowEvent } from '../workflows';
import { harnessChannels } from './channel';
import { hostCommands, startHarnessCommands } from './host';
import { commandsFolder } from './paths';
import { runCommand, type MachineWorkflows } from './run';
import { commandIn } from './syntax';

const NAME = 'Publish change';
const ID = 'test-mac.publish-change';
const SUBMIT = `workflows_submit_event ${ID} submit one\n{"title": "A change"}`;
/** Longer than a channel rests after a failure. */
const REST_MS = 30_000;
/** Longer than a thread is read again after its newest message. */
const QUIET_MS = 60_000;

type Host = Awaited<ReturnType<typeof hostCommands>>;
const homes: string[] = [];
const hosts = new Set<Host>();
const stop = async (host: Host) => {
  hosts.delete(host);
  await host.stop();
};
afterEach(async () => {
  for (const host of hosts) await stop(host);
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const temporary = () => {
  const home = mkdtempSync(join(tmpdir(), 'harness-commands-'));
  homes.push(home);
  return home;
};
const until = async (holds: () => boolean) => {
  for (let n = 0; n < 1000 && !holds(); n++) await Bun.sleep(5);
  expect(holds()).toBeTrue();
};

function fixture() {
  const home = temporary();
  const slack = new FakeSlack();
  slack.agents.set('UCLAUDE', 'BCLAUDE');
  const clock = { now: 0 };
  const platform = commentWatchPlatform(home);
  platform.steps.defineWorkflow({ at: import.meta.path, item: null, description: 'Publishes a change.', steps: () => [], graph: () => [] })(
    NAME, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
  const submissions: string[] = [];
  const event: { submit: WorkflowEvent['submit'] } = { submit: async () => ({ queued: true }) };
  const fields = z.strictObject({ title: z.string() });
  const directory = workflowDirectory('A'.repeat(43), [{ platform, events: [{
    workflow: NAME, event: 'submit', description: 'Submits a change.', schema: async () => z.toJSONSchema(fields),
    validate: (given) => fields.parse(given),
    submit: (input) => {
      submissions.push(input.requestId);
      return event.submit(input);
    },
  }] }]);
  const signedIn: MachineWorkflows = { machineId: 'test-mac', use: (work) => work(directory) };
  const session = { maybeWorkflows: Option.some(signedIn) };

  const start = async (threads: ReadonlyArray<string> = []) => {
    const host = await hostCommands({
      home, channels: [{ channel: CHANNEL, botUsers: ['UCLAUDE'], threads }], workflows: () => session.maybeWorkflows,
      // Every call finds its method's pace kept.
      api: new SlackApi({ client: slack.client(), tokens, now: () => clock.now += 1200 }),
    });
    hosts.add(host);
    await host.runtime.runPromise(Effect.void);
    return host;
  };
  /** A host that has read the channel once, and so answers what is said from here on. */
  const started = async (threads: ReadonlyArray<string> = []) => {
    const host = await start(threads);
    await host.turn();
    return host;
  };
  const ask = (text: string, more: Omit<Partial<Message>, 'ts'> = {}) => slack.say({ user: 'UCLAUDE', bot_id: 'BCLAUDE', text, ...more });
  return { home, slack, clock, platform, submissions, event, session, signedIn, start, started, ask };
}
const readsOfThreads = (slack: FakeSlack) => slack.requests.filter(({ url }) => url.includes('/api/conversations.replies')).length;
const decodeResult = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeActivity = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({
  runtime: Schema.Struct({
    workflow: Schema.Struct({
      windows: Schema.Struct({ '1': Schema.Struct({ completed: Schema.NullOr(Schema.Number) }) }),
    }),
  }),
  workflow: Schema.Struct({ steps: Schema.Array(Schema.Unknown) }),
})));
/** The JSON under the first line of a result. */
const valueIn = (text: string): unknown => decodeResult(text.slice(text.indexOf('\n') + 1).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));

test('each command of the configured agent in the configured channel is answered in its thread with a mention', async () => {
  const { slack, platform, submissions, started, ask } = fixture();
  await Effect.runPromise(platform.tasks.recordListing({ workflow: NAME, work: { lines: [{ label: 'queue', items: ['a change'] }], waits: [] }, everyItem: false }));
  const task = Option.getOrThrow(Array.head(await Effect.runPromise(platform.tasks.taskSummaries({ workflow: NAME }))));
  const host = await started();
  const root = slack.say({ user: 'UAGENT', bot_id: 'BAGENT', text: 'A request' });
  const answerTo = async (text: string) => {
    ask(text, { thread_ts: root });
    const before = slack.posts.length;
    await host.turn();
    expect(slack.posts).toHaveLength(before + 1);
    const post = Option.getOrThrow(Array.last(slack.posts));
    expect(post).toMatchObject({ channel: CHANNEL, thread_ts: root, reply_broadcast: false });
    const [name] = EffectString.split(text, ' ');
    expect(post.text).toStartWith(`<@UCLAUDE> ${name} succeeded.\n`);
    return valueIn(post.text);
  };
  expect(await answerTo('workflows_list')).toEqual([{ workflow: ID, name: NAME, description: 'Publishes a change.' }]);
  expect(await answerTo(`workflows_describe ${ID}`)).toMatchObject({ name: NAME, events: [{ event: 'submit', description: 'Submits a change.' }] });
  expect(await answerTo(`workflows_list_tasks ${ID} 5`)).toMatchObject([{ task: String(task.id) }]);
  expect(await answerTo(`workflows_get_task ${ID} ${task.id}`)).toMatchObject({ task: String(task.id) });
  expect(submissions).toEqual([]);
  expect(await answerTo(SUBMIT)).toEqual({ queued: true });
  expect(submissions).toHaveLength(1);
  await host.turn();
  expect(slack.posts).toHaveLength(5);
  const directory = workflowDirectory('test', []);
  const request = { type: 'workflowActivityRequest', workflow: 'Answer harness command', id: 'read' };
  const frame = Option.getOrThrow(Option.fromUndefinedOr(await directory.activityMessage(request, host.platform)));
  expect(frame).not.toContain('UCLAUDE');
  expect(frame).not.toContain('A change');
  const snapshot = await Effect.runPromise(decodeActivity(frame));
  expect(snapshot.runtime.workflow.windows['1'].completed).toBe(5);
  expect(snapshot.workflow.steps).toMatchObject([
    { kind: 'code', effects: [{ op: 'event', resource: 'workflow', name: 'submitted event' }] },
    { kind: 'code', effects: [{ op: 'action', resource: 'Slack thread', name: 'post result' }] },
  ]);
});

test('a command that starts a thread is answered under it, and two in one turn in the order they were posted', async () => {
  const { slack, started, ask } = fixture();
  const host = await started();
  const first = ask('workflows_list');
  const second = ask(`workflows_describe ${ID}`);
  await host.turn();
  expect(slack.posts.map(({ thread_ts }) => thread_ts)).toEqual([first, second]);
});

test('overlapping polls share the same turn and submit once', async () => {
  const { slack, submissions, started, ask } = fixture();
  const host = await started();
  ask(SUBMIT);
  const turn = host.turn();
  expect(host.turn()).toBe(turn);
  await turn;
  expect(submissions).toHaveLength(1);
  expect(slack.posts).toHaveLength(1);
});

test('nobody but the configured agent runs a command', async () => {
  const { slack, submissions, started, ask } = fixture();
  const host = await started();
  const root = slack.say({ user: 'UAGENT', bot_id: 'BAGENT', text: 'A request' });
  for (const author of [
    { user: 'UPERSON', bot_id: '' }, { user: 'UOTHER', bot_id: 'BOTHER' }, { user: 'UCLAUDE', bot_id: 'BOTHER' },
    { user: 'UOTHER', bot_id: 'BCLAUDE' }, { user: 'UAGENT', bot_id: 'BAGENT' },
  ]) ask(SUBMIT, { ...author, thread_ts: root });
  await host.turn();
  await host.turn();
  expect(submissions).toEqual([]);
  expect(slack.posts).toEqual([]);
  ask(SUBMIT, { thread_ts: root });
  await host.turn();
  expect(submissions).toHaveLength(1);
});

test('no channel but the configured one is read', async () => {
  const { slack, started, ask } = fixture();
  const host = await started();
  const root = slack.say({ text: 'A request' });
  ask('workflows_list', { thread_ts: root });
  await host.turn();
  const asked = slack.requests.flatMap(({ url }) => Option.toArray(Option.fromNullOr(new URL(url).searchParams.get('channel'))));
  expect(asked.length).toBeGreaterThan(0);
  expect(new Set(asked)).toEqual(new Set([CHANNEL]));
});

test('what was said before the channel was first read is no command to this machine', async () => {
  const { slack, submissions, start, ask } = fixture();
  ask(SUBMIT);
  const host = await start();
  await host.turn();
  await host.turn();
  expect(submissions).toEqual([]);
  expect(slack.posts).toEqual([]);
});

test('a result whose post lost its answer is neither run nor posted again', async () => {
  const { slack, clock, submissions, started, ask } = fixture();
  const host = await started();
  ask(SUBMIT);
  slack.faults.push({ on: (request) => request.url.endsWith('/api/chat.postMessage'), does: 'lost' });
  await host.turn();
  clock.now += REST_MS;
  await host.turn();
  await host.turn();
  expect(submissions).toHaveLength(1);
  expect(slack.posts).toHaveLength(1);
});

test('a result that could not be posted is tried again after a rest, as the same request', async () => {
  const { slack, clock, submissions, started, ask } = fixture();
  const host = await started();
  ask(SUBMIT);
  slack.faults.push({ on: (request) => request.url.endsWith('/api/chat.postMessage'), does: 'unreachable' });
  await host.turn();
  expect(submissions).toHaveLength(1);
  const before = slack.requests.length;
  await host.turn();
  expect(slack.requests).toHaveLength(before);
  clock.now += REST_MS;
  await host.turn();
  expect(slack.posts).toHaveLength(1);
  expect(Option.getOrThrow(Array.head(slack.posts)).text).toStartWith('<@UCLAUDE> workflows_submit_event succeeded.');
  expect(new Set(submissions).size).toBe(1);
});

test('a stop waits for no command, and the next start runs it again as the same request, with one post', async () => {
  const { slack, submissions, event, started, start, ask } = fixture();
  const host = await started();
  event.submit = () => new Promise(() => {});
  ask(SUBMIT);
  const turn = host.turn().catch(() => {});
  await until(() => submissions.length === 1);
  await stop(host);
  await turn;
  expect(slack.posts).toEqual([]);
  event.submit = async () => ({ queued: true });
  const next = await start();
  await next.turn();
  await next.turn();
  expect(slack.posts).toHaveLength(1);
  expect(submissions).toHaveLength(2);
  expect(new Set(submissions).size).toBe(1);
});

test('a restart answers nothing again', async () => {
  const { slack, submissions, started, start, ask } = fixture();
  const host = await started();
  ask(SUBMIT);
  await host.turn();
  await stop(host);
  const next = await start();
  await next.turn();
  await next.turn();
  expect(submissions).toHaveLength(1);
  expect(slack.posts).toHaveLength(1);
});

test('a machine that is signed out reads nothing, and answers once it is signed in', async () => {
  const { slack, session, signedIn, started, ask } = fixture();
  const host = await started();
  session.maybeWorkflows = Option.none();
  ask('workflows_list');
  const before = slack.requests.length;
  await host.turn();
  expect(slack.requests).toHaveLength(before);
  session.maybeWorkflows = Option.some(signedIn);
  await host.turn();
  expect(slack.posts).toHaveLength(1);
});

test('signing out during a turn leaves the next command unanswered until sign-in', async () => {
  const { slack, clock, session, signedIn, event, submissions, started, ask } = fixture();
  const host = await started();
  event.submit = async () => {
    session.maybeWorkflows = Option.none();
    return { queued: true };
  };
  const first = ask(SUBMIT);
  const second = ask('workflows_list');
  await host.turn();
  expect(slack.posts.map(({ thread_ts }) => thread_ts)).toEqual([first]);
  session.maybeWorkflows = Option.some(signedIn);
  clock.now += REST_MS;
  await host.turn();
  expect(slack.posts.map(({ thread_ts }) => thread_ts)).toEqual([first, second]);
  expect(submissions).toHaveLength(1);
});

test.each([
  { name: 'an incomplete submission', text: `workflows_submit_event ${ID} submit`, reason: 'It takes a workflow ID, an event and a request ID.' },
  { name: 'a submission to another machine', text: SUBMIT.replace('test-mac', 'other-mac'), reason: 'This computer is test-mac, and it runs only the workflows whose IDs start with "test-mac."' },
])('$name is refused before opening the workflow directory', async ({ text, reason }) => {
  const answer = await runCommand({
    command: Option.getOrThrow(commandIn(text)), request: { id: '2', clientId: 'slack:C1:1' },
    workflows: { machineId: 'test-mac', use: () => { throw new Error('The directory must stay closed'); } },
    signal: new AbortController().signal,
  });
  expect(answer).toStartWith(`workflows_submit_event was not run. ${reason}`);
});

test.each([
  { name: 'blank message ID', id: ' ', clientId: 'slack:C1:1' },
  { name: 'oversized message ID', id: 'x'.repeat(257), clientId: 'slack:C1:1' },
  { name: 'blank client ID', id: '2', clientId: '' },
  { name: 'oversized client ID', id: '2', clientId: 'x'.repeat(257) },
])('a $name gives no workflow reply and cannot submit', async ({ id, clientId }) => {
  const { signedIn, submissions } = fixture();
  const answer = await runCommand({
    command: Option.getOrThrow(commandIn(SUBMIT)), request: { id, clientId },
    workflows: signedIn, signal: new AbortController().signal,
  });
  expect(answer).toBe('workflows_submit_event was not run. The request is not one a workflow takes.');
  expect(submissions).toEqual([]);
});

test.each([
  { name: 'a malformed command', text: `workflows_get_task ${ID}`, answer: 'workflows_get_task was not run. It takes a workflow ID and one task ID. Write it as:\nworkflows_get_task &lt;workflow ID&gt; &lt;task ID&gt;' },
  { name: 'a workflow of another computer', text: 'workflows_describe other-mac.publish-change', answer: 'workflows_describe was not run. This computer is test-mac, and it runs only the workflows whose IDs start with "test-mac."' },
  { name: 'an oversized event request ID', text: SUBMIT.replace(' submit one', ' submit ' + 'x'.repeat(257)), answer: 'workflows_submit_event failed. Invalid request arguments.' },
  { name: 'an unknown event', text: SUBMIT.replace(' submit one', ' unknown one'), answer: 'workflows_submit_event failed. Unknown workflow event.' },
  { name: 'a workflow this computer has not', text: 'workflows_describe test-mac.other', answer: 'workflows_describe failed. Unknown or ambiguous workflow on this machine.' },
  { name: 'fields the event does not take', text: `workflows_submit_event ${ID} submit one\n{"name": "A change"}`, answer: 'workflows_submit_event failed. Invalid request arguments.' },
])('$name is answered with what is wrong, and submits nothing', async ({ text, answer }) => {
  const { slack, submissions, started, ask } = fixture();
  const host = await started();
  ask(text);
  await host.turn();
  expect(slack.posts.map((post) => post.text)).toEqual([`<@UCLAUDE> ${answer}`]);
  expect(submissions).toEqual([]);
});

test('a request ID takes one set of fields', async () => {
  const { slack, submissions, started, ask } = fixture();
  const host = await started();
  const root = slack.say({ text: 'A request' });
  ask(SUBMIT, { thread_ts: root });
  ask(SUBMIT.replace('A change', 'Another change'), { thread_ts: root });
  await host.turn();
  expect(submissions).toHaveLength(1);
  expect(Option.getOrThrow(Array.get(slack.posts, 1)).text).toContain('workflows_submit_event failed. Request ID already bound to a different submission.');
});

test.each([
  { name: 'is false', result: false, says: 'workflows_submit_event succeeded.\nfalse' },
  { name: 'is zero', result: 0, says: 'workflows_submit_event succeeded.\n0' },
  { name: 'has fields', result: { queued: true }, says: 'workflows_submit_event succeeded.\n{\n  "queued": true\n}' },
  { name: 'fits', result: 'x'.repeat(30_000), says: 'workflows_submit_event succeeded.\n' },
  { name: 'is too long', result: 'x'.repeat(40_000), says: 'workflows_submit_event succeeded, but its result is longer than a Slack message can hold.' },
  { name: 'is too long once Slack escapes it', result: '&'.repeat(10_000), says: 'workflows_submit_event succeeded, but its result is longer than a Slack message can hold.' },
])('a result that $name is answered', async ({ result, says }) => {
  const { slack, event, started, ask } = fixture();
  event.submit = async () => result;
  const host = await started();
  ask(SUBMIT);
  await host.turn();
  expect(slack.posts).toHaveLength(1);
  expect(Option.getOrThrow(Array.head(slack.posts)).text).toStartWith('<@UCLAUDE> ' + says);
});

test('a fixed thread is read when the channel no longer lists it', async () => {
  const { slack, start, ask } = fixture();
  const root = slack.say({ text: 'The harness thread' });
  ask(SUBMIT, { thread_ts: root });
  // The fake lists the two newest.
  for (const text of ['one', 'two', 'three']) slack.say({ text });
  const host = await start([root]);
  await host.turn();
  expect(slack.posts).toEqual([]);
  ask('workflows_list', { thread_ts: root });
  await host.turn();
  expect(slack.posts).toHaveLength(1);
  expect(Option.getOrThrow(Array.head(slack.posts)).thread_ts).toBe(root);
});

test('a message edited into a command is answered', async () => {
  const { slack, started, ask } = fixture();
  const host = await started();
  const ts = ask('Working on it');
  await host.turn();
  expect(slack.posts).toEqual([]);
  const at = Option.getOrThrow(Array.findFirstIndex(slack.messages, (message) => message.ts === ts));
  slack.messages[at] = { ...Option.getOrThrow(Array.get(slack.messages, at)), text: 'workflows_list' };
  await host.turn();
  expect(slack.posts).toHaveLength(1);
});

test('a thread nothing is said in is not read again until something is', async () => {
  const { slack, clock, started, ask } = fixture();
  const host = await started();
  const root = slack.say({ text: 'A request' });
  slack.say({ text: 'A reply', thread_ts: root });
  await host.turn();
  expect(readsOfThreads(slack)).toBeGreaterThan(0);
  clock.now += QUIET_MS;
  const before = readsOfThreads(slack);
  await host.turn();
  expect(readsOfThreads(slack)).toBe(before);
  ask('workflows_list', { thread_ts: root });
  await host.turn();
  expect(slack.posts).toHaveLength(1);
});

test('harnesses that share a channel read it once, each for its own agent and thread', () => {
  expect(harnessChannels({
    t3: { kind: 't3', project: 'project' },
    writer: { kind: 'slack', channel: 'C1', botUser: 'UONE' },
    reviewer: { kind: 'slack', channel: 'C1', botUser: 'UTWO', threadTs: '1.000001' },
    again: { kind: 'slack', channel: 'C1', botUser: 'UONE', threadTs: '1.000001' },
    other: { kind: 'slack', channel: 'C2', botUser: 'UONE' },
  })).toEqual([
    { channel: 'C1', botUsers: ['UONE', 'UTWO'], threads: ['1.000001'] },
    { channel: 'C2', botUsers: ['UONE'], threads: [] },
  ]);
});

test('a machine whose settings define no Slack harness makes nothing', async () => {
  const home = temporary();
  const settingsFile = join(home, 'skill-sync.jsonc');
  writeFileSync(settingsFile, JSON.stringify({ harnesses: { t3: { kind: 't3', project: 'project' } } }));
  const host = await startHarnessCommands({
    home, settingsFile, workflows: () => { throw new Error('No Slack harness should need a workflow directory'); },
  });
  await host.stop();
  expect(existsSync(commandsFolder(home))).toBeFalse();
});
