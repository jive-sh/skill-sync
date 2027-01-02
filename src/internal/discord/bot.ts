/**
 * THIS MACHINE'S DISCORD BOT: its token, which the dashboard sends and the daemon keeps in a file of its own readable by this
 * user alone (`botTokenFile`), and who Discord says it is, which the dashboard shows. The token itself is never reported.
 */
import { Effect, Option, Result, String as EffectString } from 'effect';
import type { HttpClient } from 'effect/http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDiscordBotToken, type DiscordBot } from '../wire';
import { DiscordApi } from './api';

/** Keeps a token in its file, replacing any before it whole, or says why not. */
export const saveBotToken = (input: { readonly file: string; readonly token: string }): Effect.Effect<void, string> => {
  const token = EffectString.trim(input.token);
  if (!isDiscordBotToken(token)) return Effect.fail('that is not a Discord bot token: copy it from the Bot page of the application');
  return Effect.try({
    try: () => {
      fs.mkdirSync(path.dirname(input.file), { recursive: true, mode: 0o700 });
      const temporary = `${input.file}.${randomUUID()}`;
      try {
        fs.writeFileSync(temporary, token + '\n', { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, input.file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    catch: (cause) => `could not keep the token in ${input.file}: ${String(cause)}`,
  });
};

/** Who Discord says the kept token belongs to: none where none is kept, or why Discord refuses it. */
export function* discordBotOf(input: { readonly client: HttpClient.HttpClient; readonly tokenFile: string }): Effect.fn.Return<DiscordBot> {
  if (!fs.existsSync(input.tokenFile)) return { state: 'none' };
  const api = new DiscordApi(input);
  const asked = yield* Effect.result(Effect.gen(function* () {
    const me = yield* api.me();
    const application = yield* api.application();
    return { name: Option.getOrElse(Option.fromNullishOr(me.global_name), () => me.username), applicationId: application.id };
  }));
  return Result.isSuccess(asked) ? { state: 'valid', ...asked.success } : { state: 'invalid', reason: asked.failure.plain };
}
