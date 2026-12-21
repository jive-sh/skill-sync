import { Database } from 'bun:sqlite';
import { expect, mock, spyOn, test } from 'bun:test';
import { Layer, ManagedRuntime } from 'effect';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commentWatchPlatform } from '../comment-watch/platform';
import { watchEngineDatabase } from '../comment-watch/paths';
import { runner } from '../local-platform';
import { SlackApi, type Message } from '../comment-watch/source/slack-channel/api';
import { CHANNEL, FakeSlack, tokens } from '../comment-watch/source/slack-channel/fake-slack.test';
import type { GitHub, Pull } from './github';
import { defineReviewWatch, delivery } from './service';
import { prSettings } from './settings';
import * as harness from '../slack-harness';

const sources = [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL, project: 'project', harness: 'reviewer' }] as const;
const settings = prSettings({
  harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } },
  pullRequestWatch: { rules: [{
    id: 'direct', organization: 'acme', needsMyReview: true, onFirstRun: 'recordExisting',
    destination: 'reviews', brief: { skill: 'pr-brief', harness: 'reviewer' },
  }] },
}, { tag: 'clanker', sources });
const pulls: Pull[] = [41, 42, 43].map(number => ({
  id: 'P' + number, number, repository: 'acme/repo', title: 'Change ' + number,
  head: 'abc' + number, url: 'https://github.com/acme/repo/pull/' + number,
}));
const selected = pulls.slice(0, 2);
const gh: GitHub = {
  viewer: async () => 'alice', reviews: async () => pulls,
  lookup: async ref => pulls.find(p => p.number === ref.number) ?? null,
};
const origin = { channel: CHANNEL, assignment: 'slack:reviewer', url: 'https://workspace.slack.com/archives/' + CHANNEL + '/p1000000' };
function start(home: string, slack: FakeSlack, crashAtRoot?: () => void, github = gh) {
  const invoke = spyOn(harness, 'runSlackHarness').mockImplementation(async ({ prompt }) => {
    const pr = selected.find(p => prompt.includes(p.url) && prompt.includes(p.head));
    if (!pr) throw new Error('Unexpected harness request');
    return 'Brief for change ' + pr.number;
  });
  const transport = mock(() => { throw new Error('Unexpected PR Watch call to Comment Router'); });
  let clock = 0;
  const api = new SlackApi({ client: slack.client(), tokens, now: () => clock += 5000 });
  const io = delivery({ home, settings, transport: { send: transport }, slack: api });
  const platform = commentWatchPlatform(home);
  const reviews = defineReviewWatch({ home, settings, client: slack.client(), transport: { send: transport }, platform }, {
    gh: github, io: { ...io,
      openThread: async job => {
        if (!crashAtRoot) return io.openThread(job);
        if (job.pr.number === selected[0]!.number) {
          await io.openThread(job);
          crashAtRoot();
        }
        return new Promise<string>(() => {});
      },
    },
  });
  const runtime = ManagedRuntime.make(reviews.layer.pipe(Layer.provideMerge(runner('test', watchEngineDatabase(home)))));
  reviews.bind((name, payload, wait) => runtime.runPromise(platform.steps.declaredWorkflows().find(d => d.name === name)!.startOn(payload, { wait })));
  const submit = () => reviews.events[0]!.submit({ fields: { ruleId: 'direct', urls: selected.map(pr => pr.url) }, requestId: 'approved', arrived: Date.now(), origin });
  return { submit, invoke, transport, turn: reviews.turn,
    async stop() { reviews.stop(); await runtime.dispose(); invoke.mockRestore(); },
  };
}

const crashExit = 73;
if (import.meta.main && process.argv[2] === '--crash-at-root') {
  const home = process.argv[3]!;
  const slack = new FakeSlack();
  const accepted = Promise.withResolvers<void>();
  const first = start(home, slack, accepted.resolve);
  await first.turn();
  await first.submit();
  await accepted.promise;
  expect(slack.posts).toHaveLength(1);
  writeFileSync(join(home, 'root.json'), JSON.stringify(slack.messages.at(-1)));
  process.exit(crashExit);
} else {
  test.each([{ revoked: false }, { revoked: true }])('recover Slack roots after a crash before the first timestamp was saved (revoked = $revoked)', async ({ revoked }) => {
    const home = mkdtempSync(join(tmpdir(), 'approval-crash-'));
    let restarted: ReturnType<typeof start> | undefined;
    try {
      const child = Bun.spawnSync([process.execPath, import.meta.path, '--crash-at-root', home], { timeout: 10_000 });
      expect(child.exitCode, child.stderr.toString()).toBe(crashExit);
      // Let this test take over immediately instead of sleeping for the cluster's
      // 35-second lease. No workflow, queue, or delivery receipt is changed.
      const leases = new Database(watchEngineDatabase(home));
      leases.run("UPDATE cluster_locks SET acquired_at=datetime('now','-1 hour')");
      leases.run('DELETE FROM cluster_runners');
      leases.close();
      const slack = new FakeSlack();
      const { ts, ...root }: Message = await Bun.file(join(home, 'root.json')).json();
      expect(slack.say(root)).toBe(ts);
      restarted = start(home, slack, undefined, { ...gh, reviews: async () => revoked ? [] : pulls });
      await restarted.turn();
      const deadline = Date.now() + 6000;
      while (!revoked && slack.posts.length < 3 && Date.now() < deadline) await Bun.sleep(20);
      const result = await restarted.submit();
      expect(restarted.transport).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).toContain('/archives/' + CHANNEL + '/p' + ts.replace('.', ''));
      if (revoked) {
        expect(restarted.invoke).not.toHaveBeenCalled();
        expect(result).toMatchObject({ reviews: [{ thread: ts }, { unavailable: 'revoked' }] });
        expect(slack.posts).toHaveLength(0);
        return;
      }
      expect(restarted.invoke).toHaveBeenCalledTimes(2);
      const roots = slack.messages.filter(m => !m.thread_ts);
      expect(roots).toHaveLength(2);
      for (const { url, number } of selected) {
        const thread = roots.find(m => m.text?.includes(url))!;
        expect(thread).toBeDefined();
        expect(JSON.stringify(result)).toContain('/archives/' + CHANNEL + '/p' + thread.ts.replace('.', ''));
        expect(slack.messages.filter(m => m.thread_ts === thread.ts).map(m => m.text)).toEqual(['Brief for change ' + number]);
      }
    } finally {
      await restarted?.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
}
