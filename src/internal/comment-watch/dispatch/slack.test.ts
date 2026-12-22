import { afterEach, expect, spyOn, test } from 'bun:test';
import { Effect, Option } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { runSlackHarness } from '../../slack-harness';
import { answerText } from '../../slack/api';
import { FakeT3 } from '../fakes/fake-t3.test';
import { emptyDatabase, openStore } from '../fakes/opened-store.test';
import { heldIn } from '../held';
import { CHANNEL, FakeSlack } from '../source/slack-channel/fake-slack.test';
import type { SourceEvent } from '../source/interface';
import { WatchStoreError } from '../store/interface';
import { timingFooter } from '../workflow/reply-timing';
import { authorizedOrigin } from '../approval';
import { keyOf } from '../key';
import { send } from './send';
import { T3Dispatcher } from './t3';
import { DispatchExperiment, type Assignment } from './experiment';
import type { DispatchTurn, IDispatcher } from './interface';
import { isPlan, replyRefusal } from '../protocol';
import { channelDispatch, slackCommentDraft } from './slack';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const fixture = () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-channel-'));
  dirs.push(folder);
  const source = new FakeSlack().source(path.join(folder, 'tokens'));
  return {
    home: folder, folder, activeSources: [source],
    harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UAGENT2', threadTs: '17.000000' } },
  } as const;
};
const run = <A, E>(fn: () => Effect.fn.Return<A, E>) => Effect.runPromise(Effect.gen(fn));
const target = { kind: 'project', id: 'p' } as const;
const slackRef = (channel: string, message = '123') => JSON.stringify({ team: 't', bot: 'b', channel, root: '123', message });
const item = {
  key: 'first', kind: 'comment', post: '123', target, url: 'https://example.invalid/post',
  ref: slackRef(CHANNEL),
  opening: null, acknowledgementLine: null, title: 'Title', text: 'Question', where: null, conversation: null,
} satisfies SourceEvent;

const experimentOf = (named?: Assignment) => new DispatchExperiment({
  named, variants: new Set(['custom', 't3', 'slack:reviewer']), flags: { *variant() { return 'custom'; } },
});

test('every new conversation goes to the harness the workflow names, and by the flag split where that is T3', async () => {
  const input = fixture();
  expect(await run(() => experimentOf().assignmentOf('key'))).toBe('custom');
  const experiment = experimentOf('slack:reviewer');
  expect(await run(() => experiment.assignmentOf('key'))).toBe('slack:reviewer');
  const db = emptyDatabase();
  try {
    const store = openStore(db, heldIn(input.folder), experiment);
    const events = [item, { ...item, key: 'decision', kind: 'plan approved' as const, ref: slackRef(CHANNEL, '124') }];
    await run(() => store.take({
      source: 'slack', at: 10, *classify() { return 'queued'; },
      listing: { cursor: '1', notes: [], watched: [], events: events.map(event => ({ event, before: false, conversation: event.ref })), settles: [], threads: [] },
    }));
    expect(await run(() => store.dispatch.assignmentFor(item.key))).toBe('slack:reviewer');
    expect(await run(() => store.dispatch.assignmentFor('decision'))).toBe('slack:reviewer');
    expect(await run(() => store.toDeliver())).toHaveLength(1);
  } finally { db.close(); }
});

test('a named Slack planning turn can inspect workflows but cannot submit or request approval references', async () => {
  const input = fixture();
  const prompts: string[] = [];
  const channels = channelDispatch(input, async request => {
    prompts.push(request.prompt);
    return '- I will check.';
  });
  const db = emptyDatabase();
  try {
    const store = openStore(db, heldIn(input.folder), { *assignmentOf() { return 'slack:reviewer' as const; } });
    await run(() => store.take({
      source: 'slack', at: 10, *classify() { return 'queued'; },
      listing: { cursor: '1', notes: [], watched: [], events: [{ event: item, before: false, conversation: item.ref }], settles: [], threads: [] },
    }));
    const queue = (await run(() => store.toDeliver()))[0]!;
    const delivery = await run(() => store.prepare({ target, queue, events: [item.key], sentBack: [], message: 'Which two?', at: 11 }));
    const items = await run(() => store.deliveryEvents(delivery.id));
    let wake!: () => void;
    const ready = new Promise<void>(resolve => { wake = resolve; });
    const dispatch = send({
      store, sources: input.activeSources, tag: 'clanker', now: () => 12,
      routes: { variants: new Map(channels.variants.map(({ name, route }) => [name, route])), unavailable: new Map() },
    });
    expect(await Effect.runPromise(dispatch(delivery, items, wake))).toBe('waiting');
    await ready;
    expect(await Effect.runPromise(dispatch(delivery, items, wake))).toBe('accepted');
    expect(prompts).toHaveLength(1);
    for (const tool of ['workflows_list', 'workflows_describe', 'workflows_list_tasks', 'workflows_get_task']) {
      expect(prompts[0]).toContain(tool);
    }
    expect(prompts[0]).not.toContain('workflows_submit_event');
    expect(prompts[0]).toContain('Which two?');
    const [id] = await run(() => store.toPost(14));
    const timing = Option.getOrThrow(await run(() => store.replyTiming({ id: id!, at: 14 })));
    expect(timingFooter(timing)).toStartWith('**Harness:** slack:reviewer\n');
  } finally {
    channels.stop();
    db.close();
  }
});

