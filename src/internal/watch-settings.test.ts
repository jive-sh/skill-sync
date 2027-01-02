import { afterAll, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readWatchSettings } from './comment-watch/settings';
import { changeWatchSettings, readPrSettings } from './watch-settings';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-settings-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let sequence = 0;
function save(text: string) {
  const file = path.join(root, `settings-${sequence++}.jsonc`);
  fs.writeFileSync(file, text);
  return file;
}
/** Both watches' settings from one file, each read as the daemon reads it. */
const readBoth = (file: string) => Effect.all({ watch: readWatchSettings(file), prs: readPrSettings(file) });
function failure<A>(effect: Effect.Effect<A, string>) {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isSuccess(result)) throw new Error('Expected invalid settings');
  return result.failure;
}

const slack = { kind: 'slack-channel', channel: 'C100', id: 'reviews' } as const;
const discord = { kind: 'discord-channel', channel: '123', id: 'team' } as const;
const tag = { kind: 'slack', channel: 'C200', botUser: 'U123', threadTs: '123.456' } as const;
const t3 = { kind: 't3', project: 'work' } as const;
const mine = {
  id: 'mine', organization: 'example', needsMyReview: true, needsTeamReview: false, intakeChannels: [],
  destination: 'reviews', mention: 'U567', onFirstRun: 'recordExisting',
  brief: { skill: 'pr-brief', harness: 'tag' }, draftReview: false,
} as const;
const team = {
  ...mine, id: 'group', destination: 'team', mention: '456', needsMyReview: false, needsTeamReview: true,
  intakeChannels: ['C300'], brief: { ...mine.brief, harness: 't3' },
} as const;
const config = `{
  "commentWatch": {
    "harness": "tag",
    "sources": [
      ${JSON.stringify(slack)},
      // { "kind": "slack-channel", "channel": "C400" },
      ${JSON.stringify(discord)},
    ],
  },
  "harnesses": { "tag": ${JSON.stringify(tag)}, "t3": ${JSON.stringify(t3)}, },
  "pullRequestWatch": {
    "pollSeconds": 60,
    "rules": [
      ${JSON.stringify(mine)},
      /* disabled rule */
      // { "id": "paused" },
      ${JSON.stringify(team)},
    ],
  },
}`;

test('startup resolves both destinations and a named Slack thread in JSONC', () => {
  const { watch: { comments }, prs } = Effect.runSync(readBoth(save(config)));
  expect(comments.sources).toEqual([slack, discord]);
  expect(prs.destinations.get('reviews')).toEqual(slack);
  expect(prs.destinations.get('team')).toEqual(discord);
  expect(prs.harnesses['tag']).toEqual(tag);
  expect(prs.watch).toEqual({ pollSeconds: 60, rules: [mine, team] });
});

test('commenting out PR Watch disables it without disabling Comment Watch', () => {
  const file = save(`{
    "commentWatch": { "harness": "t3", "sources": [${JSON.stringify(discord)},] },
    "harnesses": { "t3": ${JSON.stringify(t3)} },
    // "pullRequestWatch": { "rules": [] },
  }`);
  const { watch: { comments }, prs } = Effect.runSync(readBoth(file));
  expect(comments.sources).toEqual([discord]);
  expect(prs.watch.rules).toEqual([]);
});

test.each([
  { rule: { destination: 'missing' }, error: 'destination missing' },
  { rule: { destination: 'C100' }, error: 'destination C100' },
  { rule: { mention: '456' }, error: 'invalid destination mention' },
  { rule: { destination: 'team' }, error: 'invalid destination mention' },
  { rule: { brief: { ...mine.brief, harness: 'unknown' } }, error: 'brief.harness is "unknown", and "harnesses" defines no "unknown"' },
  { rule: { needsMyReview: false }, error: 'enable at least one input' },
  { rule: { intakeChannels: ['C300', 'C300'] }, error: 'duplicate intake channel' },
  { rule: { intakeChannels: ['C100'] }, error: 'destination cannot also be an intake channel' },
  { rule: { draftReview: true }, error: 'draftReview' },
  { rule: { needsTeamReviews: true }, error: 'needsTeamReviews' },
])('startup rejects an invalid PR rule with $error, and comment watch still has its settings', ({ rule, error }) => {
  const file = save(config.replace(JSON.stringify(mine), JSON.stringify({ ...mine, ...rule })));
  expect(failure(readPrSettings(file))).toContain(error);
  expect(Effect.runSync(readWatchSettings(file)).comments.sources).toEqual([slack, discord]);
});

test.each([
  { change: { harnesses: { t3, 'bad name': tag } }, error: 'bad name' },
  { change: { harnesses: { t3, tag: { ...tag, threadTS: '123.456' } } }, error: 'threadTS' },
  { change: { harnesses: { t3, tag: { ...tag, threadTs: 'bad' } } }, error: 'threadTs' },
  { change: { harnesses: { t3, tag: { ...tag, botUser: 'C200' } } }, error: 'botUser' },
  { change: { commentWatch: { harness: 'tag', sources: [slack] } }, error: 'commentWatch.harness is "tag", and "harnesses" defines no "tag"' },
  { change: { commentWatch: { sources: [slack] } }, error: 'commentWatch needs "harness"' },
  { change: { commentWatch: { harness: 't3', sources: [discord, { ...discord, channel: '789' }] } }, error: 'Duplicate commentWatch channel id team' },
  { change: { pullRequestWatch: { pollSeconds: 60, rules: [team, team] } }, error: 'duplicate id' },
])('startup rejects invalid references and definitions with $error', ({ change, error }) => {
  const file = save(JSON.stringify({ harnesses: { t3 }, commentWatch: { harness: 't3', sources: [discord] }, ...change }));
  expect(failure(readPrSettings(file))).toContain(error);
});

