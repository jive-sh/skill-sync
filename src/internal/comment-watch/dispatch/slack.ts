import path from 'node:path';
import type { Harnesses } from '../../harnesses';
import { runSlackHarness, type SlackHarnessSettings } from '../../slack-harness';
import { keyOf } from '../key';
import { MODEL_LINE, PLAN } from '../protocol';
import type { CommentWatchSettings } from '../settings';
import type { ICommentSource } from '../source/interface';
import { DraftingDispatcher } from './drafting';
import { DurableDraftingSession } from './durable-session';

// Slack turns Markdown lists into native bullets and stores bold as metadata. Restore only
// the watch's list syntax and leading plan heading, leaving other prose alone.
export function slackCommentDraft(answer: string): string {
  const draft = answer.replace(/^([ \t]*)•[ \t]+/gm, '$1- ')
    .replace(/^(?:Plan|\*Plan\*)[ \t]*(?=\r?\n)/, PLAN);
  // Claude sometimes makes Plan the parent bullet. Promote it only when the whole
  // response belongs to that parent, keeping any deeper list structure intact.
  const [heading, ...body] = draft.trimEnd().split(/\r?\n/);
  if (!/^- (?:Plan|\*Plan\*|\*\*Plan\*\*)[ \t]*$/.test(heading!)) return draft;
  // The final model line is outside the list. Preserve it for the shared reply check.
  const model = body.at(-1)?.trimStart().startsWith(MODEL_LINE.trimEnd()) ? body.splice(-1) : [];
  const indent = body.find(line => line.trim())?.match(/^([ \t]+)(?:[-*+]|\d+[.)])\s+/)?.[1];
  if (!indent || body.some(line => line.trim() && !line.startsWith(indent))) return draft;
  return [PLAN, ...body.map(line => line.slice(indent.length)), ...model].join('\n');
}

/** A route for each harness of kind `slack`, whichever one the workflow names now: a conversation keeps the one it was given. */
export function channelDispatch(input: {
  readonly home: string;
  readonly slack?: CommentWatchSettings['slack'];
  readonly folder: string;
  readonly activeSources: ReadonlyArray<ICommentSource>;
  readonly harnesses: Harnesses;
}, invoke = runSlackHarness) {
  const stop = new AbortController();
  const session = (settings: SlackHarnessSettings) => {
    const { channel, botUser, threadTs } = settings;
    const target = keyOf({ of: 'slack', id: JSON.stringify([channel, botUser, threadTs]) });
    return new DurableDraftingSession({
      service: 'Slack harness', folder: path.join(input.folder, 'slack-harness', target), signal: stop.signal,
      decode: slackCommentDraft,
      invoke: (requestId, prompt) => invoke({ home: input.home, slack: input.slack, settings, signal: stop.signal, requestId, prompt }),
    });
  };
  const variants = Object.entries(input.harnesses).flatMap(([name, settings]) => settings.kind !== 'slack' ? [] : [{
    name: `slack:${name}` as const,
    route: new DraftingDispatcher({
      sources: input.activeSources,
      session: session(settings),
    }),
  }]);
  return { variants, stop: () => stop.abort() };
}
