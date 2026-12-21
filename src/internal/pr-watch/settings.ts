import { Effect, Schema, SchemaIssue } from 'effect';
import type { CommentWatchSettings } from '../comment-watch/settings';
import { ChannelId } from '../comment-watch/source/slack-channel/settings';
import { Timestamp } from '../comment-watch/source/slack-channel/api';

const Name = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const User = /^[UW][A-Z0-9]+$/;
const Harness = Schema.Struct({
  kind: Schema.Literal('slack'),
  channel: ChannelId,
  botUser: Schema.String.check(Schema.isPattern(User)),
  threadTs: Schema.optionalKey(Timestamp),
});
const Harnesses = Schema.Record(Name, Harness);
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
type Destination = Extract<CommentWatchSettings['sources'][number], { kind: 'discord-channel' | 'slack-channel' }>;
export interface PrSettings extends Pick<CommentWatchSettings, 'slack'> {
  readonly destinations: ReadonlyMap<string, Destination>;
  readonly harnesses: typeof Harnesses.Type;
  readonly watch: typeof Watch.Type;
}

export function prSettings(raw: Record<string, unknown>, comments: CommentWatchSettings): PrSettings {
  function read<T>(key: string, schema: Schema.Codec<T, unknown>, fallback: T): T {
    if (!(key in raw)) return fallback;
    const result = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(raw[key]);
    if (result._tag === 'Failure') throw new Error(key + ': ' + SchemaIssue.makeFormatterDefault()(result.failure.issue));
    return result.success;
  }
  const harnesses = read('harnesses', Harnesses, {});
  const watch = read('pullRequestWatch', Watch, { pollSeconds: 60, rules: [] });
  const destinations = new Map<string, Destination>();
  const ids = new Set<string>();
  if (Object.hasOwn(harnesses, 't3')) throw new Error('The harness name t3 is reserved');
  for (const [name, harness] of Object.entries(harnesses)) {
    if (harness.botUser === comments.slack?.botUser) {
      throw new Error('harnesses.' + name + '.botUser must differ from commentWatch.slack.botUser');
    }
  }
  for (const source of comments.sources) {
    if (source.kind !== 'slack-channel' && source.kind !== 'discord-channel') continue;
    const { id, harness } = source;
    if (harness && harness !== 't3' && !Object.hasOwn(harnesses, harness)) throw new Error('Unknown Comment watch harness ' + harness);
    if (!id) continue;
    if (destinations.has(id)) throw new Error('Duplicate commentWatch channel id ' + id);
    destinations.set(id, source);
  }
  for (const rule of watch.rules) {
    const problem = (what: string) => new Error('pullRequestWatch rule ' + rule.id + ': ' + what);
    if (ids.has(rule.id)) throw problem('duplicate id');
    ids.add(rule.id);
    const dest = destinations.get(rule.destination);
    if (!dest) throw problem('destination ' + rule.destination + ' must name a Slack or Discord channel in commentWatch.sources');
    if (rule.mention && !(dest.kind === 'slack-channel' ? User : /^\d{1,20}$/).test(rule.mention)) throw problem('invalid destination mention');
    if (!rule.needsMyReview && !rule.needsTeamReview && !rule.intakeChannels.length) throw problem('enable at least one input');
    if (new Set(rule.intakeChannels).size !== rule.intakeChannels.length) throw problem('duplicate intake channel');
    if (dest.kind === 'slack-channel' && rule.intakeChannels.includes(dest.channel)) throw problem('destination cannot also be an intake channel');
    const name = rule.brief.harness;
    if (name !== 't3' && !Object.hasOwn(harnesses, name)) throw problem('unknown brief harness ' + name);
  }
  return { destinations, harnesses, watch, ...(comments.slack && { slack: comments.slack }) };
}
