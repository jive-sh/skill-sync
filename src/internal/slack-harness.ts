import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Array as EffectArray, Effect, Option, Schema, Semaphore } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { COMMAND_GUIDE } from './harness-commands/syntax';
import { SlackApi, Timestamp, answerText, authoredBy, firstBlockId, type Message } from './slack/api';
import { ChannelId, slackTokenFile, type SlackApp } from './slack/app';

const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));

const isRootMessage = (message: Message): boolean =>
  Option.match(Option.fromUndefinedOr(message.thread_ts), { onNone: () => true, onSome: (threadTs) => threadTs === message.ts });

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
  /** Keep inline formatting for Slack output. */
  readonly markdown?: boolean;
  readonly prompt: string;
  readonly signal: AbortSignal;
}

// Serialize work within a fixed thread. Also serialize duplicate calls to open the same
// new thread, without making unrelated requests wait for one another.
const locks = new Map<string, { lock: Semaphore.Semaphore; users: number }>();

const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// A retry after an ambiguous write is read-only. Slack may still omit the post from
// history, so an empty search cannot authorize another chat.postMessage.
function* recover(api: SlackApi, settings: SlackHarnessSettings, requestId: string) {
  const { channel } = settings;
  const maybeThreadTs = Option.fromUndefinedOr(settings.threadTs);
  const me = yield* api.identity();
  yield* api.channel(channel);
  // Match SlackApi.postOnce's first block, including requests sent before local receipts.
  const blockId = 'skill-sync-' + digest([me.team, channel, Option.getOrUndefined(maybeThreadTs), requestId]);
  const matches = (m: Message) => authoredBy(m, me) && Option.contains(firstBlockId(m), blockId);
  if (Option.isSome(maybeThreadTs)) {
    const threadTs = maybeThreadTs.value;
    const messages = yield* api.thread({ channel, root: threadTs });
    return Option.map(
      EffectArray.findFirst(messages, (m) => Option.contains(Option.fromUndefinedOr(m.thread_ts), threadTs) && m.ts !== threadTs && matches(m)),
      (m) => m.ts,
    );
  }
  let page = yield* api.history({ channel });
  for (;;) {
    const found = EffectArray.findFirst(page.messages, (m) => isRootMessage(m) && matches(m));
    if (Option.isSome(found)) return Option.some(found.value.ts);
    const hasMore = Option.contains(Option.fromUndefinedOr(page.has_more), true);
    const hasNextCursor = Option.exists(
      Option.flatMap(Option.fromUndefinedOr(page.response_metadata), (meta) => Option.fromUndefinedOr(meta.next_cursor)),
      (cursor) => cursor.length > 0,
    );
    if (!hasMore && !hasNextCursor) return Option.none<string>();
    const maybeLatest = Option.map(EffectArray.last(page.messages), (m) => m.ts);
    if (Option.isNone(maybeLatest)) return Option.none<string>();
    const latest = maybeLatest.value;
    page = yield* api.history({ channel, latest });
    if (Option.exists(EffectArray.head(page.messages), (first) => first.ts >= latest)) throw new Error('Slack history did not advance');
  }
}

