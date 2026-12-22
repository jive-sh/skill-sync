import { expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workflowDirectory } from './workflows';
import type { GitHub, Pull } from './pr-watch/github';
import { hostReviews } from './pr-watch/host';
import { delivery, defineReviewWatch } from './pr-watch/service';
import { prSettings } from './pr-watch/settings';
import * as harness from './slack-harness';
import { authorizedOrigin } from './comment-watch/approval';
import { ACKNOWLEDGEMENT } from './comment-watch/protocol';
import { FakeJev } from './comment-watch/fakes/fake-jev.test';
import { FakeT3 } from './comment-watch/fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from './comment-watch/fakes/fake-writer.test';
import { FIND_EVERY_SECONDS, makeCommentWatch } from './comment-watch/service';
import { SlackApi } from './slack/api';
import { CHANNEL, FakeSlack, MENTION, tokens } from './comment-watch/source/slack-channel/fake-slack.test';
import { DELIVER_WORKFLOW } from './comment-watch/workflow/deliver';
import { FIND_WORKFLOW } from './comment-watch/workflow/find';
import { POST_WORKFLOW } from './comment-watch/workflow/post';

const channels = [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL, project: 'project', harness: 'reviewer' }] as const;
const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } as const;
const settings = prSettings({
  pullRequestWatch: { rules: [{
    id: 'direct', organization: 'acme', needsMyReview: true, onFirstRun: 'recordExisting',
    destination: 'reviews', brief: { skill: 'pr-brief', harness: 'reviewer' },
  }] },
}, { channels, harnesses: { reviewer } });

function pull(number: number): Pull {
  return {
    id: 'P' + number, number, repository: 'acme/repo', title: 'Change ' + number,
    head: 'abc' + number, url: 'https://github.com/acme/repo/pull/' + number,
  };
}

