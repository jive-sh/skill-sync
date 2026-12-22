import { expect, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as harness from '../slack-harness';
import { FakeJev } from './fakes/fake-jev.test';
import { FakeT3 } from './fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from './fakes/fake-writer.test';
import { ACKNOWLEDGEMENT } from './protocol';
import { FIND_EVERY_SECONDS, makeCommentWatch } from './service';
import { CHANNEL, FakeSlack, MENTION } from './source/slack-channel/fake-slack.test';
import { DELIVER_WORKFLOW } from './workflow/deliver';
import { FIND_WORKFLOW } from './workflow/find';
import { POST_WORKFLOW } from './workflow/post';

const channels = [{ kind: 'slack-channel', channel: CHANNEL, project: 'project', harness: 'reviewer' }] as const;
const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER', threadTs: '17.000000' } as const;
const plan = '**Plan**\n- I will review the open pull requests.';

test.each(['👍', 'clanker APPROVED'])('Slack %s dispatches the approved plan through its named harness and replays only that request', async vote => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-routing-'));
  const slack = new FakeSlack();
  const told = new FakeT3();
  const tell = spyOn(told, 'tell');
  const invoke = spyOn(harness, 'runSlackHarness').mockResolvedValueOnce(plan)
    // Leave the approval in flight so the restarted watch has to reconcile it.
    .mockImplementation(({ signal }) => new Promise<string>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));

  let now = Date.now() / 1000;
  const start = () => makeCommentWatch({
    folder, sources: [slack.source(path.join(folder, 'tokens'), 'project', channels)], told,
    channelHarnesses: { home: folder, sources: channels, harnesses: { reviewer } },
    tag: 'clanker', now: () => now, jev: new FakeJev(), writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)',
    handOverFeedback: refinementIntake(path.join(folder, 'refinement')).handOver,
  });
  let watch!: Awaited<ReturnType<typeof makeCommentWatch>>;
  const idle = async (workflow: string) => {
    const deadline = Date.now() + 10_000;
    while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow))) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
      await Bun.sleep(20);
    }
  };
  const find = async () => {
    const workflow = watch.platform.steps.declaredWorkflows().find(w => w.name === FIND_WORKFLOW)!;
    now += FIND_EVERY_SECONDS;
    await watch.runtime.runPromise(workflow.startOn({ turn: now }, { wait: true }));
    // Find leaves Deliver starting: joining that start keeps it from looking idle before its run exists.
    await watch.deliver();
    await idle(DELIVER_WORKFLOW);
  };
  const deliver = async () => {
    now += FIND_EVERY_SECONDS;
    await watch.deliver();
    await idle(DELIVER_WORKFLOW);
  };

  try {
    watch = await start();
    await find();
    const root = slack.say({ text: MENTION + ' review my pull requests' });
    await find();
    await deliver();
    await watch.post();
    await idle(POST_WORKFLOW);
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]).toMatchObject({ thread_ts: root, text: expect.stringContaining(plan) });
    expect(invoke).toHaveBeenCalledTimes(1);
    const [draft] = invoke.mock.calls[0]!;
    expect(draft.settings).toEqual(reviewer);

    if (vote === '👍') slack.reactors({ ts: slack.messages.at(-1)!.ts, name: '+1' }).add('UPERSON');
    else slack.say({ thread_ts: root, text: vote });
    await find();
    await deliver();
    expect(tell).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2);
    const [approval] = invoke.mock.calls[1]!;
    expect(approval.settings).toEqual(reviewer);
    expect(approval.requestId).not.toBe(draft.requestId);
    expect(approval.prompt).toContain('workflows_submit_event');
    expect(slack.posts).toHaveLength(2);
    expect(slack.posts[1]!.text).toContain(ACKNOWLEDGEMENT);
    expect(approval.prompt).toContain('I will review the open pull requests.');
    expect(approval.prompt).not.toContain('delegate_task');
    expect(approval.prompt).not.toContain('Never take actions');

    await watch.stop();
    watch = await start();
    await find();
    await deliver();
    expect(slack.posts).toHaveLength(2);
    expect(slack.posts[1]!.text).toContain(ACKNOWLEDGEMENT);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls[2]![0]).toMatchObject({
      settings: reviewer, requestId: approval.requestId, prompt: approval.prompt,
    });
    expect(tell).not.toHaveBeenCalled();
  } finally {
    invoke.mockRestore();
    tell.mockRestore();
    await watch?.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}, 30_000);
