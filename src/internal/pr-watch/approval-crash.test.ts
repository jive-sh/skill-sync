import { Database } from 'bun:sqlite';
import { expect, mock, spyOn, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlackApi, type Message } from '../slack/api';
import { slackTokenFile } from '../slack/app';
import { saveSlackTokens } from '../slack/credentials';
import { CHANNEL, FakeSlack, tokens } from '../slack/fake-slack.test';
import type { GitHub, Pull } from './github';
import { hostReviews } from './host';
import { prWatchEngineDatabase, prWatchFolder } from './paths';
import { defineReviewWatch, delivery } from './service';
import { prSettings } from './settings';
import * as harness from '../slack-harness';

const channels = [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL }] as const;
const harnesses = { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } } as const;
const settings = prSettings({
  pullRequestWatch: { rules: [{
    id: 'direct', organization: 'acme', needsMyReview: true, onFirstRun: 'recordExisting',
    destination: 'reviews', brief: { skill: 'pr-brief', harness: 'reviewer' },
  }] },
}, { channels, harnesses });
const pulls: Pull[] = [41, 42, 43].map(number => ({
  id: 'P' + number, number, repository: 'acme/repo', title: 'Change ' + number,
  head: 'abc' + number, url: 'https://github.com/acme/repo/pull/' + number,
}));
const selected = pulls.slice(0, 2);
const gh: GitHub = {
  viewer: async () => 'alice', reviews: async () => pulls,
  lookup: async ref => Option.getOrNull(EffectArray.findFirst(pulls, p => p.number === ref.number)),
};
async function start(home: string, slack: FakeSlack, crashAtRoot?: () => void, github = gh) {
  Effect.runSync(saveSlackTokens({ file: slackTokenFile(home), tokens }));
  const invoke = spyOn(harness, 'runSlackHarness').mockImplementation(async ({ prompt }) => {
    const pr = selected.find(p => prompt.includes(p.url) && prompt.includes(p.head));
    if (!pr) throw new Error('Unexpected harness request');
    return 'Brief for change ' + pr.number;
  });
  const transport = mock(() => { throw new Error('Unexpected PR Watch call to Comment Router'); });
  let clock = 0;
  const api = new SlackApi({ client: slack.client(), tokens, now: () => clock += 5000 });
  const io = delivery({ home, settings, transport: { send: transport }, slack: api });
  const { reviews, stop } = await hostReviews(home, (platform) => defineReviewWatch({ home, settings, client: slack.client(), transport: { send: transport }, platform }, {
    gh: github, io: { ...io,
      openThread: async job => {
        if (!crashAtRoot) return io.openThread(job);
        if (job.pr.number === Option.getOrThrow(EffectArray.head(selected)).number) {
          await io.openThread(job);
          crashAtRoot();
        }
        return new Promise<string>(() => {});
      },
    },
  }));
  const submit = () => Option.getOrThrow(EffectArray.head(reviews.events)).submit({ fields: { ruleId: 'direct', urls: selected.map(pr => pr.url) }, requestId: 'approved', arrived: Date.now() });
  return { submit, invoke, transport, turn: reviews.turn,
    async stop() { await stop(); invoke.mockRestore(); },
  };
}

const crashExit = 73;
if (import.meta.main && process.argv[2] === '--crash-at-root') {
  const home = Option.getOrThrow(EffectArray.get(process.argv, 3));
  const slack = new FakeSlack();
  const accepted = Promise.withResolvers<void>();
  const first = await start(home, slack, accepted.resolve);
  await first.turn();
  await first.submit();
  await accepted.promise;
  expect(slack.posts).toHaveLength(1);
  writeFileSync(join(home, 'root.json'), JSON.stringify(slack.messages.at(-1)));
  process.exit(crashExit);
} else {
  test.each([{ revoked: false }, { revoked: true }])('recover Slack roots after a crash before the first timestamp was saved (revoked = $revoked)', async ({ revoked }) => {
    const home = mkdtempSync(join(tmpdir(), 'approval-crash-'));
    let restarted: Option.Option<Awaited<ReturnType<typeof start>>> = Option.none();
    try {
      const child = Bun.spawnSync([process.execPath, import.meta.path, '--crash-at-root', home], { timeout: 10_000 });
      expect(child.exitCode, child.stderr.toString()).toBe(crashExit);
      // Let this test take over immediately instead of sleeping for the cluster's
      // 35-second lease. No workflow, queue, or delivery receipt is changed.
      const leases = new Database(prWatchEngineDatabase(prWatchFolder(home)));
      leases.run("UPDATE cluster_locks SET acquired_at=datetime('now','-1 hour')");
      leases.run('DELETE FROM cluster_runners');
      leases.close();
      const slack = new FakeSlack();
      const { ts, ...root }: Message = await Bun.file(join(home, 'root.json')).json();
      expect(slack.say(root)).toBe(ts);
      const active = await start(home, slack, Option.getOrUndefined(Option.none()), { ...gh, reviews: async () => revoked ? [] : pulls });
      restarted = Option.some(active);
      await active.turn();
      const deadline = Date.now() + 6000;
      while (!revoked && slack.posts.length < 3 && Date.now() < deadline) await Bun.sleep(20);
      const result = await active.submit();
      expect(active.transport).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).toContain('/archives/' + CHANNEL + '/p' + ts.replace('.', ''));
      if (revoked) {
        expect(active.invoke).not.toHaveBeenCalled();
        expect(result).toMatchObject({ reviews: [{ thread: ts }, { unavailable: 'revoked' }] });
        expect(slack.posts).toHaveLength(0);
        return;
      }
      expect(active.invoke).toHaveBeenCalledTimes(2);
      const roots = slack.messages.filter(m => !m.thread_ts);
      expect(roots).toHaveLength(2);
      for (const { url, number } of selected) {
        const thread = Option.getOrThrow(EffectArray.findFirst(roots, m => Option.exists(Option.fromUndefinedOr(m.text), t => t.includes(url))));
        expect(thread).toBeDefined();
        expect(JSON.stringify(result)).toContain('/archives/' + CHANNEL + '/p' + thread.ts.replace('.', ''));
        expect(slack.messages.filter(m => m.thread_ts === thread.ts).map(m => m.text)).toEqual(['Brief for change ' + number]);
      }
    } finally {
      await Option.match(restarted, { onNone: () => Promise.resolve(), onSome: (active) => active.stop() });
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
}
