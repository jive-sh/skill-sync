import { createHash } from 'node:crypto';
import { Effect, Schema, Semaphore } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { SlackApi, Timestamp, postedText, type Message } from '../comment-watch/source/slack-channel/api';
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
  readonly prompt: string;
  readonly signal: AbortSignal;
}

// Serialize work within a fixed thread. Also serialize duplicate calls to open the same
// new thread, without making unrelated PRs wait for one another.
const locks = new Map<string, { lock: Semaphore.Semaphore; users: number }>();

// Claude Tag's notification text collapses line breaks. Use its rich text so the marker
// must still occupy a line of its own, and exclude the session footer and buttons.
function richText(value: unknown): string {
  if (!value || typeof value !== 'object' || !('type' in value)) return '';
  const children: unknown[] = 'elements' in value && Array.isArray(value.elements) ? value.elements : [];
  const text = 'text' in value && typeof value.text === 'string' ? value.text : '';
  switch (value.type) {
    case 'rich_text': return children.map(richText).join('\n');
    case 'rich_text_list': {
      const ordered = 'style' in value && value.style === 'ordered';
      return children.map((item, i) => (ordered ? (i + 1) + '. ' : '• ') + richText(item)).join('\n');
    }
    case 'rich_text_section':
    case 'rich_text_quote':
    case 'rich_text_preformatted': return children.map(richText).join('');
    case 'text': return text;
    case 'link': {
      if (!('url' in value) || typeof value.url !== 'string') return text;
      return text && text !== value.url ? text + ' (' + value.url + ')' : value.url;
    }
    case 'emoji': return 'name' in value ? ':' + value.name + ':' : '';
    case 'user': return 'user_id' in value ? '@' + value.user_id : '';
    case 'channel': return 'channel_id' in value ? '#' + value.channel_id : '';
    default: return '';
  }
}

function answerText(reply: Message) {
  const blocks = reply.blocks?.filter(b => b && typeof b === 'object' && 'type' in b && b.type === 'rich_text');
  return blocks?.length ? blocks.map(richText).join('\n') : postedText(reply);
}

/** A harness answer is draft text only. It never enters the human command or approval path. */
export async function runSlackHarness(
  input: Request,
  options: { api?: SlackApi; pollMs?: number; timeoutMs?: number } = {},
): Promise<string> {
  const { channel, threadTs, botUser } = input.settings;
  if (!Schema.is(ChannelId)(channel) || !/^[UW][A-Z0-9]+$/.test(botUser)
    || (threadTs !== undefined && !Schema.is(Timestamp)(threadTs))
    || !input.requestId.trim() || !input.prompt.trim()) throw new Error('Invalid Slack harness channel, bot, thread or request');
  input.signal.throwIfAborted();
  const key = JSON.stringify([input.home, channel, threadTs ?? input.requestId]);
  const gate = locks.get(key) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
  gate.users++;
  locks.set(key, gate);
  const task = Effect.gen(function* () {
    const api = options.api ?? new SlackApi({ client: yield* HttpClient.HttpClient, tokenFile: slackTokenFile(input.home, input.slack), slack: input.slack });
    const target = yield* api.botUser(botUser);
    const id = createHash('sha256').update(JSON.stringify([channel, threadTs, botUser, input.requestId, input.prompt])).digest('hex');
    const marker = 'FINAL-' + id.slice(0, 24);
    const request = yield* api.postOnce({
      channel,
      ...(threadTs ? { root: threadTs } : {}),
      mention: target.id,
      requestId: 'harness:' + id,
      text: [
        input.prompt,
        'Return your complete answer in one reply to this thread. Put this exact line alone at the top of your final answer. Omit it from progress updates.',
        marker,
      ].join('\n\n'),
    });
    const root = threadTs ?? request;
    for (;;) {
      const messages = yield* api.thread({ channel, root });
      for (const reply of messages) {
        if (reply.thread_ts !== root || reply.ts <= request) continue;
        // A bot_message may have no user. Never trust an app's editable display name.
        if (reply.user !== undefined && reply.user !== target.id) continue;
        if (reply.bot_id && target.botId && reply.bot_id !== target.botId) continue;
        if (reply.user !== target.id && (!target.botId || reply.bot_id !== target.botId)) continue;
        const [first, ...rest] = answerText(reply).trim().split(/\r?\n/);
        if (first !== marker) continue;
        const body = rest.join('\n').trim();
        if (body) return body;
      }
      yield* Effect.sleep(options.pollMs ?? 10_000);
    }
  });
  try {
    // On timeout or loss of the post response a retry re-reads the same marked Slack request.
    // There is intentionally no fallback to local model inference.
    return await Effect.runPromise(
      gate.lock.withPermit(Effect.timeout(task, options.timeoutMs ?? 15 * 60_000)).pipe(Effect.provide(FetchHttpClient.layer)),
      { signal: input.signal },
    );
  } finally {
    if (--gate.users === 0) locks.delete(key);
  }
}
