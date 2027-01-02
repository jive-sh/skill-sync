/** DISCORD CHANNELS AS A KIND OF PLACE: its settings entries, its source, its watch changes and how `skill-sync watching` shows it. */
import { Array as EffectArray, Effect, Option, Schema, SchemaIssue } from 'effect';
import { randomUUID } from 'node:crypto';
import { entryState, readState } from '../../watching';
import type { ISourceKind } from '../kind';
import { DiscordApi } from '../../../discord/api';
import { DiscordChannelSource } from './impl';
import { botTokenFile } from '../../../discord/token-file';
import { DiscordChannelSettings, isDiscordChannel } from './settings';

const decode = Schema.decodeUnknownEffect(DiscordChannelSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

export const discordChannelKind: ISourceKind = {
  kind: 'discord-channel',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  places: (sources) => sources.filter(isDiscordChannel).map((s) => `Discord channel ${s.channel}`),
  sources: ({ settings, deps }) => {
    const channels = settings.sources.filter(isDiscordChannel);
    // Every channel in one source: one bot reads them all.
    return channels.length === 0 ? [] : [new DiscordChannelSource({ channels, tag: settings.tag }, new DiscordApi({ client: deps.client, tokenFile: botTokenFile(deps.home) }))];
  },
  change: ({ settings, change }) => {
    if (change.kind !== 'channel') return settings;
    const { sources } = settings;
    const maybeCurrent = EffectArray.findFirst(sources.filter(isDiscordChannel), (s) => s.channel === change.channel);
    if (change.action === 'unwatch') {
      return Option.match(maybeCurrent, {
        onNone: () => settings,
        onSome: (current) => ({ ...settings, sources: sources.filter((s) => s !== current) }),
      });
    }
    // Unwatching the last channel stops the source before it can forget its cursor.
    return Option.isSome(maybeCurrent)
      ? settings
      : { ...settings, sources: [...sources, { kind: 'discord-channel', channel: change.channel, watchId: randomUUID() }] };
  },
  watched: (p) => {
    const maybeThreads = EffectArray.findFirst(p.entries, (e) => e.id === 'threads');
    return {
      kind: 'discord-channel', channel: p.id, name: p.name, link: p.link, ...readState(p),
      threads: Option.getOrNull(Option.map(maybeThreads, (threads) => entryState(p, threads))),
    };
  },
  lines: ({ place, line }) => {
    if (place.kind !== 'discord-channel') return [];
    const maybeThreads = Option.fromNullOr(place.threads);
    const showThreads =
      Option.isNone(Option.fromNullOr(place.failing)) &&
      Option.exists(maybeThreads, (threads) => Option.isSome(Option.fromNullOr(threads.failing)));
    return [
      line({ depth: 0, name: `Discord ${Option.getOrElse(Option.fromNullOr(place.name), () => `channel ${place.channel}`)}`, state: place }),
      // Said only while the bot misses something it needs to answer in threads.
      ...(showThreads && Option.isSome(maybeThreads) ? [line({ depth: 1, name: 'replies in threads', state: { ...maybeThreads.value, link: place.link } })] : []),
    ];
  },
};