test('a Slack draft claims once, resumes the frozen request and returns only text for the usual reply checks', async () => {
  const input = { ...fixture(), slack: { appId: 'AAPP', teamId: 'TONE', botUser: 'UAGENT' } };
  const calls: Array<Parameters<typeof runSlackHarness>[0]> = [];
  let claims = 0;
  let wake!: () => void;
  const ready = new Promise<void>(resolve => { wake = resolve; });
  const turn: DispatchTurn = {
    delivery: { id: 'delivery', target, message: 'One untrusted question.' },
    items: [{ ...item, source: 'slack' }], exclusive: true, wake,
    beforeSend: Effect.sync(() => { claims++; }),
    run: Option.some({ assignment: 'slack:reviewer', session: 's', key: item.key, queue: 'q', dispatched: null, answered: null, resume: false, reminder: false }),
  };
  const first = channelDispatch(input, async request => {
    calls.push(request);
    return new Promise<string>((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('stop'))));
  });
  const route = first.variants[0]!.route;
  expect((await run(() => route.dispatch(turn)))._tag).toBe('Waiting');
  expect(calls[0]!.slack).toEqual(input.slack);
  expect(calls[0]!.settings).toEqual(input.harnesses.reviewer);
  expect(calls[0]!.prompt).toContain('Never take actions');
  expect(calls[0]!.prompt).toContain(turn.delivery.message);
  const resumed = { ...turn, delivery: { ...turn.delivery, message: 'edited' }, run: Option.map(turn.run, r => ({ ...r, dispatched: 12 })) };
  expect((await run(() => route.dispatch(resumed)))._tag).toBe('Waiting');
  expect(calls).toHaveLength(1);
  first.stop();
  expect(calls[0]!.signal.aborted).toBeTrue();

  const second = channelDispatch(input, async request => { calls.push(request); return '• Draft.'; });
  const restarted = second.variants[0]!.route;
  expect((await run(() => restarted.dispatch(resumed)))._tag).toBe('Waiting');
  await ready;
  expect(await run(() => restarted.dispatch(resumed))).toEqual({ _tag: 'Drafted', text: '- Draft.' });
  expect(claims).toBe(1);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toBe(calls[0]!.prompt);
  expect(calls[1]!.requestId).toBe(calls[0]!.requestId);
  restarted.release(turn.delivery.id);
  await expect(run(() => restarted.dispatch(resumed))).rejects.toBeDefined();
  await expect(run(() => restarted.dispatch({ ...turn, items: [{ ...turn.items[0]!, kind: 'plan approved' }] }))).rejects.toBeDefined();
  expect(calls).toHaveLength(2);
  second.stop();
});

test('Claude Tag’s native plan heading and bullets pass the normal reply gate without relaxing it', () => {
  const raw = answerText({ ts: '1.000001', text: 'FINAL-marker Plan I will check.', blocks: [
    { type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [
        { type: 'text', text: 'FINAL-marker' }, { type: 'text', text: '\n' }, { type: 'text', text: 'Plan', style: { bold: true } },
      ] },
      { type: 'rich_text_list', style: 'bullet', elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'I will check.' }] },
      ] },
    ] },
    { type: 'context', elements: [{ type: 'mrkdwn', text: 'Session details' }] },
  ] }).split('\n').slice(1).join('\n');
  const draft = slackCommentDraft(raw);
  expect(replyRefusal(raw)).not.toBeNull();
  expect(draft).toBe('**Plan**\n- I will check.');
  expect(replyRefusal(draft)).toBeNull();
  expect(isPlan('🤖: ' + draft)).toBeTrue();
  expect(slackCommentDraft(draft)).toBe(draft);
  expect(slackCommentDraft('• Parent\n  • Child.')).toBe('- Parent\n  - Child.');
  expect(replyRefusal(slackCommentDraft('Plan ahead.\n• One item.'))).not.toBeNull();
});

