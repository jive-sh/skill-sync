/**
 * THE NAMED HARNESSES: `harnesses` in `~/.jive/skill-sync.jsonc`, each the agent a workflow can be given, by the name that
 * settings use for it: a T3 project, reached through its Comment Router, or an agent another Slack app runs in a channel.
 */
import { Effect, Option, Schema, SchemaIssue } from 'effect';
import { Timestamp } from './slack/api';
import { ChannelId, SlackUserId } from './slack/app';

/** What names a harness, a rule or a skill in the settings. */
export const SettingsName = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const SlackHarness = Schema.Struct({
  kind: Schema.Literal('slack'),
  channel: ChannelId,
  botUser: SlackUserId,
  threadTs: Schema.optionalKey(Timestamp),
});
const T3Harness = Schema.Struct({ kind: Schema.Literal('t3'), project: Schema.NonEmptyString });
const Harness = Schema.Union([SlackHarness, T3Harness]);
export type Harness = typeof Harness.Type;
const Harnesses = Schema.Record(SettingsName, Harness);
export type Harnesses = typeof Harnesses.Type;

const formatIssue = SchemaIssue.makeFormatterDefault();

/** The harnesses the settings name, or why one is not one: a mistyped key fails rather than being ignored. */
export const decodeHarnesses = (raw: unknown): Effect.Effect<Harnesses, string> =>
  Option.match(Option.fromUndefinedOr(raw), {
    onNone: () => Effect.succeed({}),
    onSome: (value) => Effect.mapError(
      Schema.decodeUnknownEffect(Harnesses, { onExcessProperty: 'error' })(value),
      (e) => 'harnesses: ' + formatIssue(e.issue),
    ),
  });

/** The harness a setting names; none where `harnesses` has no entry of that name. */
export const harnessNamedOption = ({ harnesses, name }: { readonly harnesses: Harnesses; readonly name: string }): Option.Option<Harness> =>
  Object.hasOwn(harnesses, name) ? Option.fromUndefinedOr(harnesses[name]) : Option.none();

/** The harness a setting names; none where `harnesses` has no entry of that name. */
export const harnessNamed = (input: { readonly harnesses: Harnesses; readonly name: string }): Harness | undefined =>
  Option.getOrUndefined(harnessNamedOption(input));

/** What a setting is told that names a harness the file does not define. */
export const undefinedHarness = ({ setting, name }: { readonly setting: string; readonly name: string }): string =>
  `${setting} is "${name}", and "harnesses" defines no "${name}". Add it there: "${name}": {"kind": "t3", "project": "<T3 project id>"} for a T3 project, `
  + `or "${name}": {"kind": "slack", "channel": "<channel ID>", "botUser": "<user ID>"} for an agent in a Slack channel`;
