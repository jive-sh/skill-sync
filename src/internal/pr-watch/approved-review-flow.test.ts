import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlackApi } from '../slack/api';
import { CHANNEL, FakeSlack, tokens } from '../slack/fake-slack.test';
import { makePrWatch } from './engine';
import type { GitHub, Pull } from './github';
import { delivery, reviewScans } from './service';
import { prSettings } from './settings';
import * as harness from '../slack-harness';

const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } as const;
const settings = prSettings({
  pullRequestWatch: { rules: [{
    id: 'direct', organization: 'acme', needsMyReview: true, onFirstRun: 'recordExisting',
    destination: 'reviews', brief: { skill: 'pr-brief', harness: 'reviewer' },
  }] },
}, {
  channels: [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL }], harnesses: { reviewer },
});

function pull(number: number): Pull {
  return {
    id: 'P' + number, number, repository: 'acme/repo', title: 'Change ' + number,
    head: 'abc' + number, url: 'https://github.com/acme/repo/pull/' + number,
  };
}
const first = pull(41), second = pull(42), omitted = pull(43);
const requests = [first, second, omitted];
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'approved-reviews-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const fake = new FakeSlack();
  const gh: GitHub = {
    viewer: async () => 'alice',
    reviews: async () => requests,
    lookup: async ref => Option.getOrNull(EffectArray.findFirst(requests, p => p.number === ref.number)),
  };
  const send = mock(() => { throw new Error('Named harness must bypass Comment Router'); });
  const invoke = spyOn(harness, 'runSlackHarness').mockImplementation(async ({ prompt }) => {
    const pr = requests.find(p => prompt.includes(p.url) && prompt.includes(p.head));
    if (!pr) throw new Error('Missing PR or revision in brief prompt');
    return 'Brief for change ' + pr.number;
  });
  cleanup.push(() => invoke.mockRestore());
  const start = async () => {
    let clock = 0;
    const slack = new SlackApi({ client: fake.client(), tokens, now: () => clock += 5000 });
    const { onScan, context } = reviewScans(settings);
    const io = delivery({ home, settings, transport: { send }, slack });
    const watch = await makePrWatch({ ...settings.watch, home, ...io, onScan }, gh);
    cleanup.push(watch.stop);
    return { ...watch, context };
  };
  const watch = await start();
  await watch.poll();
  await watch.idle();
  for (const { url } of requests) {
    expect(await watch.context(CHANNEL)).toContain(url + ' (review requested, recorded on first scan without a thread)');
  }
  expect(fake.posts).toHaveLength(0);
  expect(invoke).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  const plan = { ruleId: 'direct', urls: [second.url, first.url] };
  return { watch, start, fake, gh, send, invoke, plan };
}

test('an approved selection opens separate Slack threads with matching briefs and survives restart and replay', async () => {
  const { watch, start, fake, send, invoke, plan } = await fixture();
  expect(await watch.enqueueReviews(plan.ruleId, plan.urls)).toEqual(plan.urls.map(url => ({ url, thread: Option.getOrNull(Option.none()) })));
  await watch.idle();

  expect(send).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(2);
  for (const [input] of invoke.mock.calls) expect(input.settings).toEqual(reviewer);
  expect(fake.posts).toHaveLength(4);
  expect(fake.posts.every(post => post.channel === CHANNEL)).toBe(true);
  const roots = fake.messages.filter(message => !message.thread_ts);
  expect(roots).toHaveLength(2);
  expect(new Set(roots.map(m => m.ts)).size).toBe(2);
  const receipts = [second, first].map(({ url, number }) => {
    const root = Option.getOrThrow(EffectArray.findFirst(roots, m => Option.exists(Option.fromUndefinedOr(m.text), t => t.includes(url))));
    expect(root).toBeDefined();
    const replies = fake.posts.filter(p => p.thread_ts === root.ts);
    expect(replies.map(p => p.text)).toEqual(['Brief for change ' + number]);
    return { url, thread: root.ts };
  });

  await watch.stop();
  const restarted = await start();
  await restarted.poll();
  await restarted.idle();
  expect(await restarted.enqueueReviews(plan.ruleId, plan.urls)).toEqual(receipts);
  await restarted.idle();
  expect(fake.posts).toHaveLength(4);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

test('revoking one direct request before approval leaves the entire selection silent', async () => {
  const { watch, gh, fake, send, invoke, plan } = await fixture();
  // The PR remains open and visible to lookup, but no longer requests Alice's review.
  gh.reviews = async () => [second, omitted];
  await expect(watch.enqueueReviews(plan.ruleId, plan.urls)).rejects.toThrow('current review requests');
  await watch.idle();
  await watch.poll();
  await watch.idle();
  expect(fake.posts).toHaveLength(0);
  expect(invoke).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
