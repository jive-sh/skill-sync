import { Array as EffectArray, Option, Schema } from 'effect';
import { CHANNEL, ChannelId } from '../../../slack/app';
import type { SourceSettings } from '../../settings';

const captureAt = (match: RegExpExecArray, index: number): Option.Option<string> =>
  Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr);

export const SlackChannelSettings = Schema.Struct({
  id: Schema.optionalKey(Schema.NonEmptyString),
  kind: Schema.Literal('slack-channel'),
  channel: ChannelId,
  watchId: Schema.optionalKey(Schema.NonEmptyString),
  generation: Schema.optionalKey(Schema.NonEmptyString),
});
export type SlackChannelSettings = typeof SlackChannelSettings.Type;
export const isSlackChannel = (s: SourceSettings): s is SlackChannelSettings => s.kind === 'slack-channel';
export const SlackChannelWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('slack'), channel: ChannelId }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('slack'), channel: ChannelId }),
]);

/** A public or private channel ID, a copied channel/message link, or the channel open in Slack's web client. */
export const slackChannelOfLink = (link: string): Option.Option<string> => {
  const text = link.trim();
  if (CHANNEL.test(text)) return Option.some(text);
  return Option.flatMap(
    Option.filter(
      Option.fromNullOr(URL.parse(text)),
      (url) => url.protocol === 'https:' && !url.port && !url.username && !url.password,
    ),
    (url) => {
      if (url.hostname === 'slack.com' && url.pathname === '/app_redirect') {
        return Option.filter(Option.fromNullOr(url.searchParams.get('channel')), (id) => CHANNEL.test(id));
      }
      const maybeMatch = url.hostname === 'app.slack.com' && url.pathname.startsWith('/client/')
        ? Option.fromNullOr(/^\/client\/T[A-Z0-9]+\/([^/]+)(?:\/.*)?$/.exec(url.pathname))
        : /^[a-z0-9-]+\.slack\.com$/.test(url.hostname)
          ? Option.fromNullOr(/^\/archives\/([^/]+)(?:\/p\d+)?\/?$/.exec(url.pathname))
          : Option.none<RegExpExecArray>();
      return Option.filter(
        Option.flatMap(maybeMatch, (match) => captureAt(match, 1)),
        (id) => CHANNEL.test(id),
      );
    },
  );
};
