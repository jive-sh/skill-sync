import { Effect, Option, pipe } from 'effect';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSlackTokens, type SlackTokens } from '../wire';
import { SignInExpired } from '../service-failures';

export const INVALID_TOKENS = 'Slack needs a bot token (xoxb-) and a user token (xoxp-) from the same workspace';

/** The pair changes atomically. A reader can never combine tokens from different installations. */
export const saveSlackTokens = (input: { readonly file: string; readonly tokens: SlackTokens }) => pipe(Effect.try({
  try: () => {
    const { file, tokens } = input;
    if (!isSlackTokens(tokens)) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.' + randomUUID();
    try {
      fs.writeFileSync(temporary, JSON.stringify({ botToken: tokens.botToken, userToken: tokens.userToken }) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return true;
  },
  catch: () => 'could not save the Slack tokens in ' + input.file,
}), Effect.flatMap((saved) => saved ? Effect.void : Effect.fail(INVALID_TOKENS)));

export const readSlackTokens = (file: string) => pipe(Effect.try({
  try: (): Option.Option<SlackTokens> => {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      const wrongOwner = Option.exists(Option.fromUndefinedOr(process.getuid), (getuid) => stat.uid !== getuid());
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || wrongOwner) return Option.none();
      const tokens: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
      return isSlackTokens(tokens) ? Option.some(tokens) : Option.none();
    } finally {
      fs.closeSync(fd);
    }
  },
  catch: () => new SignInExpired({ service: 'Slack', reason: 'cannot read the Slack tokens', plain: 'set both Slack tokens on the skill-sync dashboard' }),
}), Effect.flatMap((maybeTokens) => Option.match(maybeTokens, {
  onNone: () => Effect.fail(new SignInExpired({ service: 'Slack', reason: INVALID_TOKENS, plain: 'set both Slack tokens on the dashboard or check the token file is private (0600)' })),
  onSome: (tokens) => Effect.succeed(tokens),
})));
