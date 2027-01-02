/** THIS MACHINE'S SLACK APP: which installation it is, where its tokens are kept, and what names a channel. */
import { Option, Schema } from 'effect';
import path from 'node:path';

export const CHANNEL = /^[CG][A-Z0-9]+$/;
export const ChannelId = Schema.String.check(Schema.isPattern(CHANNEL));
export const SLACK_USER = /^[UW][A-Z0-9]+$/;
export const SlackUserId = Schema.String.check(Schema.isPattern(SLACK_USER));

// Only the installation identity and the private file's basename belong in the machine settings.
export const SlackApp = Schema.Struct({
  appId: Schema.String.check(Schema.isPattern(/^A[A-Z0-9]+$/)),
  teamId: Schema.String.check(Schema.isPattern(/^T[A-Z0-9]+$/)),
  botUser: SlackUserId,
  tokenFile: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^comment-watch-slack-tokens(?:-[a-zA-Z0-9_-]+)?$/))),
});
export type SlackApp = typeof SlackApp.Type;
export const slackTokenFile = (home: string, slack?: SlackApp) => {
  const tokenFile = Option.fromUndefinedOr(slack).pipe(
    Option.flatMap((app) => Option.fromUndefinedOr(app.tokenFile)),
    Option.getOrElse(() => 'comment-watch-slack-tokens'),
  );
  return path.join(home, '.jive', tokenFile);
};