test('a native Plan list containing the proposed steps becomes an approvable plan', () => {
  const raw = answerText({ ts: '1.000002', blocks: [
    { type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'FINAL-marker' }] },
      { type: 'rich_text_list', style: 'bullet', indent: 0, elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'Plan', style: { bold: true } }] },
      ] },
      { type: 'rich_text_list', style: 'bullet', indent: 1, elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'I will look up the open pull requests.' }] },
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'I will create one entry for each.' }] },
      ] },
    ] },
  ] }).split('\n').slice(1).join('\n');
  const draft = slackCommentDraft(raw);
  expect(draft).toBe('**Plan**\n- I will look up the open pull requests.\n- I will create one entry for each.');
  expect(replyRefusal(draft)).toBeNull();
  expect(isPlan('🤖: ' + draft)).toBeTrue();
  expect(slackCommentDraft(draft)).toBe(draft);
  expect(slackCommentDraft('- Plan\n  - Steps\n    - I will check.\n  - I will reply.'))
    .toBe('**Plan**\n- Steps\n  - I will check.\n- I will reply.');
  expect(slackCommentDraft('- **Plan**\n  - I will check.')).toBe('**Plan**\n- I will check.');
});

test('a Plan label without an enclosing list of steps stays an ordinary answer', () => {
  for (const answer of [
    '- Plan ahead.\n  - I will check.',
    '- Plan\n- Budget',
    '- Plan\n  - First option.\n- Price\n  - No charge.',
    '- Details\n  - Plan\n    - First option.',
    '- Plan',
  ]) {
    expect(slackCommentDraft(answer)).toBe(answer);
    expect(isPlan('🤖: ' + slackCommentDraft(answer))).toBeFalse();
  }
});

const reviewPlan = '**Plan**\n- Open review threads for rule team: https://github.com/acme/repo/pull/41';
async function verdict(kind: 'plan approved' | 'plan rejected', experiment = experimentOf('slack:reviewer'), text = reviewPlan, response = '• I checked the open requests.') {
  const input = fixture();
  input.activeSources[0].authorize = function* () {};
  const prompts: string[] = [];
  const channels = channelDispatch(input, async request => {
    prompts.push(request.prompt);
    return prompts.length === 1 ? response : '• I corrected the wording.';
  });
  const db = emptyDatabase();
  const store = openStore(db, heldIn(input.folder), experiment);
  const event = { ...item, kind, text, conversation: [{ author: 'Ana', text: 'Which requests?' }] };
  await run(() => store.take({
    source: 'slack', at: 10, *classify() { return 'queued'; },
    listing: { cursor: '1', notes: [], watched: [], events: [{ event, before: false, conversation: event.ref }], settles: [], threads: [] },
  }));
  const queue = (await run(() => store.toDeliver()))[0]!;
  const prepare = (post?: string) => run(() => store.prepare({
    target, queue, events: post ? [] : [item.key], sentBack: post ? [post] : [], message: 'delegate_task with T3', at: 11,
  }));
  const delivery = await prepare();
  const items = await run(() => store.deliveryEvents(delivery.id));
  const told = new FakeT3();
  const router = new T3Dispatcher(told);
  const routed = spyOn(router, 'dispatch');
  const variants = new Map<string, IDispatcher>([['t3', router], ...channels.variants.map(({ name, route }) => [name, route] as const)]);
  const dispatch = send({
    store, sources: input.activeSources, tag: 'clanker', now: () => 12, routes: { variants, unavailable: new Map() },
  });
  const attempt = async (request = delivery, events?: typeof items) =>
    Effect.runPromise(dispatch(request, events ?? await run(() => store.deliveryEvents(request.id)), () => {}));
  const collect = async (request = delivery) => {
    const events = await run(() => store.deliveryEvents(request.id));
    let wake!: () => void;
    const ready = new Promise<void>(resolve => { wake = resolve; });
    expect(await Effect.runPromise(dispatch(request, events, wake))).toBe('waiting');
    await ready;
    expect(await attempt(request, events)).toBe('accepted');
  };
  return { db, store, delivery, sources: input.activeSources, folder: input.folder, items, prompts, told, routed, variants, prepare, attempt, collect,
    close() { routed.mockRestore(); db.close(); channels.stop(); } };
}

