import { Effect, Result } from 'effect';
import type { HttpClient } from 'effect/http';
import fs from 'node:fs';
import type { SlackBot } from '../../../wire';
import { SlackApi } from './api';

/** Only identity or a safe failure description can leave the machine. */
export function* slackBotOf(input: { client: HttpClient.HttpClient; tokenFile: string }): Effect.fn.Return<SlackBot> {
  if (!fs.existsSync(input.tokenFile)) return { state: 'none' };
  const api = new SlackApi(input);
  const checked = yield* Effect.result(Effect.gen(() => api.identity()));
  return Result.isSuccess(checked)
    ? { state: 'valid', name: checked.success.name, teamId: checked.success.team }
    : { state: 'invalid', reason: checked.failure.plain };
}
