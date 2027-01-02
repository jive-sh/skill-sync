import { expect, mock, spyOn, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workflowDirectory } from './workflows';
import type { GitHub, Pull } from './pr-watch/github';
import { hostReviews } from './pr-watch/host';
import { delivery, defineReviewWatch } from './pr-watch/service';
import { prSettings } from './pr-watch/settings';
import { runCommand } from './harness-commands/run';
import { commandIn } from './harness-commands/syntax';
import * as harness from './slack-harness';
import { ACKNOWLEDGEMENT } from './comment-watch/protocol';
import { FakeJev } from './comment-watch/fakes/fake-jev.test';
import { FakeT3 } from './comment-watch/fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from './comment-watch/fakes/fake-writer.test';
import { withModel } from './comment-watch/fakes/model-line.test';
import { FIND_EVERY_SECONDS, makeCommentWatch } from './comment-watch/service';
import { answerText, SlackApi } from './slack/api';
import { slackTokenFile } from './slack/app';
import { saveSlackTokens } from './slack/credentials';
import { CHANNEL, FakeSlack, MENTION, tokens } from './comment-watch/source/slack-channel/fake-slack.test';
import { DELIVER_WORKFLOW } from './comment-watch/workflow/deliver';
import { FIND_WORKFLOW } from './comment-watch/workflow/find';
import { POST_WORKFLOW } from './comment-watch/workflow/post';