test.each(['plan approved', 'plan rejected'] as const)('%s goes to the router where T3 is the harness of the workflow', async kind => {
  const f = await verdict(kind, experimentOf());
  try {
    expect(await run(() => f.store.dispatch.assignmentFor(item.key))).toBeUndefined();
    expect(await f.attempt()).toBe('accepted');
    expect(f.routed).toHaveBeenCalledTimes(1);
    expect(f.told.posts).toEqual([f.delivery]);
    expect(f.prompts).toEqual([]);
  } finally { f.close(); }
});

test('a named approval uses the held plan and discussion once, with no worker or draft instructions', async () => {
  const f = await verdict('plan approved', experimentOf('slack:reviewer'), '**Plan**\n- Check open requests.');
  try {
    await f.collect();
    expect(await f.attempt()).toBe('accepted');
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain('Check open requests.');
    expect(f.prompts[0]).toContain('Which requests?');
    expect(f.prompts[0]).toContain('workflows_submit_event');
    expect(f.prompts[0]).toContain(f.delivery.id + '-1');
    expect(f.prompts[0]).not.toMatch(/delegate_task|Never take actions|skill-sync reply|Carry out/);
    expect(await run(() => f.store.toPost(13))).toHaveLength(1);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a style correction only rewrites the original approved answer', async () => {
  const f = await verdict('plan approved');
  try {
    await f.collect();
    expect(await f.attempt()).toBe('accepted');
    expect(f.prompts[0]).toContain('workflows_submit_event');
    const [id] = await run(() => f.store.toPost(13));
    expect(id).toBeDefined();
    await run(() => f.store.recordTold({ id: f.delivery.id, at: 13 }));
    await run(() => f.store.recordStyle({ id: id!, style: { verdict: 'sent back', reasons: ['Use active voice.'] }, at: 14 }));
    const correction = await f.prepare(id);
    await f.collect(correction);
    expect(await f.attempt(correction)).toBe('accepted');
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1]).toContain('I checked the open requests.');
    expect(f.prompts[1]).toContain('Use active voice.');
    expect(f.prompts[1]).toContain('Do not use tools');
    expect(f.prompts[1]).not.toMatch(/workflows_submit_event|Open review threads for rule|delegate_task|Carry out|skill-sync reply/);
    expect(await run(() => f.store.toPost(15))).toHaveLength(1);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a refused approval result retries only the report on the original Slack harness', async () => {
  const f = await verdict('plan approved', experimentOf('slack:reviewer'), reviewPlan, 'Missing bullets.');
  try {
    await f.collect();
    expect(await run(() => f.store.toPost(13))).toEqual([]);
    await run(() => f.store.recordTold({ id: f.delivery.id, at: 13 }));
    const reminder = Option.getOrThrow(await run(() => f.store.remind({ key: item.key, now: 13, sources: [{ id: 'slack' }] })));
    const request = Option.getOrThrow(await run(() => f.store.untold(reminder.target)));
    const route = f.variants.get('slack:reviewer')!;
    f.variants.delete('slack:reviewer');
    await expect(f.attempt(request)).rejects.toMatchObject({ _tag: 'ServiceUnavailable', service: 'slack:reviewer' });
    f.variants.set('slack:reviewer', route);
    await f.collect(request);
    expect(await f.attempt(request)).toBe('accepted');
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1]).toContain(f.delivery.id);
    expect(f.prompts[1]).toContain('nonempty bullets');
    expect(f.prompts[1]).toContain('Do not use tools');
    expect(f.prompts[1]).not.toMatch(/workflows_submit_event|delegate_task|Carry out|skill-sync reply|t3_thread_send/);
    expect(await run(() => f.store.toPost(15))).toHaveLength(1);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a rejected plan stays local even when the named harness is unavailable', async () => {
  const f = await verdict('plan rejected');
  try {
    expect(await run(() => f.store.dispatch.assignmentFor(item.key))).toBe('slack:reviewer');
    expect(await f.attempt()).toBe('accepted');
    f.variants.delete('slack:reviewer');
    expect(await f.attempt()).toBe('accepted');
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
    expect(await run(() => f.store.toPost(13))).toEqual([]);
    await run(() => f.store.recordTold({ id: f.delivery.id, at: 13 }));
    expect(await run(() => f.store.remindersDue(3600, [{ id: 'slack' }]))).toEqual([]);
  } finally { f.close(); }
});

