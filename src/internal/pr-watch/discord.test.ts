import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiscordApi } from '../discord/api';
import { ALEX, CHANNEL, FakeDiscord, OTHER_BOT } from '../discord/fake-discord.test';
import { botTokenFile } from '../discord/token-file';
import { openDiscord, publishDiscord } from './discord';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const fixture = () => {
  const home = mkdtempSync(join(tmpdir(), 'pr-discord-'));
  homes.push(home);
  mkdirSync(join(home, '.jive'));
  writeFileSync(botTokenFile(home), 'bot-token', { mode: 0o600 });
  const discord = new FakeDiscord();
  discord.readsEveryMessage = true;
  const api = new DiscordApi({ client: discord.client(), tokenFile: botTokenFile(home) });
  const input = {
    home, channel: CHANNEL.id, signal: new AbortController().signal, key: 'destination+pr',
    pr: { number: 1, repository: 'org/repo', title: 'Release @everyone', url: 'https://github.com/org/repo/pull/1' },
  };
  return { discord, api, input };
};

test('only this bot can supply a PR root, and only the configured reviewer can be pinged', async () => {
  const { discord, api, input } = fixture();
  const text = 'PR [org/repo#1](<https://github.com/org/repo/pull/1>) — Release @everyone';
  discord.say({ text });
  discord.say({ text, by: OTHER_BOT });
  const thread = await openDiscord({ ...input, mention: ALEX.id }, { api });
  expect(discord.posted).toHaveLength(1);
  expect(discord.posted[0]).toMatchObject({ id: thread, body: {
    content: '<@' + ALEX.id + '> ' + text, allowed_mentions: { parse: [], users: [ALEX.id] },
    nonce: expect.stringMatching(/^[a-f0-9]{24}$/), enforce_nonce: true,
  } });
  expect(Option.getOrThrow(Option.fromUndefinedOr(discord.channels.get(thread))).channel.parent_id).toBe(CHANNEL.id);
});

test('recover after either root or thread creation even after a rename and multiple pages', async () => {
  const { discord, api, input } = fixture();
  for (let i = 0; i < 105; i++) discord.say({ text: 'other' });
  const thread = await openDiscord(input, { api });
  const retry = { ...input, pr: { ...input.pr, title: 'New title' } };
  expect(await openDiscord(retry, { api })).toBe(thread);
  discord.channels.delete(thread);
  expect(await openDiscord(retry, { api })).toBe(thread);
  expect(discord.posted).toHaveLength(1);
  expect(Option.getOrThrow(EffectArray.head(discord.posted)).body).toMatchObject({ allowed_mentions: { parse: [] } });
});

test('resume a multipart brief once, ignoring copies from a person or a different bot', async () => {
  const { discord, api, input } = fixture();
  const thread = await openDiscord(input, { api });
  const part = 'a'.repeat(2000);
  const brief = part + part + '@everyone';
  const post = () => publishDiscord({ ...input, thread, brief }, { api });
  discord.say({ channel: thread, text: part });
  discord.say({ channel: thread, text: part, by: OTHER_BOT });
  for (let i = 0; i < 105; i++) discord.say({ channel: thread, text: 'other' });
  await post();
  expect(discord.posted).toHaveLength(4);
  const bodies = discord.posted.slice(1).map(p => p.body as { nonce: string; content: string });
  expect(bodies.map(m => m.content)).toEqual([part, part, '@everyone']);
  expect(new Set(bodies.map(m => m.nonce)).size).toBe(3);
  for (const body of bodies) expect(body).toMatchObject({ enforce_nonce: true, allowed_mentions: { parse: [] } });
  Option.getOrThrow(Option.fromUndefinedOr(discord.channels.get(thread))).messages.pop();
  await post();
  await post();
  expect(discord.posted).toHaveLength(5);
  expect(Option.getOrThrow(EffectArray.last(discord.posted)).body).toEqual(bodies[2]);
});

test('cancelled work and threads outside bot control never receive a brief', async () => {
  const { discord, api, input } = fixture();
  await expect(openDiscord({ ...input, signal: AbortSignal.abort() }, { api })).rejects.toThrow();
  expect(discord.posted).toHaveLength(0);
  const thread = await openDiscord(input, { api });
  const post = () => publishDiscord({ ...input, thread, brief: 'draft' }, { api });
  const target = Option.getOrThrow(Option.fromUndefinedOr(discord.channels.get(thread))).channel;
  target.thread_metadata.locked = true;
  await expect(post()).rejects.toThrow('locked');
  target.thread_metadata.locked = false;
  target.owner_id = ALEX.id;
  await expect(post()).rejects.toThrow('Unexpected');
  await expect(openDiscord(input, { api })).rejects.toThrow('Unexpected');
  expect(discord.posted).toHaveLength(1);
});