/** A harness answer is draft text only. It never enters the human command or approval path. */
export async function runSlackHarness(
  input: Request,
  options: { api?: SlackApi; client?: HttpClient.HttpClient; pollMs?: number; timeoutMs?: number } = {},
): Promise<string> {
  const { channel, botUser } = input.settings;
  const maybeThreadTs = Option.fromUndefinedOr(input.settings.threadTs);
  if (!Schema.is(ChannelId)(channel) || !/^[UW][A-Z0-9]+$/.test(botUser)
    || Option.exists(maybeThreadTs, (ts) => !Schema.is(Timestamp)(ts))
    || !input.requestId.trim() || !input.prompt.trim()) throw new Error('Invalid Slack harness channel, bot, thread or request');
  input.signal.throwIfAborted();
  const key = JSON.stringify(Option.match(maybeThreadTs, {
    onNone: () => [channel, 'request', input.requestId],
    onSome: (threadTs) => [channel, 'thread', threadTs],
  }));
  const gate = Option.getOrElse(mapGet(locks, key), () => ({ lock: Semaphore.makeUnsafe(1), users: 0 }));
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
    const maybeOptionsApi = Option.fromUndefinedOr(options.api);
    const maybeOptionsClient = Option.fromUndefinedOr(options.client);
    const api = Option.isSome(maybeOptionsApi)
      ? maybeOptionsApi.value
      : new SlackApi({
        client: HttpClient.tapRequest(
          Option.isSome(maybeOptionsClient) ? maybeOptionsClient.value : (yield* HttpClient.HttpClient),
          (request) => (request.url.endsWith('/api/chat.postMessage') ? Effect.sync(claim) : Effect.void),
        ),
        tokenFile: slackTokenFile(input.home, input.slack),
        slack: input.slack,
      });
    const target = yield* api.botUser(botUser);
    const me = yield* api.identity();
    const id = digest([channel, Option.getOrUndefined(maybeThreadTs), botUser, input.requestId, input.prompt]);
    const marker = 'FINAL-' + id.slice(0, 24);
    const requestId = 'harness:' + id;
    // Bind each logical ID to its original destination and prompt before sending. Store
    // only hashes, and preserve the existing Slack block ID and final marker on upgrade.
    const folder = join(input.home, '.jive', 'slack-harness');
    const file = join(folder, digest([me.team, input.requestId]));
    let request: string;
    if (existsSync(file)) {
      if (readFileSync(file, 'utf8') !== id) throw new Error('Conflicting Slack harness request ID');
      const maybeFound = yield* recover(api, input.settings, requestId);
      if (Option.isNone(maybeFound)) throw new Error('Slack has not confirmed the previous harness request');
      request = maybeFound.value;
    } else {
      // With an injected API, postOnce is the last observable boundary before a write.
      if (Option.isSome(maybeOptionsApi)) claim();
      request = yield* Effect.gen(() => api.postOnce({
        channel,
        ...(Option.isSome(maybeThreadTs) ? { root: maybeThreadTs.value } : {}),
        mention: target.id,
        requestId,
        text: [
          input.prompt,
          COMMAND_GUIDE,
          'Return your complete answer in one reply to this thread. Put this exact line alone at the top of your final answer. Omit it from progress updates and commands.',
          marker,
        ].join('\n\n'),
      })).pipe(Effect.tapErrorTag(['Refused', 'SignInExpired'], () => Effect.sync(() => {
        if (claimed) rmSync(file, { force: true });
      })));
      // postOnce can also discover an existing request made before local receipts.
      if (!claimed) claim();
    }
    const root = Option.getOrElse(maybeThreadTs, () => request);
    const started = Date.now();
    for (;;) {
      const messages = yield* api.thread({ channel, root });
      for (const reply of messages) {
        if (!Option.contains(Option.fromUndefinedOr(reply.thread_ts), root) || reply.ts <= request) continue;
        // A bot_message may have no user. Never trust an app's editable display name.
        if (!authoredBy(reply, target)) continue;
        const lines = answerText(reply, { markdown: input.markdown }).split(/\r?\n/);
        if (!Option.contains(EffectArray.head(lines), marker)) continue;
        const body = lines.slice(1).join('\n').trim();
        if (body) return body;
      }
      // Short drafts often finish within seconds. Slow down only for long-running reviews.
      yield* Effect.sleep(Option.getOrElse(Option.fromUndefinedOr(options.pollMs), () => (Date.now() - started < 30_000 ? 2_000 : 5_000)));
    }
  });
  try {
    // On timeout or loss of the post response a retry re-reads the same marked Slack request.
    // There is intentionally no fallback to local model inference.
    return await Effect.runPromise(
      Effect.timeout(gate.lock.withPermit(task), Option.getOrElse(Option.fromUndefinedOr(options.timeoutMs), () => 15 * 60_000)).pipe(Effect.provide(FetchHttpClient.layer)),
      { signal: input.signal },
    );
  } finally {
    if (--gate.users === 0) locks.delete(key);
  }
}
