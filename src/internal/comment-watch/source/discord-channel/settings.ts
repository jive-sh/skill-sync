/** DISCORD CHANNELS IN THE SETTINGS: each watched channel, by its id, and the T3 project that answers what is left there. */
import { Option, Schema } from 'effect';
import path from 'node:path';
import type { SourceSettings } from '../../settings';

/** A Discord id: a snowflake, digits only. */
export const Snowflake = Schema.String.check(Schema.isPattern(/^\d{1,20}$/));
const Project = Schema.NonEmptyString;

/** A channel the machine's Discord bot reads, and the T3 project whose Comment Router answers what is left for it there. */
export const DiscordChannelSettings = Schema.Struct({
  id: Schema.optionalKey(Schema.NonEmptyString),
  harness: Schema.optionalKey(Schema.NonEmptyString),
  kind: Schema.Literal('discord-channel'),
  channel: Snowflake,
  project: Project,
  watchId: Schema.optionalKey(Schema.NonEmptyString),
});
export type DiscordChannelSettings = typeof DiscordChannelSettings.Type;

/** Watches a channel, answered by a project, or stops watching it. */
export const DiscordChannelWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('channel'), channel: Snowflake, project: Project }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('channel'), channel: Snowflake }),
]);

export const isDiscordChannel = (s: SourceSettings): s is DiscordChannelSettings => s.kind === 'discord-channel';

/**
 * Where this machine keeps its Discord bot's token, beside its other credentials and apart from the settings: the dashboard
 * sends it there, and whoever can read it can act as the bot.
 */
export const botTokenFile = (home: string): string => path.join(home, '.jive', 'comment-watch-discord-token');

/** The channel id in a channel's or a message's link as Discord shows it, or a bare channel id. None for anything else. Pure. */
export const channelOfLink = (link: string): Option.Option<string> => {
  const text = link.trim();
  if (/^\d{1,20}$/.test(text)) return Option.some(text);
  const url = URL.parse(text);
  if (url === null || url.protocol !== 'https:' || !/^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/.test(url.host)) return Option.none();
  const match = /^\/channels\/(?:@me|\d{1,20})\/(\d{1,20})(?:\/\d{1,20})?\/?$/.exec(url.pathname);
  return match === null ? Option.none() : Option.some(match[1]!);
};

/** The link that opens a channel, or a message in it; `guild` is none for a direct message. Pure. */
export const discordLink = (input: { readonly guild: Option.Option<string>; readonly channel: string; readonly message?: string }): string =>
  `https://discord.com/channels/${Option.getOrElse(input.guild, () => '@me')}/${input.channel}${input.message === undefined ? '' : `/${input.message}`}`;
