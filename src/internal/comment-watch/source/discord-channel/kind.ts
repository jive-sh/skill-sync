/** DISCORD CHANNELS AS A KIND OF PLACE: its settings entries, its source, its watch changes and how `skill-sync watching` shows it. */
import { Effect, Schema, SchemaIssue } from 'effect';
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
    const current = sources.filter(isDiscordChannel).find((s) => s.channel === change.channel);
    if (change.action === 'unwatch') return current === undefined ? settings : { ...settings, sources: sources.filter((s) => s !== current) };
    if (current?.project === change.project) return settings;
    // Unwatching the last channel stops the source before it can forget its cursor.
    if (!current) return { ...settings, sources: [...sources, {
      kind: 'discord-channel', channel: change.channel, project: change.project, watchId: randomUUID(),
    }] };
    return { ...settings, sources: sources.map((s) => s === current ? { ...current, project: change.project } : s) };
  },
  watched: (p) => {
    const threads = p.entries.find((e) => e.id === 'threads');
    return { kind: 'discord-channel', channel: p.id, name: p.name, link: p.link, ...readState(p), threads: threads === undefined ? null : entryState(p, threads) };
  },
  lines: ({ place, line }) => (place.kind !== 'discord-channel' ? [] : [
    line({ depth: 0, name: `Discord ${place.name ?? `channel ${place.channel}`}`, state: place }),
    // Said only while the bot misses something it needs to answer in threads.
    ...(place.threads === null || place.threads.failing === null || place.failing !== null ? [] : [line({ depth: 1, name: 'replies in threads', state: { ...place.threads, link: place.link } })]),
  ]),
};