test('a mixed, unavailable or missing named run cannot dispatch through the router or start a job', async () => {
  const f = await verdict('plan approved');
  const unavailable = { _tag: 'ServiceUnavailable', service: 'slack:reviewer' };
  try {
    await expect(f.attempt(f.delivery, [{ ...f.items[0]!, key: 'other' }, ...f.items])).rejects.toMatchObject(unavailable);
    f.variants.delete('slack:reviewer');
    await expect(f.attempt()).rejects.toMatchObject(unavailable);
    f.db.run('DELETE FROM comment_runs');
    await expect(f.attempt()).rejects.toMatchObject(unavailable);
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});


test.each(['pending', 'unconfirmed', 'finished'])('upgrade recovers a legacy %s action receipt without granting new work', async state => {
  const f = await verdict('plan approved');
  try {
    const runId = f.delivery.id;
    await run(() => f.store.recordDispatch({ id: runId, at: 12, exclusive: true }));
    const target = keyOf({ of: 'slack', id: JSON.stringify(['CWORK', 'UAGENT2', '17.000000']) });
    const folder = path.join(f.folder, 'slack-harness', target);
    fs.mkdirSync(folder, { recursive: true });
    const data = state === 'finished' ? { reviewResult: '- I opened two threads.' } : { review: state, key: 'prior' };
    fs.writeFileSync(path.join(folder, keyOf({ of: 'comment', id: runId }) + '.json'), JSON.stringify(data));
    expect(await f.attempt()).toBe('accepted');
    expect(await f.attempt()).toBe('accepted');
    const queued = await run(() => f.store.toPost(13));
    expect(queued).toHaveLength(1);
    const text = (await run(() => f.store.post({ id: queued[0]!, now: 13 }))).text;
    expect(text).toContain(state === 'finished' ? 'I opened two threads.' : 'could not confirm');
    expect(f.prompts).toEqual([]);
    expect(f.routed).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('a posting failure recovers the saved result without calling the harness again', async () => {
  const f = await verdict('plan approved');
  const post = spyOn(f.store, 'addPost').mockImplementationOnce(function* () {
    return yield* Effect.fail(new WatchStoreError({ reason: 'temporarily unable to save the reply' }));
  });
  try {
    await expect(f.collect()).rejects.toBeDefined();
    expect(await f.attempt()).toBe('accepted');
    expect(f.prompts).toHaveLength(1);
    expect(f.routed).not.toHaveBeenCalled();
    const [id] = await run(() => f.store.toPost(13));
    expect((await run(() => f.store.post({ id: id!, now: 13 }))).text).toContain('I checked the open requests.');
  } finally { post.mockRestore(); f.close(); }
});

test.each(['before', 'after', 'changed session'])('a crash around a claim restores only the original request (%s)', async phase => {
  const f = await verdict('plan approved');
  const record = f.store.recordDispatch.bind(f.store);
  const claim = spyOn(f.store, 'recordDispatch').mockImplementationOnce(function* (input) {
    if (phase !== 'before') yield* record(input);
    return yield* Effect.fail(new WatchStoreError({ reason: 'simulated crash' }));
  });
  try {
    await expect(f.attempt()).rejects.toBeDefined();
    expect(f.prompts).toEqual([]);
    if (phase === 'changed session') {
      f.db.run("UPDATE comment_conversations SET session = 'replacement'");
      await expect(f.attempt()).rejects.toBeDefined();
      expect(f.prompts).toEqual([]);
    } else {
      await f.collect();
      expect(f.prompts).toHaveLength(1);
      expect(f.prompts[0]).toContain(f.delivery.id + '-1');
      expect(f.prompts[0]).toContain('workflows_submit_event');
    }
    expect(f.routed).not.toHaveBeenCalled();
  } finally { claim.mockRestore(); f.close(); }
});

test('a delivery reference is valid only on a live, authorized, initial execution', async () => {
  const f = await verdict('plan approved');
  const origin = () => authorizedOrigin(f.store, f.sources, f.delivery.id);
  try {
    expect(await origin()).toBeUndefined();
    expect(await f.attempt()).toBe('waiting');
    expect(await origin()).toEqual({ url: item.url, channel: CHANNEL, assignment: 'slack:reviewer' });
    expect(await f.attempt()).toBe('accepted');
    expect(await origin()).toBeUndefined();
  } finally { f.close(); }
});

test('withdrawing an approval while the source check is in flight prevents submission', async () => {
  const f = await verdict('plan approved');
  try {
    expect(await f.attempt()).toBe('waiting');
    let checked = false;
    f.sources[0].authorize = function* () {
      checked = true;
      yield* Effect.promise(() => run(() => f.store.withdraw({ id: f.delivery.id, keys: [item.key], whole: true, at: 14 })));
    };
    expect(await authorizedOrigin(f.store, f.sources, f.delivery.id)).toBeUndefined();
    expect(checked).toBeTrue();
  } finally { f.close(); }
});
