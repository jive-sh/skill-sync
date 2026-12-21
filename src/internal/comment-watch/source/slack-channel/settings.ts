import { Option, Schema } from 'effect';
import path from 'node:path';
import type { SourceSettings } from '../../settings';

const CHANNEL = /^[CG][A-Z0-9]+$/;
export const ChannelId = Schema.String.check(Schema.isPattern(CHANNEL));
export const SlackChannelSettings = Schema.Struct({
  id: Schema.optionalKey(Schema.NonEmptyString),
  harness: Schema.optionalKey(Schema.NonEmptyString),
  kind: Schema.Literal('slack-channel'),
  channel: ChannelId,
  project: Schema.NonEmptyString,
  watchId: Schema.optionalKey(Schema.NonEmptyString),
  generation: Schema.optionalKey(Schema.NonEmptyString),
});
export type SlackChannelSettings = typeof SlackChannelSettings.Type;
export const isSlackChannel = (s: SourceSettings): s is SlackChannelSettings => s.kind === 'slack-channel';
export const SlackChannelWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('slack'), channel: ChannelId, project: Schema.NonEmptyString }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('slack'), channel: ChannelId }),
]);

// Only the installation identity and the private file's basename belong in the machine settings.
export const SlackApp = Schema.Struct({
  appId: Schema.String.check(Schema.isPattern(/^A[A-Z0-9]+$/)),
  teamId: Schema.String.check(Schema.isPattern(/^T[A-Z0-9]+$/)),
  botUser: Schema.String.check(Schema.isPattern(/^[UW][A-Z0-9]+$/)),
  tokenFile: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^comment-watch-slack-tokens(?:-[a-zA-Z0-9_-]+)?$/))),
});
export type SlackApp = typeof SlackApp.Type;
export const slackTokenFile = (home: string, slack?: SlackApp) =>
  path.join(home, '.jive', slack?.tokenFile ?? 'comment-watch-slack-tokens');

/** A public or private channel ID, a copied channel/message link, or the channel open in Slack's web client. */
export const slackChannelOfLink = (link: string): Option.Option<string> => {
  const text = link.trim();
  if (CHANNEL.test(text)) return Option.some(text);
  const url = URL.parse(text);
  if (url === null || url.protocol !== 'https:' || url.port || url.username || url.password) return Option.none();
  if (url.hostname === 'slack.com' && url.pathname === '/app_redirect') {
    const id = url.searchParams.get('channel');
    return id && CHANNEL.test(id) ? Option.some(id) : Option.none();
  }
  const id = url.hostname === 'app.slack.com' && url.pathname.startsWith('/client/')
    ? /^\/client\/T[A-Z0-9]+\/([^/]+)(?:\/.*)?$/.exec(url.pathname)?.[1]
    : /^[a-z0-9-]+\.slack\.com$/.test(url.hostname) ? /^\/archives\/([^/]+)(?:\/p\d+)?\/?$/.exec(url.pathname)?.[1] : undefined;
  return id !== undefined && CHANNEL.test(id) ? Option.some(id) : Option.none();
};
