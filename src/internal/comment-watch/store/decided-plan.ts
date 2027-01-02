import { Option, Schema } from 'effect';

const DiscordVerdict = Schema.fromJsonString(Schema.Struct({ channel: Schema.String, message: Schema.String }));
const SlackVerdict = Schema.fromJsonString(Schema.Struct({
  team: Schema.optionalKey(Schema.String), bot: Schema.optionalKey(Schema.String), channel: Schema.optionalKey(Schema.String),
  watchId: Schema.optionalKey(Schema.String), generation: Schema.optionalKey(Schema.String), root: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String), plan: Schema.optionalKey(Schema.String),
}));

/**
 * The plan a verdict's reference names, the same for every verdict on that plan; none where its source tells them apart by
 * their keys alone. A typed verdict is a reply of its own, and its reference still names the plan it decides.
 */
export const decidedPlan = ({ source, ref }: { readonly source: string; readonly ref: string }): Option.Option<string> => {
  if (source === 'discord') {
    return Option.map(Schema.decodeUnknownOption(DiscordVerdict)(ref), ({ channel, message }) => JSON.stringify({ channel, message }));
  }
  if (source !== 'slack') return Option.none();
  return Option.flatMap(Schema.decodeUnknownOption(SlackVerdict)(ref), ({ team, bot, channel, watchId, generation, root, message, plan }) =>
    Option.map(
      Option.orElse(Option.fromUndefinedOr(plan), () => Option.fromUndefinedOr(message)),
      (resolvedPlan) => JSON.stringify({ team, bot, channel, watchId, generation, root, plan: resolvedPlan }),
    ));
};
