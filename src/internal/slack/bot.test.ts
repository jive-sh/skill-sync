/** Focused unit tests for Slack bot token inspection and atomic token replacement. */
import { afterAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { replaceSlackTokens, slackBotOf } from './bot';
import { FakeSlack, tokens } from './fake-slack.test';

const root = path.join(import.meta.dir, '../../../.synctest', `slack-bot-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('slackBotOf reports none for a missing file, valid for working tokens, and invalid for refused tokens', async () => {
  const slack = new FakeSlack();
  expect(await Effect.runPromise(Effect.gen(() => slackBotOf({ client: slack.client(), tokenFile: path.join(root, 'missing.json') }))))
    .toEqual({ state: 'none' });

  expect(await Effect.runPromise(Effect.gen(() => slackBotOf({ client: slack.client(), tokens }))))
    .toEqual({ state: 'valid', name: 'watch', teamId: 'TONE' });

  const rejected = await Effect.runPromise(Effect.gen(() => slackBotOf({
    client: slack.client(),
    tokens: { botToken: 'xoxb-rejected', userToken: tokens.userToken },
  })));
  expect(rejected.state).toBe('invalid');
});

test('replaceSlackTokens writes valid tokens and restarts, and leaves files alone on invalid tokens', async () => {
  fs.mkdirSync(root, { recursive: true });
  const slack = new FakeSlack();
  const file = path.join(root, 'slack-tokens.json');
  let restarts = 0;

  const rejected = await Effect.runPromise(Effect.gen(() => replaceSlackTokens({
    client: slack.client(),
    file,
    tokens: { botToken: 'xoxb-bad', userToken: tokens.userToken },
    restart: async () => { restarts += 1; },
  })));
  expect(rejected.state).toBe('invalid');
  expect(fs.existsSync(file)).toBe(false);
  expect(restarts).toBe(0);

  const accepted = await Effect.runPromise(Effect.gen(() => replaceSlackTokens({
    client: slack.client(),
    file,
    tokens,
    restart: async () => { restarts += 1; },
  })));
  expect(accepted).toEqual({ state: 'valid', name: 'watch', teamId: 'TONE' });
  expect(fs.existsSync(file)).toBe(true);
  expect(restarts).toBe(1);
});
