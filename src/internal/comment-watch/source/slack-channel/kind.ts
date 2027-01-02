import { Array as EffectArray, Effect, Option, Schema, SchemaIssue } from 'effect';
import { randomUUID } from 'node:crypto';
import { readState } from '../../watching';
import type { ISourceKind } from '../kind';
import { SlackApi } from '../../../slack/api';
import { SlackChannelSource } from './impl';
import { slackTokenFile } from '../../../slack/app';
import { isSlackChannel, SlackChannelSettings } from './settings';

const decode = Schema.decodeUnknownEffect(SlackChannelSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

export const slackChannelKind: ISourceKind = {
  kind: 'slack-channel',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  places: (sources) => sources.filter(isSlackChannel).map((s) => `Slack channel ${s.channel}`),
  sources: ({ settings, deps }) => {
    const channels = settings.sources.filter(isSlackChannel);
    return channels.length === 0 ? [] : [new SlackChannelSource({
      channels, tag: settings.tag, api: new SlackApi({ client: deps.client, tokenFile: slackTokenFile(deps.home, settings.slack), slack: settings.slack }),
    })];
  },
  change: ({ settings, change }) => {
    if (change.kind !== 'slack') return settings;
    const { sources } = settings;
    const maybeCurrent = EffectArray.findFirst(sources.filter(isSlackChannel), (s) => s.channel === change.channel);
    if (change.action === 'unwatch') {
      return Option.match(maybeCurrent, {
        onNone: () => settings,
        onSome: (current) => ({ ...settings, sources: sources.filter((s) => s !== current) }),
      });
    }
    // No source runs to clear the last channel's cursor after unwatch. A new watch must never inherit it.
    return Option.isSome(maybeCurrent)
      ? settings
      : { ...settings, sources: [...sources, { kind: 'slack-channel', channel: change.channel, watchId: randomUUID() }] };
  },
  watched: (p) => ({ kind: 'slack-channel', channel: p.id, name: p.name, link: p.link, ...readState(p) }),
  lines: ({ place, line }) => (place.kind === 'slack-channel'
    ? [line({ depth: 0, name: `Slack ${Option.getOrElse(Option.fromNullOr(place.name), () => 'channel ' + place.channel)}`, state: place })]
    : []),
};
