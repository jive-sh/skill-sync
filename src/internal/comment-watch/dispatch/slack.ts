import { Option, Schema } from 'effect';
import path from 'node:path';
import { runSlackHarness, type SlackHarnessSettings } from '../../pr-watch/slack-harness';
import { keyOf } from '../key';
import { PLAN } from '../protocol';
import type { CommentWatchSettings } from '../settings';
import type { ICommentSource } from '../source/interface';
import { DraftingDispatcher } from './drafting';
import { DurableDraftingSession } from './durable-session';
import type { Assignment, Origin } from './experiment';

const Channel = Schema.fromJsonString(Schema.Struct({ channel: Schema.String, parent: Schema.optionalKey(Schema.String) }));
// Slack turns Markdown lists into native bullets and stores bold as metadata. Restore only
// the watch's list syntax and leading plan heading, leaving PR briefs and other prose alone.
export function slackCommentDraft(answer: string): string {
  const draft = answer.replace(/^([ \t]*)•[ \t]+/gm, '$1- ')
    .replace(/^(?:Plan|\*Plan\*)[ \t]*(?=\r?\n)/, PLAN);
  // Claude sometimes makes Plan the parent bullet. Promote it only when the whole
  // response belongs to that parent, keeping any deeper list structure intact.
  const [heading, ...body] = draft.split(/\r?\n/);
  if (!/^- (?:Plan|\*Plan\*|\*\*Plan\*\*)[ \t]*$/.test(heading!)) return draft;
  const indent = body.find(line => line.trim())?.match(/^([ \t]+)(?:[-*+]|\d+[.)])\s+/)?.[1];
  if (!indent || body.some(line => line.trim() && !line.startsWith(indent))) return draft;
  return [PLAN, ...body.map(line => line.slice(indent.length))].join('\n');
}

/** Bind only explicitly selected channels. The flag split still controls all other new conversations. */
export function channelDispatch(input: {
  readonly home: string;
  readonly slack?: CommentWatchSettings['slack'];
  readonly folder: string;
  readonly activeSources: ReadonlyArray<ICommentSource>;
  readonly sources: CommentWatchSettings['sources'];
  readonly harnesses: Readonly<Record<string, SlackHarnessSettings>>;
}, invoke = runSlackHarness) {
  const stop = new AbortController();
  const routes = new Map<string, Assignment>();
  for (const source of input.sources) {
    if ((source.kind !== 'discord-channel' && source.kind !== 'slack-channel') || !source.harness) continue;
    const name = source.harness;
    if (name !== 't3' && !Object.hasOwn(input.harnesses, name)) throw new Error('Unknown Comment watch harness ' + name);
    const platform = source.kind === 'discord-channel' ? 'discord' : 'slack';
    routes.set(platform + '/' + source.channel, name === 't3' ? 't3' : `slack:${name}`);
  }
  const channelRoutes = ({ source, ref }: Origin) => {
    if (!routes.size || (source !== 'slack' && source !== 'discord')) return undefined;
    const parsed = Schema.decodeUnknownOption(Channel)(ref);
    if (Option.isNone(parsed)) return undefined;
    const { channel, parent } = parsed.value;
    return routes.get(source + '/' + (source === 'discord' ? parent ?? channel : channel));
  };
  // Retain named routes while defined, so previously assigned conversations can finish after a split change.
  const session = (settings: SlackHarnessSettings) => {
    const { channel, botUser, threadTs } = settings;
    const target = keyOf({ of: 'slack', id: JSON.stringify([channel, botUser, threadTs]) });
    return new DurableDraftingSession({
      service: 'Slack harness', folder: path.join(input.folder, 'slack-harness', target), signal: stop.signal,
      decode: slackCommentDraft,
      invoke: (requestId, prompt) => invoke({ home: input.home, slack: input.slack, settings, signal: stop.signal, requestId, prompt }),
    });
  };
  const variants = Object.entries(input.harnesses).map(([name, settings]) => ({
    name: `slack:${name}` as const,
    route: new DraftingDispatcher({
      sources: input.activeSources,
      session: session(settings),
    }),
  }));
  return { variants, channelRoutes, stop: () => stop.abort() };
}
