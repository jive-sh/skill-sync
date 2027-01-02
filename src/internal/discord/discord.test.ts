/** Focused unit tests for Discord permissions, text splitting, bot token helpers, and REST client Option handling. */
import { afterAll, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { compareSnowflakes, DiscordApi, snowflakeBefore } from './api';
import { discordBotOf, saveBotToken } from './bot';
import { CHANNEL, FakeDiscord, GUILD } from './fake-discord.test';
import { channelPermissions, DISCORD_PERMISSION, holds } from './permissions';
import { MAX_MESSAGE_LENGTH, splitForDiscord, threadNameOf } from './text';

const root = path.join(import.meta.dir, '../../../.synctest', `discord-unit-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('channelPermissions applies administrator override, @everyone, role, and member overwrites in Discord order', () => {
  const admin = channelPermissions({
    guild: GUILD,
    member: { id: 'bot', roles: ['admin-role'] },
    roles: [
      { id: GUILD, permissions: '0' },
      { id: 'admin-role', permissions: String(DISCORD_PERMISSION.ADMINISTRATOR) },
    ],
    overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(DISCORD_PERMISSION.VIEW_CHANNEL) }],
  });
  expect(holds({ permissions: admin, needed: DISCORD_PERMISSION.VIEW_CHANNEL | DISCORD_PERMISSION.SEND_MESSAGES })).toBe(true);

  const computed = channelPermissions({
    guild: GUILD,
    member: { id: 'bot', roles: ['role-a', 'role-b'] },
    roles: [
      { id: GUILD, permissions: String(DISCORD_PERMISSION.VIEW_CHANNEL | DISCORD_PERMISSION.SEND_MESSAGES) },
      { id: 'role-a', permissions: String(DISCORD_PERMISSION.ADD_REACTIONS) },
    ],
    overwrites: [
      { id: GUILD, type: 0, allow: '0', deny: String(DISCORD_PERMISSION.SEND_MESSAGES) },
      { id: 'role-a', type: 0, allow: String(DISCORD_PERMISSION.SEND_MESSAGES), deny: String(DISCORD_PERMISSION.ADD_REACTIONS) },
      { id: 'role-b', type: 0, allow: String(DISCORD_PERMISSION.ATTACH_FILES), deny: '0' },
      { id: 'bot', type: 1, allow: String(DISCORD_PERMISSION.ADD_REACTIONS), deny: String(DISCORD_PERMISSION.ATTACH_FILES) },
    ],
  });
  expect(holds({ permissions: computed, needed: DISCORD_PERMISSION.VIEW_CHANNEL | DISCORD_PERMISSION.SEND_MESSAGES | DISCORD_PERMISSION.ADD_REACTIONS })).toBe(true);
  expect(holds({ permissions: computed, needed: DISCORD_PERMISSION.ATTACH_FILES })).toBe(false);

  const noOverwrites = channelPermissions({
    guild: GUILD,
    member: { id: 'bot', roles: [] },
    roles: [{ id: GUILD, permissions: String(DISCORD_PERMISSION.VIEW_CHANNEL) }],
    overwrites: [],
  });
  expect(holds({ permissions: noOverwrites, needed: DISCORD_PERMISSION.VIEW_CHANNEL })).toBe(true);
  expect(holds({ permissions: noOverwrites, needed: DISCORD_PERMISSION.SEND_MESSAGES })).toBe(false);
});

test('threadNameOf falls back to Question when empty and truncates long titles cleanly', () => {
  expect(threadNameOf({ text: '  @Jive,   ', tag: 'Jive' })).toBe('Question');
  expect(threadNameOf({ text: '@Jive please check build', tag: 'Jive' })).toBe('please check build');
  expect(threadNameOf({ text: '@Jive please check the build', tag: 'Jive' })).toBe('please check the');
  const wordA = 'a'.repeat(28);
  const wordB = 'b'.repeat(28);
  const longWords = threadNameOf({ text: `${wordA} ${wordB} ccccc`, tag: 'Jive' });
  expect(longWords).toBe(`${wordA} ${wordB}…`);
  const singleLongWord = threadNameOf({ text: 'a'.repeat(80), tag: 'Jive' });
  expect(singleLongWord).toBe(`${'a'.repeat(59)}…`);
});

test('splitForDiscord drops blank output and avoids splitting surrogate pairs', () => {
  expect(splitForDiscord('   \n  ')).toEqual([]);
  const emojiBoundary = `${'a'.repeat(MAX_MESSAGE_LENGTH - 1)}😀tail`;
  const parts = splitForDiscord(emojiBoundary);
  expect(parts).toEqual(['a'.repeat(MAX_MESSAGE_LENGTH - 1), '😀tail']);
});

test('snowflake helpers order IDs and clamp timestamps before Discord epoch', () => {
  expect(snowflakeBefore(0)).toBe('0');
  expect(snowflakeBefore(1_420_070_400)).toBe('0');
  expect(compareSnowflakes('100', '200')).toBe(-1);
  expect(compareSnowflakes('200', '200')).toBe(0);
  expect(compareSnowflakes('300', '200')).toBe(1);
});

test('DiscordApi post, attach, remove, and discordBotOf handle optional parameters cleanly', async () => {
  fs.mkdirSync(root, { recursive: true });
  const tokenFile = path.join(root, 'bot-token');
  fs.writeFileSync(tokenFile, 'bot-token\n', { mode: 0o600 });
  const discord = new FakeDiscord();
  const api = new DiscordApi({ client: discord.client(), tokenFile });

  const posted = await Effect.runPromise(Effect.gen(() => api.post({ channel: CHANNEL.id, content: 'hello', mention: '100000000000000001', nonce: 'n-1' })));
  expect(Option.getOrThrow(EffectArray.get(discord.posted, 0)).body).toMatchObject({
    content: 'hello',
    nonce: 'n-1',
    enforce_nonce: true,
    allowed_mentions: { parse: [], users: ['100000000000000001'] },
  });

  await Effect.runPromise(Effect.gen(() => api.post({ channel: CHANNEL.id, content: 'plain', mention: '' })));
  expect(Option.getOrThrow(EffectArray.get(discord.posted, 1)).body).toMatchObject({
    content: 'plain',
    allowed_mentions: { parse: [] },
  });
  expect(Option.getOrThrow(EffectArray.get(discord.posted, 1)).body).not.toHaveProperty('nonce');

  await Effect.runPromise(Effect.gen(() => api.attach({
    channel: CHANNEL.id,
    content: 'with image',
    files: [{
      path: 'pic.png',
      alt: 'preview',
      after: 0,
      digest: 'sha256:1',
      name: 'pic.png',
      mime: 'image/png',
      bytes: Buffer.from([1, 2, 3]),
      remote: 'remote-1',
    }],
  })));
  expect(Option.getOrThrow(EffectArray.get(discord.posted, 2)).body).toMatchObject({
    content: 'with image',
    allowed_mentions: { parse: [], replied_user: false },
  });

  await Effect.runPromise(Effect.gen(() => api.attach({
    channel: CHANNEL.id,
    to: posted.id,
    content: 'reply with image',
    files: [{
      path: 'pic2.png',
      alt: 'preview2',
      after: 0,
      digest: 'sha256:2',
      name: 'pic2.png',
      mime: 'image/png',
      bytes: Buffer.from([4, 5]),
      remote: 'remote-2',
    }],
  })));
  expect(Option.getOrThrow(EffectArray.get(discord.posted, 3)).body).toMatchObject({
    content: 'reply with image',
    allowed_mentions: { parse: [], replied_user: true },
    message_reference: { message_id: posted.id, fail_if_not_exists: true },
  });

  await Effect.runPromise(Effect.gen(() => api.remove({ channel: CHANNEL.id, message: '999999999999999999' })));

  const bot = await Effect.runPromise(Effect.gen(() => discordBotOf({ client: discord.client(), tokenFile })));
  expect(bot).toEqual({ state: 'valid', name: 'Jive', applicationId: '1535369508280078396' });

  const missing = await Effect.runPromise(Effect.gen(() => discordBotOf({ client: discord.client(), tokenFile: path.join(root, 'missing') })));
  expect(missing).toEqual({ state: 'none' });

  const savedFile = path.join(root, 'saved-token');
  const candidate = `not-a-real-bot-token.${'y'.repeat(50)}`;
  Effect.runSync(saveBotToken({ file: savedFile, token: `  ${candidate}  ` }));
  expect(fs.readFileSync(savedFile, 'utf8')).toBe(`${candidate}\n`);

  const found = await Effect.runPromise(Effect.gen(() => api.message({ channel: CHANNEL.id, message: '999999999999999999' })));
  expect(Option.isNone(found)).toBe(true);
});