const channels = [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL }] as const;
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
  const delayed = scenario === 'delayed' ? Option.some(Promise.withResolvers<void>()) : Option.none<PromiseWithResolvers<void>>();
  const home = mkdtempSync(join(tmpdir(), 'slack-review-integration-'));
  const slack = new FakeSlack();
  // PR Watch asks Slack where a thread it opened is.
  Effect.runSync(saveSlackTokens({ file: slackTokenFile(home), tokens }));
  const told = new FakeT3();
  const tell = spyOn(told, 'tell');
  const send = mock(() => { throw new Error('Unexpected PR Watch call to Comment Router'); });
  const first = pull(41), second = pull(42), omitted = pull(43);
  const requests = [first, second, omitted];
  const selected = [second, first];
  const gh: GitHub = {
    viewer: async () => 'alice',
    reviews: async () => requests,
    lookup: async ref => Option.getOrNull(EffectArray.findFirst(requests, p => p.number === ref.number)),
  };
  // Claude Tag supplies link labels without the scheme. Exercise the real rich-text
  // reader before the plan is posted, read back, approved and submitted.
  const action = 'I will ask PR Watch to open two review threads using its direct rule for ';
  const link = ({ url }: Pull) => ({ type: 'link', text: url.slice('https://'.length), url });
  const links = scenario === 'native links'
    ? 'github.com/acme/repo/pull/42 (' + second.url + ') github.com/acme/repo/pull/41 (' + first.url + ')'
    : second.url + ' ' + first.url;
  const plan = '**Plan**\n- ' + action + links;
  const answer = scenario === 'native links' ? answerText({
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
  const invoke = spyOn(harness, 'runSlackHarness').mockResolvedValueOnce(withModel(answer))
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
    const sources = [slack.source(join(home, 'tokens'), channels)];
    // As the daemon runs them: each on its own engine and records, joined only by the workflow directory.
    const host = await hostReviews(home, (platform) => defineReviewWatch({ home, settings, transport: { send }, client: slack.client(), platform }, {
      gh,
      io: { ...io, openThread: async job => {
        if (Option.isSome(delayed) && job.pr.url === first.url) await delayed.value.promise;
        return io.openThread(job);
      } },
    }));
    const prs = host.reviews;
    const watch = await makeCommentWatch({
      folder: home, sources, told,
      harness: { name: 'reviewer', home, harnesses: settings.harnesses },
      tag: 'clanker', now: () => now, jev: new FakeJev(), writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)',
      handOverFeedback: refinementIntake(join(home, 'refinement')).handOver,
    });
    const directory = workflowDirectory('K'.repeat(43), [{ platform: watch.platform, events: [] }, { platform: host.platform, events: prs.events }]);
    const idle = async (workflow: string) => {
      const deadline = Date.now() + 10_000;
      while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow))) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
        await Bun.sleep(20);
      }
    };
    const turn = async () => {
      const find = Option.getOrThrow(EffectArray.findFirst(watch.platform.steps.declaredWorkflows(), w => w.name === FIND_WORKFLOW));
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
    return { prs, watch, directory, turn, post, async stop() {
      await watch.stop();
      await host.stop();
    } };
  };

  let active: Option.Option<Awaited<ReturnType<typeof start>>> = Option.none();
  try {
    let running = await start();
    active = Option.some(running);
    await running.prs.turn();
    await running.turn();
    const request = slack.say({ text: MENTION + ' open review threads for #42 and #41' });
    await running.turn();
    await running.post();
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]).toMatchObject({ thread_ts: request, text: expect.stringContaining(plan) });
    expect(invoke).toHaveBeenCalledTimes(1);
    const [draft] = Option.getOrThrow(EffectArray.head(invoke.mock.calls));
    expect(draft.prompt).toContain('workflows_list');
    expect(draft.prompt).not.toContain('workflows_submit_event');
    // What the agent posts in the harness channel, and what it is answered there.
    const post = (text: string) => runCommand({
      command: Option.getOrThrow(commandIn(text)), request: { id: crypto.randomUUID(), clientId: 'slack:CWORK:1.000001' }, signal: new AbortController().signal,
      workflows: { machineId: 'test-mac', use: (work) => work(running.directory) },
    });
    expect(await post('workflows_describe test-mac.pr-watch')).toContain('"event": "requestReviews"');
    const submit = (delivery: string) => post([
      `workflows_submit_event test-mac.pr-watch requestReviews ${delivery}-1`,
      JSON.stringify({ ruleId: 'direct', urls: selected.map((p) => p.url) }),
    ].join('\n'));

    const planTs = Option.getOrThrow(EffectArray.last(slack.messages)).ts;
    slack.reactors({ ts: planTs, name: '+1' }).add('UPERSON');
    await running.turn();
    expect(slack.posts).toHaveLength(2);
    expect(slack.posts[1]).toMatchObject({ thread_ts: request, text: expect.stringContaining(ACKNOWLEDGEMENT) });
    const [execution] = Option.getOrThrow(EffectArray.get(invoke.mock.calls, 1));
    const approved = execution.requestId.slice('comment:'.length);
    expect(execution.prompt).toContain('workflows_submit_event');
    expect(execution.prompt).toContain(approved + '-1');
    expect(execution.prompt).toContain(links);

    // Simulate Claude posting the command from the approved turn. No human-facing wording triggers work.
    const submission = await submit(approved);
    expect(submission).toContain('"taskId"');
    if (Option.isSome(delayed)) {
      expect(await Effect.runPromise(Effect.gen(() => running.watch.store.toPost(now)))).toEqual([]);
      expect(await Effect.runPromise(Effect.gen(() => running.watch.store.toDeliver()))).toHaveLength(1);
      delayed.value.resolve();
    }
    const deadline = Date.now() + 10_000;
    while (slack.posts.length < 6 && Date.now() < deadline) await Bun.sleep(20);
    // A retry for the same event recovers its receipts and never duplicates requests.
    const confirmed = await submit(approved);
    const roots = slack.messages.filter(m => !m.thread_ts && m.ts !== request);
    expect(roots).toHaveLength(2);
    expect(new Set(roots.map(m => m.ts)).size).toBe(2);
    expect(slack.posts).toHaveLength(6);
    expect(invoke).toHaveBeenCalledTimes(4);
    const lines = selected.map(({ url, number }) => {
      const root = Option.getOrThrow(EffectArray.findFirst(roots, m => Option.exists(Option.fromUndefinedOr(m.text), t => t.includes(url))));
      const link = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + root.ts.replace('.', '');
      expect(confirmed).toContain(link);
      return '- [acme/repo#' + number + '](' + url + ') has a [review thread](' + link + ').';
    });
    resultDraft.resolve(withModel(lines.join('\n')));
    await running.turn();

    // Restart after the jobs finish but before Comment Watch posts the approval result.
    const pending = await Effect.runPromise(Effect.gen(() => running.watch.store.toPost(now)));
    expect(pending).toHaveLength(1);
    await running.stop();
    running = await start();
    active = Option.some(running);
    await running.prs.turn();
    const pendingId = Option.getOrThrow(EffectArray.head(pending));
    const result = await Effect.runPromise(Effect.gen(() => running.watch.store.post({ id: pendingId, now })));
    expect(result.event).toMatchObject({ source: 'slack', kind: 'plan approved' });
    expect(await Effect.runPromise(Effect.gen(() => running.watch.store.dispatch.assignmentFor(result.event.key)))).toEqual(Option.some('slack:reviewer'));
    await running.turn();
    await running.post();
    await running.turn();
    await running.post();

    expect(await Effect.runPromise(Effect.gen(() => running.watch.store.isAnswered(result.event.key)))).toBe(true);
    expect(slack.posts).toHaveLength(7);
    expect(slack.posts.every(p => p.channel === CHANNEL)).toBe(true);
    const replies = slack.posts.filter(p => p.thread_ts === request);
    expect(replies).toHaveLength(3);
    const thirdReply = Option.getOrThrow(EffectArray.get(replies, 2));
    expect(thirdReply.text).not.toContain(omitted.url);
    for (const { url, number } of selected) {
      const root = Option.getOrThrow(EffectArray.findFirst(roots, m => Option.exists(Option.fromUndefinedOr(m.text), t => t.includes(url))));
      expect(root).toBeDefined();
      expect(slack.posts.filter(p => p.thread_ts === root.ts).map(p => p.text)).toEqual(['Brief for change ' + number]);
      const link = 'https://workspace.slack.com/archives/' + CHANNEL + '/p' + root.ts.replace('.', '');
      expect(thirdReply.text).toContain(`[acme/repo#${number}](${url}) has a [review thread](${link})`);
    }
    expect(invoke).toHaveBeenCalledTimes(4);
    for (const [input] of invoke.mock.calls) expect(input.settings).toEqual(reviewer);
    expect(tell).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally {
    Option.map(delayed, (d) => d.resolve());
    await Option.match(active, { onNone: () => Promise.resolve(), onSome: (running) => running.stop() });
    resultDraft.resolve(withModel('- Stopped.'));
    invoke.mockRestore();
    tell.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
