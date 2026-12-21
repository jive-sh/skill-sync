import { Effect, Result } from 'effect';
import type { HttpClient } from 'effect/http';
import fs from 'node:fs';
import type { SlackBot, SlackTokens } from '../../../wire';
import { SlackApi } from './api';
import { saveSlackTokens } from './credentials';
import type { SlackApp } from './settings';

/** Only identity or a safe failure description can leave the machine. */
export function* slackBotOf(input: { client: HttpClient.HttpClient; slack?: SlackApp | undefined } & ({ tokenFile: string } | { tokens: SlackTokens })): Effect.fn.Return<SlackBot> {
  if ('tokenFile' in input && !fs.existsSync(input.tokenFile)) return { state: 'none' };
  const api = new SlackApi(input);
  const checked = yield* Effect.result(Effect.gen(() => api.identity()));
  if (Result.isFailure(checked)) return { state: 'invalid', reason: checked.failure.plain };
  return { state: 'valid', name: checked.success.name, teamId: checked.success.team };
}

/** Check the candidate in memory. A rejected pair must leave the running watch and its file alone. */
export function* replaceSlackTokens(input: {
  client: HttpClient.HttpClient; slack?: SlackApp | undefined; file: string; tokens: SlackTokens; restart: () => Promise<void>;
}): Effect.fn.Return<SlackBot> {
  const bot = yield* slackBotOf({ client: input.client, tokens: input.tokens, slack: input.slack });
  if (bot.state !== 'valid') return bot;
  const saved = yield* Effect.result(saveSlackTokens(input));
  if (Result.isFailure(saved)) return { state: 'invalid', reason: saved.failure };
  yield* Effect.promise(input.restart);
  return bot;
}
