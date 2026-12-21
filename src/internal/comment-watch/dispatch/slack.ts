import { Effect, Option, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { runSlackHarness, type SlackHarnessSettings } from '../../pr-watch/slack-harness';
import { keyOf } from '../key';
import { PLAN } from '../protocol';
import type { CommentWatchSettings } from '../settings';
import type { ICommentSource, ServiceUnavailable } from '../source/interface';
import type { WatchStoreError } from '../store/interface';
import { DRAFTING_INSTRUCTIONS, DraftingDispatcher, draftingUnavailable, type DraftingTurn, type IDraftingSession } from './drafting';
import type { Assignment, Origin } from './experiment';

const Channel = Schema.fromJsonString(Schema.Struct({ channel: Schema.String, parent: Schema.optionalKey(Schema.String) }));
const Receipt = Schema.fromJsonString(Schema.Struct({ prompt: Schema.String, draft: Schema.optionalKey(Schema.NonEmptyString) }));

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
  const variants = Object.entries(input.harnesses).map(([name, settings]) => ({
    name: `slack:${name}` as const,
    route: new DraftingDispatcher({
      sources: input.activeSources,
      session: new SlackSession({ home: input.home, slack: input.slack, folder: input.folder, settings, invoke, signal: stop.signal }),
    }),
  }));
  return { variants, channelRoutes, stop: () => stop.abort() };
}

const unavailable = (reason: string) => draftingUnavailable({ service: 'Slack harness', reason });

/** The claimed prompt includes any reminder context. Keep it unchanged across restarts so Slack can recover the
 * same request and its answer, even if the source thread has since changed. The watch still validates every draft. */
class SlackSession implements IDraftingSession {
  readonly service = 'Slack harness';
  private readonly running = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly folder: string;

  constructor(private readonly config: {
    readonly home: string;
    readonly slack?: CommentWatchSettings['slack'];
    readonly folder: string;
    readonly settings: SlackHarnessSettings;
    readonly invoke: typeof runSlackHarness;
    readonly signal: AbortSignal;
  }) {
    const { channel, botUser, threadTs } = config.settings;
    const target = keyOf({ of: 'slack', id: JSON.stringify([channel, botUser, threadTs]) });
    this.folder = path.join(config.folder, 'slack-harness', target);
  }

  private receipt(id: string) { return path.join(this.folder, keyOf({ of: 'comment', id }) + '.json'); }

  private save(file: string, data: typeof Receipt.Type) {
    fs.writeFileSync(file + '.pending', JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(file + '.pending', file);
  }

  *turn({ id, run, message, beforeSend, wake }: DraftingTurn): Effect.fn.Return<Option.Option<string>, ServiceUnavailable | WatchStoreError> {
    if (this.running.has(id)) return Option.none();
    if (this.failed.delete(id)) return yield* Effect.fail(unavailable('Slack did not confirm a draft. The next attempt will reconcile the same request.'));
    const file = this.receipt(id);
    const { home, slack, settings, signal, invoke } = this.config;
    const saved = yield* Effect.try({
      try: (): typeof Receipt.Type => {
        if (run.dispatched !== null) return Schema.decodeUnknownSync(Receipt)(fs.readFileSync(file, 'utf8'));
        fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        const prompt = [DRAFTING_INSTRUCTIONS, 'Do not use tools or send any messages outside this thread.', message].join('\n\n');
        this.save(file, { prompt });
        return { prompt };
      },
      catch: () => unavailable('could not persist or recover the assigned Slack request'),
    });
    if (saved.draft !== undefined) return Option.some(slackCommentDraft(saved.draft));
    if (run.dispatched === null) yield* beforeSend;
    this.running.add(id);
    void invoke({ home, slack, settings, signal, requestId: 'comment:' + id, prompt: saved.prompt })
      .then(draft => { if (!signal.aborted) this.save(file, { ...saved, draft }); })
      .catch(() => { this.failed.add(id); })
      .finally(() => {
        this.running.delete(id);
        if (!signal.aborted) wake();
      });
    return Option.none();
  }

  release(id: string) {
    this.failed.delete(id);
    fs.rmSync(this.receipt(id), { force: true });
  }
}
