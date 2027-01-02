/** DISCORD CHANNELS IN THE SETTINGS: each watched channel, by its id. */
import { Array as EffectArray, Option, Schema } from 'effect';
import type { SourceSettings } from '../../settings';

const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr);

/** A Discord id: a snowflake, digits only. */
export const Snowflake = Schema.String.check(Schema.isPattern(/^\d{1,20}$/));

/** A channel the machine's Discord bot reads. */
export const DiscordChannelSettings = Schema.Struct({
  id: Schema.optionalKey(Schema.NonEmptyString),
  kind: Schema.Literal('discord-channel'),
  channel: Snowflake,
  watchId: Schema.optionalKey(Schema.NonEmptyString),
});
export type DiscordChannelSettings = typeof DiscordChannelSettings.Type;

/** Watches a channel, or stops watching it. */
export const DiscordChannelWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('channel'), channel: Snowflake }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('channel'), channel: Snowflake }),
]);

export const isDiscordChannel = (s: SourceSettings): s is DiscordChannelSettings => s.kind === 'discord-channel';

/** The channel id in a channel's or a message's link as Discord shows it, or a bare channel id. None for anything else. Pure. */
export const channelOfLink = (link: string): Option.Option<string> => {
  const text = link.trim();
  if (/^\d{1,20}$/.test(text)) return Option.some(text);
  return Option.flatMap(
    Option.filter(
      Option.fromNullOr(URL.parse(text)),
      (url) => url.protocol === 'https:' && /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/.test(url.host),
    ),
    (url) =>
      Option.flatMap(
        Option.fromNullOr(/^\/channels\/(?:@me|\d{1,20})\/(\d{1,20})(?:\/\d{1,20})?\/?$/.exec(url.pathname)),
        (match) => captureAt(match, 1),
      ),
  );
};

/** The link that opens a channel, or a message in it; `guild` is none for a direct message. Pure. */
export const discordLink = (input: { readonly guild: Option.Option<string>; readonly channel: string; readonly message?: string }): string =>
  `https://discord.com/channels/${Option.getOrElse(input.guild, () => '@me')}/${input.channel}${Option.match(Option.fromUndefinedOr(input.message), { onNone: () => '', onSome: (message) => `/${message}` })}`;
