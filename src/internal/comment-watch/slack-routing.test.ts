import { expect, spyOn, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiscordApi } from '../discord/api';
import { ALEX, BOT, CHANNEL as DISCORD_CHANNEL, FakeDiscord } from '../discord/fake-discord.test';
import * as harness from '../slack-harness';
import { FakeJev } from './fakes/fake-jev.test';
import { FakeT3 } from './fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from './fakes/fake-writer.test';
import { withModel } from './fakes/model-line.test';
import { PLACES, TAG } from './fakes/places.test';
import { answersThroughSlackHarness, type AnsweredPlace } from './fakes/slack-harness-watch.test';
import { ACKNOWLEDGEMENT } from './protocol';
import { FIND_EVERY_SECONDS, makeCommentWatch } from './service';
import { ConfluencePageSource } from './source/confluence-page/impl';
import { DRAFT, FakeSite, SITE } from './source/confluence-page/fake-site.test';
import { DiscordChannelSource } from './source/discord-channel/impl';
import { FakeProject } from './source/github-projects/github-projects.test';
import { CHANNEL, FakeSlack, MENTION } from './source/slack-channel/fake-slack.test';
import { DELIVER_WORKFLOW } from './workflow/deliver';
import { FIND_WORKFLOW } from './workflow/find';
import { POST_WORKFLOW } from './workflow/post';

const channels = [{ kind: 'slack-channel', channel: CHANNEL }] as const;
const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER', threadTs: '17.000000' } as const;
const plan = '**Plan**\n- I will review the open pull requests.';

test.each(['👍', 'clanker APPROVED'])('Slack %s dispatches the approved plan through its named harness and replays only that request', async vote => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-routing-'));
  const slack = new FakeSlack();
  const told = new FakeT3();
  const tell = spyOn(told, 'tell');
  const invoke = spyOn(harness, 'runSlackHarness').mockResolvedValueOnce(withModel(plan))
    // Leave the approval in flight so the restarted watch has to reconcile it.
    .mockImplementation(({ signal }) => new Promise<string>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));

  let now = Date.now() / 1000;
  const start = () => makeCommentWatch({
    folder, sources: [slack.source(path.join(folder, 'tokens'), channels)], told,
    harness: { name: 'reviewer', home: folder, harnesses: { reviewer } },
    tag: 'clanker', now: () => now, jev: new FakeJev(), writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)',
    handOverFeedback: refinementIntake(path.join(folder, 'refinement')).handOver,
  });
  let maybeWatch: Option.Option<Awaited<ReturnType<typeof makeCommentWatch>>> = Option.none();
  const currentWatch = () => Option.getOrThrow(maybeWatch);
  const idle = async (workflow: string) => {
    const deadline = Date.now() + 10_000;
    while (await Effect.runPromise(currentWatch().platform.storage.engine.runningRuns(workflow))) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
      await Bun.sleep(20);
    }
  };
  const find = async () => {
    const watch = currentWatch();
    const workflow = Option.getOrThrow(EffectArray.findFirst(watch.platform.steps.declaredWorkflows(), (w) => w.name === FIND_WORKFLOW));
    now += FIND_EVERY_SECONDS;
    await watch.runtime.runPromise(workflow.startOn({ turn: now }, { wait: true }));
    // Find leaves Deliver starting: joining that start keeps it from looking idle before its run exists.
    await watch.deliver();
    await idle(DELIVER_WORKFLOW);
  };
  const deliver = async () => {
    now += FIND_EVERY_SECONDS;
    await currentWatch().deliver();
    await idle(DELIVER_WORKFLOW);
  };

  try {
    maybeWatch = Option.some(await start());
    await find();
    const root = slack.say({ text: MENTION + ' review my pull requests' });
    await find();
    await deliver();
    await currentWatch().post();
    await idle(POST_WORKFLOW);
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]).toMatchObject({ thread_ts: root, text: expect.stringContaining(plan) });
    expect(invoke).toHaveBeenCalledTimes(1);
    const [draft] = Option.getOrThrow(EffectArray.head(invoke.mock.calls));
    expect(draft.settings).toEqual(reviewer);

    if (vote === '👍') slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' }).add('UPERSON');
    else slack.say({ thread_ts: root, text: vote });
    await find();
    await deliver();
    expect(tell).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2);
    const [approval] = Option.getOrThrow(EffectArray.get(invoke.mock.calls, 1));
    expect(approval.settings).toEqual(reviewer);
    expect(approval.requestId).not.toBe(draft.requestId);
    expect(approval.prompt).toContain('workflows_submit_event');
    expect(slack.posts).toHaveLength(2);
    expect(Option.getOrThrow(EffectArray.get(slack.posts, 1)).text).toContain(ACKNOWLEDGEMENT);
    expect(approval.prompt).toContain('I will review the open pull requests.');
    expect(approval.prompt).not.toContain('delegate_task');
    expect(approval.prompt).not.toContain('Never take actions');

    await currentWatch().stop();
    maybeWatch = Option.some(await start());
    await find();
    await deliver();
    expect(slack.posts).toHaveLength(2);
    expect(Option.getOrThrow(EffectArray.get(slack.posts, 1)).text).toContain(ACKNOWLEDGEMENT);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(Option.getOrThrow(EffectArray.get(invoke.mock.calls, 2))[0]).toMatchObject({
      settings: reviewer, requestId: approval.requestId, prompt: approval.prompt,
    });
    expect(tell).not.toHaveBeenCalled();
  } finally {
    invoke.mockRestore();
    tell.mockRestore();
    if (Option.isSome(maybeWatch)) await maybeWatch.value.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}, 30_000);

