import { Array as EffectArray, Option } from 'effect';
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
  const lines = draft.trimEnd().split(/\r?\n/);
  const maybeHeading = EffectArray.head(lines);
  if (!Option.exists(maybeHeading, (heading) => /^- (?:Plan|\*Plan\*|\*\*Plan\*\*)[ \t]*$/.test(heading))) return draft;
  const rawBody = lines.slice(1);
  // The final model line is outside the list. Preserve it for the shared reply check.
  const maybeModel = Option.filter(EffectArray.last(rawBody), (line) => line.trimStart().startsWith(MODEL_LINE.trimEnd()));
  const body = Option.isSome(maybeModel) ? rawBody.slice(0, -1) : rawBody;
  const maybeIndent = Option.flatMap(
    EffectArray.findFirst(body, (line) => line.trim().length > 0),
    (line) => Option.flatMap(
      Option.fromNullOr(line.match(/^([ \t]+)(?:[-*+]|\d+[.)])\s+/)),
      (match) => Option.flatMap(EffectArray.get(match, 1), Option.fromUndefinedOr),
    ),
  );
  if (Option.isNone(maybeIndent)) return draft;
  const indent = maybeIndent.value;
  if (body.some((line) => line.trim().length > 0 && !line.startsWith(indent))) return draft;
  const model = Option.match(maybeModel, { onNone: () => [], onSome: (line) => [line] });
  return [PLAN, ...body.map((line) => line.slice(indent.length)), ...model].join('\n');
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
