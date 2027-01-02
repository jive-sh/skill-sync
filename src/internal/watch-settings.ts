/**
 * THE WATCHES' SETTINGS WHERE THEY MEET: PR Watch posts in Slack and Discord channels that `commentWatch` lists, through the
 * same Slack app and named harnesses. Neither workflow reads the other's settings; the daemon reads both here.
 */
import { Effect, Option } from 'effect';
import { changeSettings, namedChannels, readWatchSettings, type WatchSettings } from './comment-watch/settings';
import { prSettings, type PrSettings } from './pr-watch/settings';

const prSettingsIn = ({ raw, comments, harnesses }: WatchSettings): Effect.Effect<PrSettings, string> => Effect.try({
  try: () => prSettings(raw, {
    channels: namedChannels(comments),
    harnesses,
    ...Option.match(Option.fromUndefinedOr(comments.slack), {
      onNone: () => ({}),
      onSome: (slack) => ({ slack }),
    }),
  }),
  catch: (cause) => String(cause),
});

/** What `pullRequestWatch` says to watch: no rule where the file has none. */
export const readPrSettings = (file: string): Effect.Effect<PrSettings, string> => Effect.flatMap(readWatchSettings(file), prSettingsIn);

/** Makes a watch command's change, unless a `pullRequestWatch` rule still names the channel it removes. */
export const changeWatchSettings = (file: string, change: unknown) => changeSettings(file, change, prSettingsIn);
