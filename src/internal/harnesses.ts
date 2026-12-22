/** THE NAMED HARNESSES: `harnesses` in `~/.jive/skill-sync.jsonc`, each an agent another Slack app runs, by the name that settings use for it. */
import { Effect, Schema, SchemaIssue } from 'effect';
import { Timestamp } from './slack/api';
import { ChannelId, SlackUserId } from './slack/app';

/** What names a harness, a rule or a skill in the settings. */
export const SettingsName = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const Harnesses = Schema.Record(SettingsName, Schema.Struct({
  kind: Schema.Literal('slack'),
  channel: ChannelId,
  botUser: SlackUserId,
  threadTs: Schema.optionalKey(Timestamp),
}));
export type Harnesses = typeof Harnesses.Type;

const formatIssue = SchemaIssue.makeFormatterDefault();

/** The harnesses the settings name, or why one is not one: a mistyped key fails rather than being ignored. */
export const decodeHarnesses = (raw: unknown): Effect.Effect<Harnesses, string> => Effect.gen(function* () {
  if (raw === undefined) return {};
  const harnesses = yield* Effect.mapError(Schema.decodeUnknownEffect(Harnesses, { onExcessProperty: 'error' })(raw), (e) => 'harnesses: ' + formatIssue(e.issue));
  if (Object.hasOwn(harnesses, 't3')) return yield* Effect.fail('The harness name t3 is reserved');
  return harnesses;
});