test.each(['immediate', 'delayed', 'native links'])('Slack 👍 lets the assigned agent submit a workflow event once across restart without T3 (%s)', async scenario => {
  const delayed = scenario === 'delayed' ? Promise.withResolvers<void>() : undefined;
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
  // Claude Tag supplies link labels without the scheme. Exercise the real rich-text
  // reader before the plan is posted, read back, approved and submitted.
  const action = 'I will ask PR Watch to open two review threads using its direct rule for ';
  const link = ({ url }: Pull) => ({ type: 'link', text: url.slice('https://'.length), url });
  const links = scenario === 'native links'
    ? 'github.com/acme/repo/pull/42 (' + second.url + ') github.com/acme/repo/pull/41 (' + first.url + ')'
    : second.url + ' ' + first.url;
  const plan = '**Plan**\n- ' + action + links;
  const answer = scenario === 'native links' ? harness.answerText({
    ts: '2000000000.000001',
    blocks: [{ type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Plan', style: { bold: true } }] },
      { type: 'rich_text_list', style: 'bullet', elements: [{ type: 'rich_text_section', elements: [
        { type: 'text', text: action }, link(second), { type: 'text', text: ' ' }, link(first),
      ] }] },
    ] }],
  }) : plan;
  // Keep the execution turn open while the fake agent uses the actual workflow API.
  const resultDraft = Promise.withResolvers<string>();
  const invoke = spyOn(harness, 'runSlackHarness').mockResolvedValueOnce(answer)
    .mockReturnValueOnce(resultDraft.promise).mockImplementation(async ({ prompt }) => {
      const pr = selected.find(p => prompt.includes(p.url) && prompt.includes(p.head));
      if (!pr) throw new Error('Expected a brief for a selected PR at its current revision');
      return 'Brief for change ' + pr.number;
    });

  let now = Date.now() / 1000;
  const start = async () => {
    let clock = 0;
    const api = new SlackApi({ client: slack.client(), tokens, now: () => clock += 5000 });
    const io = delivery({ home, settings, transport: { send }, slack: api });
    const sources = [slack.source(join(home, 'tokens'), 'project', channels)];
    // As the daemon runs them: each on its own engine and records, joined only by the workflow directory.
    const host = await hostReviews(home, (platform) => defineReviewWatch({ home, settings, transport: { send }, client: slack.client(), platform }, {
      gh,
      io: { ...io, openThread: async job => {
        if (delayed && job.pr.url === first.url) await delayed.promise;
        return io.openThread(job);
      } },
    }));
    const prs = host.reviews;
    const watch = await makeCommentWatch({
      folder: home, sources, told,
      channelHarnesses: { home, sources: channels, harnesses: settings.harnesses },
      tag: 'clanker', now: () => now, jev: new FakeJev(), writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)',
      handOverFeedback: refinementIntake(join(home, 'refinement')).handOver,
    });
    const authorize = (approval: string) => authorizedOrigin(watch.store, sources, approval);
    const directory = workflowDirectory('K'.repeat(43), [{ platform: watch.platform, events: [] }, { platform: host.platform, events: prs.events }], authorize);
    const idle = async (workflow: string) => {
      const deadline = Date.now() + 10_000;
      while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow))) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
        await Bun.sleep(20);
      }
    };
    const turn = async () => {
      const find = watch.platform.steps.declaredWorkflows().find(w => w.name === FIND_WORKFLOW)!;
      now += FIND_EVERY_SECONDS;
      await watch.runtime.runPromise(find.startOn({ turn: now }, { wait: true }));
      // Find leaves Deliver starting: joining that start keeps it from looking idle before its run exists.
      await watch.deliver();
      await idle(DELIVER_WORKFLOW);
      now += FIND_EVERY_SECONDS;
      await watch.deliver();
      await idle(DELIVER_WORKFLOW);
    };
    const post = async () => {
      await watch.post();
      await idle(POST_WORKFLOW);
    };
    return { prs, watch, directory, authorize, turn, post, async stop() {
      await watch.stop();
      await host.stop();
    } };
  };

  let active!: Awaited<ReturnType<typeof start>>;
  try {
    active = await start();
    await active.prs.turn();
    await active.turn();
    const request = slack.say({ text: MENTION + ' open review threads for #42 and #41' });
    await active.turn();
    await active.post();
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]).toMatchObject({ thread_ts: request, text: expect.stringContaining(plan) });
    expect(invoke).toHaveBeenCalledTimes(1);
    const [draft] = invoke.mock.calls[0]!;
    expect(draft.prompt).toContain('workflows_list');
    expect(draft.prompt).not.toContain('workflows_submit_event');
    const base = { type: 'workflowRequest', clientId: 'test', workflow: 'pr-watch' } as const;
    const description = await active.directory.execute({ ...base, id: 'read', operation: 'describe', args: {} });
    expect(description).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ event: 'requestReviews' })]) });
    const submit = (approval: string) => active.directory.execute({
      ...base, id: crypto.randomUUID(), operation: 'submitEvent',
      args: { approval, event: 'requestReviews', requestId: approval + '-1', fields: { ruleId: 'direct', urls: selected.map(p => p.url) } },
    });
    await expect(submit(draft.requestId.slice('comment:'.length))).rejects.toThrow('approval');

    const planTs = slack.messages.at(-1)!.ts;
    const approvalUrl = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + planTs.replace('.', '');
    slack.reactors({ ts: planTs, name: '+1' }).add('UPERSON');
    await active.turn();
    expect(slack.posts).toHaveLength(2);
    expect(slack.posts[1]).toMatchObject({ thread_ts: request, text: expect.stringContaining(ACKNOWLEDGEMENT) });
    const [execution] = invoke.mock.calls[1]!;
    const approval = execution.requestId.slice('comment:'.length);
    expect(execution.prompt).toContain('workflows_submit_event');
    expect(execution.prompt).toContain(JSON.stringify(approval));
    expect(execution.prompt).toContain(links);
    expect(await active.authorize(approval)).toMatchObject({ url: approvalUrl, channel: CHANNEL, assignment: 'slack:reviewer' });

    // Simulate Claude calling the real daemon API from the approved turn. No human-facing wording triggers work.
    const submission = await submit(approval);
    expect(submission).toMatchObject({ taskId: expect.any(String) });
    if (delayed) {
      expect(await Effect.runPromise(Effect.gen(() => active.watch.store.toPost(now)))).toEqual([]);
      expect(await Effect.runPromise(Effect.gen(() => active.watch.store.toDeliver()))).toHaveLength(1);
      delayed.resolve();
    }
    const deadline = Date.now() + 10_000;
    while (slack.posts.length < 6 && Date.now() < deadline) await Bun.sleep(20);
    // A retry for the same event recovers its receipts and never duplicates requests.
    const confirmed = await submit(approval);
    const roots = slack.messages.filter(m => !m.thread_ts && m.ts !== request);
    expect(roots).toHaveLength(2);
    expect(new Set(roots.map(m => m.ts)).size).toBe(2);
    expect(slack.posts).toHaveLength(6);
    expect(invoke).toHaveBeenCalledTimes(4);
    const lines = selected.map(({ url, number }) => {
      const root = roots.find(m => m.text?.includes(url))!;
      const link = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + root.ts.replace('.', '');
      expect(JSON.stringify(confirmed)).toContain(link);
      return '- [acme/repo#' + number + '](' + url + ') has a [review thread](' + link + ').';
    });
    resultDraft.resolve(lines.join('\n'));
    await active.turn();
    await expect(submit(approval)).rejects.toThrow('approval');

    // Restart after the jobs finish but before Comment Watch posts the approval result.
    const pending = await Effect.runPromise(Effect.gen(() => active.watch.store.toPost(now)));
    expect(pending).toHaveLength(1);
    await active.stop();
    active = await start();
    await active.prs.turn();
    const result = await Effect.runPromise(Effect.gen(() => active.watch.store.post({ id: pending[0]!, now })));
    expect(result.event).toMatchObject({ source: 'slack', kind: 'plan approved' });
    expect(await Effect.runPromise(Effect.gen(() => active.watch.store.dispatch.assignmentFor(result.event.key)))).toBe('slack:reviewer');
    await active.turn();
    await active.post();
    await active.turn();
    await active.post();

    await expect(submit(approval)).rejects.toThrow('approval');
    expect(await Effect.runPromise(Effect.gen(() => active.watch.store.isAnswered(result.event.key)))).toBe(true);
    expect(slack.posts).toHaveLength(7);
    expect(slack.posts.every(p => p.channel === CHANNEL)).toBe(true);
    const replies = slack.posts.filter(p => p.thread_ts === request);
    expect(replies).toHaveLength(3);
    expect(replies[2]!.text).not.toContain(omitted.url);
    for (const { url, number } of selected) {
      const root = roots.find(m => m.text?.includes(url))!;
      expect(root).toBeDefined();
      expect(slack.posts.filter(p => p.thread_ts === root.ts).map(p => p.text)).toEqual(['Brief for change ' + number]);
      const link = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + root.ts.replace('.', '');
      expect(replies[2]!.text).toContain(`[acme/repo#${number}](${url}) has a [review thread](${link})`);
    }
    expect(invoke).toHaveBeenCalledTimes(4);
    for (const [input] of invoke.mock.calls) expect(input.settings).toEqual(reviewer);
    expect(tell).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally {
    delayed?.resolve();
    await active?.stop();
    resultDraft.resolve('- Stopped.');
    invoke.mockRestore();
    tell.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
