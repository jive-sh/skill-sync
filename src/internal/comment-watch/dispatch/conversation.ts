import { Option, Schema } from 'effect';
import { keyOf } from '../key';
import type { SourceEvent } from '../source/interface';

const Discord = Schema.fromJsonString(Schema.Struct({
  message: Schema.String, thread: Schema.optionalKey(Schema.String), root: Schema.optionalKey(Schema.String),
}));
const Slack = Schema.fromJsonString(Schema.Struct({
  team: Schema.String, channel: Schema.String, root: Schema.String,
  bot: Schema.String, watchId: Schema.optionalKey(Schema.String), generation: Schema.optionalKey(Schema.String),
}));

export const slackChannelOf = (ref: string): string | undefined =>
  Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(Slack)(ref), value => value.channel));

/** Thread starters and replies have different message IDs. Never use a whole channel or project as a conversation. */
export const conversationKey = (source: string, event: Pick<SourceEvent, 'target' | 'ref'>) => {
  const project = event.target.kind === 'project' ? event.target.id : event.target.url;
  const of = JSON.stringify([source, project]);
  if (source === 'discord') {
    const ref = Schema.decodeUnknownOption(Discord)(event.ref);
    if (Option.isSome(ref)) return keyOf({ of, id: ref.value.thread ?? ref.value.root ?? ref.value.message });
  }
  if (source === 'slack') {
    const ref = Schema.decodeUnknownOption(Slack)(event.ref);
    if (Option.isSome(ref)) return keyOf({ of, id: JSON.stringify(ref.value) });
  }
  // Doc, Confluence and pull request refs already address the whole conversation.
  return keyOf({ of, id: event.ref });
};
