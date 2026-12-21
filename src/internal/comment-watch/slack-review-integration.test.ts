import { expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePrWatch } from '../pr-watch/engine';
import type { GitHub, Pull } from '../pr-watch/github';
import { delivery, reviewScans } from '../pr-watch/service';
import { prSettings } from '../pr-watch/settings';
import * as harness from '../pr-watch/slack-harness';
import { slackChannelOf } from './dispatch/conversation';
import { FakeJev } from './fakes/fake-jev.test';
import { FakeT3 } from './fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from './fakes/fake-writer.test';
import { approvedReview, FIND_EVERY_SECONDS, makeCommentWatch } from './service';
import { SlackApi } from './source/slack-channel/api';
import { CHANNEL, FakeSlack, MENTION, tokens } from './source/slack-channel/fake-slack.test';
import { DELIVER_WORKFLOW } from './workflow/deliver';
import { FIND_WORKFLOW } from './workflow/find';
import { POST_WORKFLOW } from './workflow/post';

const channels = [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL, project: 'project', harness: 'reviewer' }] as const;
const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } as const;
const settings = prSettings({
  harnesses: { reviewer },
  pullRequestWatch: { rules: [{
    id: 'direct', organization: 'acme', needsMyReview: true, onFirstRun: 'recordExisting',
    destination: 'reviews', brief: { skill: 'pr-brief', harness: 'reviewer' },
  }] },
}, { tag: 'clanker', sources: channels });

function pull(number: number): Pull {
  return {
    id: 'P' + number, number, repository: 'acme/repo', title: 'Change ' + number,
    head: 'abc' + number, url: 'https://github.com/acme/repo/pull/' + number,
  };
}

