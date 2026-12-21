import { expect, mock, test } from 'bun:test';
import { reviewScans } from './service';
import { prSettings } from './settings';

const destination = { kind: 'slack-channel', channel: 'CDEST', id: 'reviews', project: 'project', harness: 'reviewer' } as const;
const settings = prSettings({
  harnesses: { reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } },
  pullRequestWatch: { rules: [{
    id: 'direct', organization: 'acme', needsMyReview: true, destination: destination.id,
    brief: { skill: 'pr-brief', harness: destination.harness },
  }] },
}, { tag: 'clanker', sources: [destination] });
const input = { assignment: 'slack:reviewer', channel: destination.channel, url: 'https://work.slack.com/archives/CDEST/p1000000' };
const first = 'https://github.com/acme/repo/pull/1';
const second = 'https://github.com/acme/repo/pull/2';
const plan = '🤖: **Plan**\n- Open review threads for rule direct: ' + first;

test('a malformed second action queues nothing, while one explicit action queues both PRs together', async () => {
  const reviews = reviewScans(settings);
  const enqueue = mock(async (_rule: string, urls: readonly string[], _message?: string) =>
    urls.map((url, i) => ({ url, thread: (i + 2) + '.000000' })));
  reviews.onReady(enqueue);
  for (const other of ['Open  review threads', 'Open review thread']) {
    const malformed = '- ' + other + ' for rule direct: ' + second;
    await reviews.action({ ...input, text: '🤖: **Plan**\n' + malformed });
    const reply = await reviews.action({ ...input, text: plan + '\n' + malformed });
    expect(enqueue).not.toHaveBeenCalled();
    expect(reply).toContain('could not identify');
  }
  await reviews.action({ ...input, text: plan + ' ' + second });
  expect(enqueue.mock.calls).toEqual([['direct', [first, second], input.url]]);
});
