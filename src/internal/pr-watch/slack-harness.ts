import { richText } from '../comment-watch/source/slack-channel/format';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Option, Schema, Semaphore } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { SlackApi, Timestamp, firstBlockId, postedText, type Message } from '../comment-watch/source/slack-channel/api';
import { ChannelId, slackTokenFile, type SlackApp } from '../comment-watch/source/slack-channel/settings';

export interface SlackHarnessSettings {
  readonly kind: 'slack';
  readonly channel: string;
  readonly botUser: string;
  /** Omit to start one fresh thread per request. */
  readonly threadTs?: string;
}

interface Request {
  readonly slack?: SlackApp | undefined;
  readonly home: string;
  readonly settings: SlackHarnessSettings;
  readonly requestId: string;
  /** Keep inline formatting when publishing the brief to Slack. */
  readonly markdown?: boolean;
  readonly prompt: string;
  readonly signal: AbortSignal;
}

// Serialize work within a fixed thread. Also serialize duplicate calls to open the same
// new thread, without making unrelated PRs wait for one another.
const locks = new Map<string, { lock: Semaphore.Semaphore; users: number }>();

function authoredBy(message: Message, bot: { id: string; botId?: string }) {
  if (message.user !== undefined && message.user !== bot.id) return false;
  if (message.bot_id !== undefined && bot.botId && message.bot_id !== bot.botId) return false;
  return message.user === bot.id || (!!bot.botId && message.bot_id === bot.botId);
}

const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// A retry after an ambiguous write is read-only. Slack may still omit the post from
// history, so an empty search cannot authorize another chat.postMessage.
function* recover(api: SlackApi, settings: SlackHarnessSettings, requestId: string) {
  const { channel, threadTs } = settings;
  const me = yield* api.identity();
  yield* api.channel(channel);
  // Match SlackApi.postOnce's first block, including requests sent before local receipts.
  const blockId = 'skill-sync-' + digest([me.team, channel, threadTs, requestId]);
  const matches = (m: Message) => authoredBy(m, me) && Option.contains(firstBlockId(m), blockId);
  if (threadTs) {
    const messages = yield* api.thread({ channel, root: threadTs });
    return messages.find(m => m.thread_ts === threadTs && m.ts !== threadTs && matches(m))?.ts;
  }
  let page = yield* api.history({ channel });
  for (;;) {
    const found = page.messages.find(m => (!m.thread_ts || m.thread_ts === m.ts) && matches(m));
    if (found) return found.ts;
    if (!page.has_more && !page.response_metadata?.next_cursor) return undefined;
    const latest = page.messages.at(-1)!.ts;
    page = yield* api.history({ channel, latest });
    if (page.messages.length && page.messages[0]!.ts >= latest) throw new Error('Slack history did not advance');
  }
}

export function answerText(reply: Message, markdown = false) {
  const blocks = reply.blocks?.filter(b => b && typeof b === 'object' && 'type' in b && b.type === 'rich_text');
  return blocks?.length ? blocks.map(block => richText(block, markdown)).join('\n') : postedText(reply);
}

/** A harness answer is draft text only. It never enters the human command or approval path. */
export async function runSlackHarness(
  input: Request,
  options: { api?: SlackApi; client?: HttpClient.HttpClient; pollMs?: number; timeoutMs?: number } = {},
): Promise<string> {
  const { channel, threadTs, botUser } = input.settings;
  if (!Schema.is(ChannelId)(channel) || !/^[UW][A-Z0-9]+$/.test(botUser)
    || (threadTs !== undefined && !Schema.is(Timestamp)(threadTs))
    || !input.requestId.trim() || !input.prompt.trim()) throw new Error('Invalid Slack harness channel, bot, thread or request');
  input.signal.throwIfAborted();
  const key = JSON.stringify(threadTs ? [channel, 'thread', threadTs] : [channel, 'request', input.requestId]);
  const gate = locks.get(key) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
  gate.users++;
  locks.set(key, gate);
  const task = Effect.gen(function* () {
    // Claim at the HTTP write boundary. A crash or timeout while reading history
    // must leave the request free to try again.
    let claimed = false;
    const claim = () => {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(file, id, { flag: 'wx', mode: 0o600 });
      claimed = true;
    };
    const api = options.api ?? new SlackApi({
      client: HttpClient.tapRequest(options.client ?? (yield* HttpClient.HttpClient), request =>
        request.url.endsWith('/api/chat.postMessage') ? Effect.sync(claim) : Effect.void),
      tokenFile: slackTokenFile(input.home, input.slack), slack: input.slack,
    });
    const target = yield* api.botUser(botUser);
    const me = yield* api.identity();
    const id = digest([channel, threadTs, botUser, input.requestId, input.prompt]);
    const marker = 'FINAL-' + id.slice(0, 24);
    const requestId = 'harness:' + id;
    // Bind each logical ID to its original destination and prompt before sending. Store
    // only hashes, and preserve the existing Slack block ID and final marker on upgrade.
    const folder = join(input.home, '.jive', 'slack-harness');
    const file = join(folder, digest([me.team, input.requestId]));
    let request: string;
    if (existsSync(file)) {
      if (readFileSync(file, 'utf8') !== id) throw new Error('Conflicting Slack harness request ID');
      const found = yield* recover(api, input.settings, requestId);
      if (!found) throw new Error('Slack has not confirmed the previous harness request');
      request = found;
    } else {
      // With an injected API, postOnce is the last observable boundary before a write.
      if (options.api) claim();
      request = yield* Effect.gen(() => api.postOnce({
        channel,
        ...(threadTs ? { root: threadTs } : {}),
        mention: target.id,
        requestId,
        text: [
          input.prompt,
          'Return your complete answer in one reply to this thread. Put this exact line alone at the top of your final answer. Omit it from progress updates.',
          marker,
        ].join('\n\n'),
      })).pipe(Effect.tapErrorTag(['Refused', 'SignInExpired'], () => Effect.sync(() => {
        if (claimed) rmSync(file, { force: true });
      })));
      // postOnce can also discover an existing request made before local receipts.
      if (!claimed) claim();
    }
    const root = threadTs ?? request;
    const started = Date.now();
    for (;;) {
      const messages = yield* api.thread({ channel, root });
      for (const reply of messages) {
        if (reply.thread_ts !== root || reply.ts <= request) continue;
        // A bot_message may have no user. Never trust an app's editable display name.
        if (!authoredBy(reply, target)) continue;
        const [first, ...rest] = answerText(reply, input.markdown).split(/\r?\n/);
        if (first !== marker) continue;
        const body = rest.join('\n').trim();
        if (body) return body;
      }
      // Short drafts often finish within seconds. Slow down only for long-running reviews.
      yield* Effect.sleep(options.pollMs ?? (Date.now() - started < 30_000 ? 2_000 : 5_000));
    }
  });
  try {
    // On timeout or loss of the post response a retry re-reads the same marked Slack request.
    // There is intentionally no fallback to local model inference.
    return await Effect.runPromise(
      Effect.timeout(gate.lock.withPermit(task), options.timeoutMs ?? 15 * 60_000).pipe(Effect.provide(FetchHttpClient.layer)),
      { signal: input.signal },
    );
  } finally {
    if (--gate.users === 0) locks.delete(key);
  }
}
