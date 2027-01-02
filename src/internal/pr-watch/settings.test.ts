import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { prSettings, type Channel } from './settings';
import { prWatchingLines } from './watching';

const slackChannel: Channel = { id: 'reviews', kind: 'slack-channel', channel: 'CREVIEWS' };
const discordChannel: Channel = { id: 'discord-reviews', kind: 'discord-channel', channel: '123456789' };
const harnesses = { t3: { kind: 't3', project: 'proj' } } as const;

const validRule = {
  id: 'work',
  organization: 'acme',
  needsMyReview: true,
  destination: 'reviews',
  brief: { skill: 'pr-brief', harness: 't3' },
};

test('prSettings defaults empty watch and omits slack when absent, includes slack when provided', () => {
  const empty = prSettings({}, { channels: [slackChannel], harnesses });
  expect(empty.watch).toEqual({ pollSeconds: 60, rules: [] });
  expect('slack' in empty).toBe(false);

  const slack = { appId: 'A123', teamId: 'T123', botUser: 'UBOT123' };
  const withSlack = prSettings({ pullRequestWatch: { rules: [validRule] } }, { slack, channels: [slackChannel], harnesses });
  expect(withSlack.slack).toEqual(slack);
  expect(withSlack.watch.rules).toHaveLength(1);
});

test('prSettings rejects invalid rule destinations, mentions, inputs, duplicates, and harnesses', () => {
  const channels = [slackChannel, discordChannel];
  expect(() => prSettings({ pullRequestWatch: { rules: [validRule, validRule] } }, { channels, harnesses }))
    .toThrow('duplicate id');
  expect(() => prSettings({ pullRequestWatch: { rules: [{ ...validRule, destination: 'missing' }] } }, { channels, harnesses }))
    .toThrow('destination missing');
  expect(() => prSettings({ pullRequestWatch: { rules: [{ ...validRule, mention: 'not-a-user' }] } }, { channels, harnesses }))
    .toThrow('invalid destination mention');
  expect(() => prSettings({ pullRequestWatch: { rules: [{ ...validRule, destination: 'discord-reviews', mention: 'U12345' }] } }, { channels, harnesses }))
    .toThrow('invalid destination mention');
  expect(() => prSettings({ pullRequestWatch: { rules: [{ ...validRule, needsMyReview: false }] } }, { channels, harnesses }))
    .toThrow('enable at least one input');
  expect(() => prSettings({ pullRequestWatch: { rules: [{ ...validRule, intakeChannels: ['CIN', 'CIN'] }] } }, { channels, harnesses }))
    .toThrow('duplicate intake channel');
  expect(() => prSettings({ pullRequestWatch: { rules: [{ ...validRule, intakeChannels: ['CREVIEWS'] }] } }, { channels, harnesses }))
    .toThrow('destination cannot also be an intake channel');
  expect(() => prSettings({ pullRequestWatch: { rules: [{ ...validRule, brief: { skill: 'pr-brief', harness: 'missing' } }] } }, { channels, harnesses }))
    .toThrow('defines no "missing"');
});

test('prWatchingLines omits login/matches when either login or matches is missing', () => {
  const NONE = Option.getOrNull(Option.none());
  const lines = prWatchingLines({
    state: 'watching',
    rules: [
      {
        id: 'zero',
        organization: 'acme',
        destination: 'CREVIEWS',
        harness: 't3',
        inputs: ['direct'],
        login: 'alice',
        matches: 0,
        lastRead: '10:00',
        failing: NONE,
      },
      {
        id: 'partial',
        organization: 'acme',
        destination: 'CREVIEWS',
        harness: 't3',
        inputs: ['team'],
        login: 'alice',
        matches: NONE,
        lastRead: NONE,
        failing: NONE,
      },
    ],
  }, (time) => time);
  expect(lines[0]).toContain('alice  0 matched');
  expect(lines[1]).not.toContain('matched');
});