const confluencePlace = (): AnsweredPlace => {
  const site = FakeSite.recorded();
  let thread = '';
  return {
    source: () => new ConfluencePageSource({ kind: 'confluence', site: SITE, pages: [DRAFT], tag: TAG }, { session: site }),
    comment: (text) => { thread = site.post({ page: DRAFT, text: `@clanker ${text}`, selection: 'lazy dog' }); },
    approve: () => { site.post({ page: DRAFT, parent: thread, text: 'clanker APPROVED' }); },
    holding: (text) => Option.getOrThrow(Option.fromUndefinedOr(site.pages.get(DRAFT))).inline.map((c) => c.storage).filter((storage) => storage.includes(text)),
    later: () => {},
  };
};

const discordPlace = (): AnsweredPlace => {
  const discord = new FakeDiscord();
  const holding = (text: string) => discord.botMessages().filter((m) => m.content.includes(text));
  return {
    source: () => {
      const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'discord-token-')), 'token');
      fs.writeFileSync(tokenFile, 'bot-token\n', { mode: 0o600 });
      return new DiscordChannelSource({ channels: [{ kind: 'discord-channel', channel: DISCORD_CHANNEL.id }], tag: TAG }, new DiscordApi({ client: discord.client(), tokenFile }));
    },
    comment: (text) => { discord.say({ text: `<@${BOT.id}> ${text}` }); },
    approve: (text) => { discord.react({ message: Option.getOrThrow(EffectArray.head(holding(text))).id, by: ALEX, emoji: '👍' }); },
    holding: (text) => holding(text).map((m) => m.content),
    later: () => {},
  };
};

const githubProjectPlace = (): AnsweredPlace => {
  const project = new FakeProject();
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  return {
    source: () => project.source(),
    comment: () => { project.changed = at(10); },
    approve: () => {
      project.replies.push({ ...Option.getOrThrow(EffectArray.head(project.comments)), id: 50, node_id: 'node-50', body: 'clanker APPROVED', created_at: at(10) });
      project.changed = at(10);
    },
    holding: (text) => project.replies.map((c) => c.body).filter((body) => body.includes(text)),
    later: () => {},
  };
};

const answered: ReadonlyArray<{ readonly name: string; readonly make: () => AnsweredPlace }> = [
  ...PLACES,
  { name: 'a Confluence page', make: confluencePlace },
  { name: 'a Discord channel', make: discordPlace },
  { name: 'a GitHub project', make: githubProjectPlace },
];
test.each(answered)('a request on $name is answered through a Slack harness, and so is the approval of its plan', async ({ make }) => {
  await answersThroughSlackHarness(make());
}, 60_000);