test.each([
  { kind: 'slack-channel', channel: 'C100' },
  { kind: 'discord-channel', channel: '123' },
])('reads a $kind source without a destination id or PR rules, and refuses a mistyped or repeated one', ({ kind, channel }) => {
  const source = { kind, channel };
  const read = (...sources: object[]) => readWatchSettings(save(JSON.stringify({ commentWatch: { harness: 'tag', sources }, harnesses: { tag } })));
  expect(failure(read({ ...source, harnses: 'tag' }))).toContain('harnses');
  expect(failure(read(source, source))).toContain('named twice');
  expect(Effect.runSync(read(source)).comments.sources as ReadonlyArray<object>).toEqual([source]);
});

test.each([
  { kind: 'slack', channel: slack.channel, id: slack.id },
  { kind: 'channel', channel: discord.channel, id: discord.id },
])('unwatch cannot remove a referenced $kind destination', ({ kind, channel, id }) => {
  const file = save(config);
  expect(failure(changeWatchSettings(file, { action: 'unwatch', kind, channel }))).toContain('destination ' + id);
  expect(fs.readFileSync(file, 'utf8')).toBe(config);
});

test('editing an unrelated source preserves disabled lines, destinations, rules and harnesses', () => {
  const file = save(config);
  const before = Effect.runSync(readBoth(file));
  const channel = { kind: 'slack', channel: 'C500' };
  expect(Effect.runSync(changeWatchSettings(file, { ...channel, action: 'watch' }))).toBe(true);
  expect(Effect.runSync(readWatchSettings(file)).comments.sources).toHaveLength(3);
  expect(Effect.runSync(changeWatchSettings(file, { ...channel, action: 'unwatch' }))).toBe(true);
  expect(Effect.runSync(readBoth(file))).toEqual(before);
  const text = fs.readFileSync(file, 'utf8');
  expect(text).toContain('// { "kind": "slack-channel", "channel": "C400"');
  expect(text).toContain('/* disabled rule */');
  expect(text).toContain('// { "id": "paused" },');
});

test('commenting out optional inputs disables them and keeps the first scan quiet', () => {
  const file = save(`{
    "commentWatch": { "harness": "t3", "sources": [${JSON.stringify(discord)}] },
    "harnesses": { "t3": ${JSON.stringify(t3)} },
    "pullRequestWatch": { "rules": [{
      "id": "mine", "organization": "acme", "destination": "team",
      "needsMyReview": true,
      // "needsTeamReview": true,
      // "intakeChannels": ["C123"],
      "brief": { "skill": "pr-brief", "harness": "t3" },
    }] }
  }`);
  const prs = Effect.runSync(readPrSettings(file));
  expect(prs.watch.rules[0]).toMatchObject({ needsMyReview: true, needsTeamReview: false, intakeChannels: [], onFirstRun: 'recordExisting', draftReview: false });
  expect(prs.watch.pollSeconds).toBe(60);
});

const installation = { appId: 'AAPP', teamId: 'TONE', botUser: 'UAGENT' };
test('a named Slack harness cannot ask the configured Comment Watch bot to answer itself', () => {
  const file = save(JSON.stringify({
    commentWatch: { harness: 'tag', slack: installation, sources: [slack] },
    harnesses: { tag: { ...tag, botUser: installation.botUser } },
  }));
  expect(failure(readWatchSettings(file))).toContain('harnesses.tag.botUser must differ from commentWatch.slack.botUser');
});

test('Comment Watch and PR Watch share the Slack installation through a JSONC edit', () => {
  for (const slack of [installation, { ...installation, tokenFile: 'comment-watch-slack-tokens-work_1' }]) {
    const file = save(config.replace('"commentWatch": {', `"commentWatch": { "slack": ${JSON.stringify(slack)},`));
    Effect.runSync(changeWatchSettings(file, { action: 'watch', kind: 'slack', channel: 'C500' }));
    const { watch: { comments }, prs } = Effect.runSync(readBoth(file));
    expect(comments.slack).toEqual(slack);
    expect(prs.slack).toEqual(slack);
  }
});

test('Slack app identity is complete and its tokens are kept separate from other files', () => {
  for (const slack of [
    { teamId: installation.teamId, botUser: installation.botUser },
    { appId: installation.appId, botUser: installation.botUser },
    { appId: installation.appId, teamId: installation.teamId },
    { ...installation, appId: 'B1234' }, { ...installation, teamId: 'bad' }, { ...installation, botUser: 'BAGENT' },
    { ...installation, botToken: 'invalid' },
    ...['', '..', '../tokens', '/tmp/tokens', 'skill-sync.jsonc', 'slack-api-relay.json',
      'comment-watch-slack-tokens-../../other'].map(tokenFile => ({ ...installation, tokenFile })),
  ]) {
    const file = save(JSON.stringify({ harnesses: { t3 }, commentWatch: { harness: 't3', sources: [], slack } }));
    expect(failure(readWatchSettings(file))).toContain('slack');
  }
});