test.each(['immediate', 'delayed'])('Slack 👍 posts the approved %s thread links once across restart without T3', async timing => {
  const delayed = timing === 'delayed' ? Promise.withResolvers<void>() : undefined;
  const home = mkdtempSync(join(tmpdir(), 'slack-review-integration-'));
  const slack = new FakeSlack();
  const told = new FakeT3();
  const tell = spyOn(told, 'tell');
  const send = mock(() => { throw new Error('Unexpected PR Watch call to Comment Router'); });
  const first = pull(41), second = pull(42), omitted = pull(43);
  const requests = [first, second, omitted];
  const selected = [second, first];
  const gh: GitHub = {
    viewer: async () => 'alice',
    reviews: async () => requests,
    lookup: async ref => requests.find(p => p.number === ref.number) ?? null,
  };
  const plan = `**Plan**\n- Open review threads for rule direct: ${second.url} ${first.url}`;
  const invoke = spyOn(harness, 'runSlackHarness').mockResolvedValueOnce(plan).mockImplementation(async ({ prompt }) => {
    const pr = selected.find(p => prompt.includes(p.url) && prompt.includes(p.head));
    if (!pr) throw new Error('Expected a brief for a selected PR at its current revision');
    return 'Brief for change ' + pr.number;
  });

  let now = Date.now() / 1000;
  const start = () => {
    const reviews = reviewScans(settings);
    let clock = 0;
    const api = new SlackApi({ client: slack.client(), tokens, now: () => clock += 5000 });
    const io = delivery({ home, settings, transport: { send }, slack: api });
    const prs = makePrWatch({
      home, ...settings.watch, ...io, onScan: reviews.onScan,
      openThread: reviews.trackThreads(async job => {
        if (delayed && job.pr.url === first.url) await delayed.promise;
        return io.openThread(job);
      }),
    }, gh);
    const enqueue = spyOn(prs, 'enqueueReviews');
    reviews.onReady(prs.enqueueReviews);
    const watch = makeCommentWatch({
      folder: home, sources: [slack.source(join(home, 'tokens'), 'project', channels)], told,
      channelHarnesses: { home, sources: channels, harnesses: settings.harnesses },
      contextFor: (event): string | undefined => {
        const channel = slackChannelOf(event.ref);
        const assignment = event.kind === 'comment' ? watch.store.dispatch.assignmentFor(event.key) : undefined;
        return channel ? reviews.context(channel, assignment, event.url) : undefined;
      },
      reviewAction: (event): Promise<string | undefined> => approvedReview(watch.store, reviews, event),
      tag: 'clanker', now: () => now, jev: new FakeJev(), writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)',
      handOverFeedback: refinementIntake(join(home, 'refinement')).handOver,
    });
    const idle = async (workflow: string) => {
      const deadline = Date.now() + 10_000;
      while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow))) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
        await Bun.sleep(20);
      }
    };
    const turn = async (waitForJobs = true) => {
      const find = watch.platform.steps.declaredWorkflows().find(w => w.name === FIND_WORKFLOW)!;
      now += FIND_EVERY_SECONDS;
      await watch.runtime.runPromise(find.startOn({ turn: now }, { wait: true }));
      await idle(DELIVER_WORKFLOW);
      now += FIND_EVERY_SECONDS;
      await watch.deliver();
      await idle(DELIVER_WORKFLOW);
      if (waitForJobs) await prs.idle();
    };
    const post = async () => {
      await watch.post();
      await idle(POST_WORKFLOW);
    };
    const stop = async () => {
      enqueue.mockRestore();
      prs.stop();
      await watch.stop();
    };
    return { prs, watch, enqueue, turn, post, stop };
  };

  let active!: ReturnType<typeof start>;
  try {
    active = start();
    await active.prs.poll();
    await active.turn();
    const request = slack.say({ text: MENTION + ' open review threads for #42 and #41' });
    await active.turn();
    await active.post();
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]).toMatchObject({ thread_ts: request, text: expect.stringContaining(plan) });
    expect(invoke).toHaveBeenCalledTimes(1);
    const [draft] = invoke.mock.calls[0]!;
    expect(draft.prompt).toContain('This rule is selectable.');
    for (const { url } of requests) expect(draft.prompt).toContain(url);
    expect(active.enqueue).not.toHaveBeenCalled();

    const planTs = slack.messages.at(-1)!.ts;
    const approvalUrl = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + planTs.replace('.', '');
    slack.reactors({ ts: planTs, name: '+1' }).add('UPERSON');
    await active.turn(!delayed);
    expect(active.enqueue).toHaveBeenCalledWith('direct', [second.url, first.url], approvalUrl);
    if (delayed) {
      // No partial reply. The original delivery remains due while the other root is in flight.
      expect(await Effect.runPromise(Effect.gen(() => active.watch.store.toPost(now)))).toEqual([]);
      expect(await Effect.runPromise(Effect.gen(() => active.watch.store.toDeliver()))).toHaveLength(1);
      delayed.resolve();
      await active.prs.idle();
      await active.stop();
      active = start();
      await active.turn();
      expect(active.enqueue).toHaveBeenCalledWith('direct', [second.url, first.url], approvalUrl);
    }
    expect(active.enqueue).toHaveBeenCalledTimes(1);
    const roots = slack.messages.filter(m => !m.thread_ts && m.ts !== request);
    expect(roots).toHaveLength(2);
    expect(new Set(roots.map(m => m.ts)).size).toBe(2);
    expect(slack.posts).toHaveLength(5);
    expect(invoke).toHaveBeenCalledTimes(3);

    // Restart after the jobs finish but before Comment Watch posts the approval result.
    const pending = await Effect.runPromise(Effect.gen(() => active.watch.store.toPost(now)));
    expect(pending).toHaveLength(1);
    await active.stop();
    active = start();
    await active.prs.poll();
    const result = await Effect.runPromise(Effect.gen(() => active.watch.store.post({ id: pending[0]!, now })));
    expect(result.event).toMatchObject({ source: 'slack', kind: 'plan approved' });
    expect(active.watch.store.dispatch.assignmentFor(result.event.key)).toBe('slack:reviewer');
    await active.turn();
    await active.post();
    await active.turn();
    await active.post();

    expect(active.enqueue).not.toHaveBeenCalled();
    expect(active.watch.store.isAnswered(result.event.key)).toBe(true);
    expect(slack.posts).toHaveLength(6);
    expect(slack.posts.every(p => p.channel === CHANNEL)).toBe(true);
    const replies = slack.posts.filter(p => p.thread_ts === request);
    expect(replies).toHaveLength(2);
    expect(replies[1]!.text).not.toContain(omitted.url);
    for (const { url, number } of selected) {
      const root = roots.find(m => m.text?.includes(url))!;
      expect(root).toBeDefined();
      expect(slack.posts.filter(p => p.thread_ts === root.ts).map(p => p.text)).toEqual(['Brief for change ' + number]);
      const link = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + root.ts.replace('.', '');
      expect(replies[1]!.text).toContain(`[acme/repo#${number}](${url}) has a [review thread](${link})`);
    }
    expect(invoke).toHaveBeenCalledTimes(3);
    for (const [input] of invoke.mock.calls) expect(input.settings).toEqual(reviewer);
    expect(tell).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally {
    delayed?.resolve();
    await active?.stop();
    invoke.mockRestore();
    tell.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
