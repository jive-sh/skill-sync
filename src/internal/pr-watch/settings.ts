import { Effect, Schema, SchemaIssue } from 'effect';
import { SettingsName as Name, type Harnesses } from '../harnesses';
import { ChannelId, SLACK_USER, type SlackApp } from '../slack/app';

const Flag = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)));
const RuleSchema = Schema.Struct({
  id: Name,
  organization: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/)),
  needsMyReview: Flag,
  needsTeamReview: Flag,
  intakeChannels: Schema.Array(ChannelId).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  destination: Name,
  mention: Schema.optionalKey(Schema.NonEmptyString),
  onFirstRun: Schema.Literals(['recordExisting', 'includeExisting']).pipe(Schema.withDecodingDefaultKey(Effect.succeed('recordExisting' as const))),
  brief: Schema.Struct({ skill: Name, harness: Name }),
  draftReview: Schema.Literal(false).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false as const))),
});
export type Rule = typeof RuleSchema.Type;
const Watch = Schema.Struct({
  pollSeconds: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 86400 })).pipe(Schema.withDecodingDefaultKey(Effect.succeed(60))),
  rules: Schema.Array(RuleSchema),
});
/** A Slack or Discord channel a rule can name as its destination. `harness` answers what people write there. */
export interface Channel {
  readonly id: string;
  readonly kind: 'slack-channel' | 'discord-channel';
  readonly channel: string;
  readonly project: string;
  readonly harness?: string;
}
/** What the rules refer to elsewhere in the machine settings. */
export interface MachineSettings {
  readonly slack?: SlackApp;
  readonly channels: ReadonlyArray<Channel>;
  readonly harnesses: Harnesses;
}
export interface PrSettings extends Pick<MachineSettings, 'slack' | 'harnesses'> {
  readonly destinations: ReadonlyMap<string, Channel>;
  readonly watch: typeof Watch.Type;
}

/** The `pullRequestWatch` settings, once everything its rules name is there. */
export function prSettings(raw: Record<string, unknown>, { slack, channels, harnesses }: MachineSettings): PrSettings {
  const decoded = Schema.decodeUnknownResult(Watch, { onExcessProperty: 'error' })('pullRequestWatch' in raw ? raw['pullRequestWatch'] : { rules: [] });
  if (decoded._tag === 'Failure') throw new Error('pullRequestWatch: ' + SchemaIssue.makeFormatterDefault()(decoded.failure.issue));
  const watch = decoded.success;
  const destinations = new Map(channels.map((channel) => [channel.id, channel]));
  const ids = new Set<string>();
  for (const rule of watch.rules) {
    const problem = (what: string) => new Error('pullRequestWatch rule ' + rule.id + ': ' + what);
    if (ids.has(rule.id)) throw problem('duplicate id');
    ids.add(rule.id);
    const dest = destinations.get(rule.destination);
    if (!dest) throw problem('destination ' + rule.destination + ' must name a Slack or Discord channel in commentWatch.sources');
    if (rule.mention && !(dest.kind === 'slack-channel' ? SLACK_USER : /^\d{1,20}$/).test(rule.mention)) throw problem('invalid destination mention');
    if (!rule.needsMyReview && !rule.needsTeamReview && !rule.intakeChannels.length) throw problem('enable at least one input');
    if (new Set(rule.intakeChannels).size !== rule.intakeChannels.length) throw problem('duplicate intake channel');
    if (dest.kind === 'slack-channel' && rule.intakeChannels.includes(dest.channel)) throw problem('destination cannot also be an intake channel');
    const name = rule.brief.harness;
    if (name !== 't3' && !Object.hasOwn(harnesses, name)) throw problem('unknown brief harness ' + name);
  }
  return { destinations, harnesses, watch, ...(slack && { slack }) };
}
