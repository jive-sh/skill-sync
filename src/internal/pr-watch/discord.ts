import { Effect, Option } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { keyOf } from '../comment-watch/key';
import { DiscordApi, PAGE, type Channel, type Message } from '../comment-watch/source/discord-channel/api';
import { splitForDiscord, threadNameOf } from '../comment-watch/source/discord-channel/messages';
import { botTokenFile } from '../comment-watch/source/discord-channel/settings';
import type { Pr } from './github';

interface Destination {
  readonly home: string;
  readonly channel: string;
  readonly key: string;
  readonly signal: AbortSignal;
}

function checkThread(thread: Channel, channel: string, root: string, bot: string) {
  if (thread.id !== root || thread.parent_id !== channel || thread.owner_id !== bot || thread.type !== 11) {
    throw new Error('Unexpected Discord PR thread');
  }
  if (thread.thread_metadata?.locked) throw new Error('Discord PR thread is locked');
}

export async function openDiscord(
  input: Destination & { pr: Pick<Pr, 'url' | 'title' | 'repository' | 'number'>; mention?: string },
  options: { api?: DiscordApi } = {},
): Promise<string> {
  input.signal.throwIfAborted();
  const { channel, pr, mention } = input;
  const label = pr.repository + '#' + pr.number;
  const link = 'PR [' + label + '](<' + pr.url + '>)';
  const title = pr.title.replace(/\s+/g, ' ').replace(/([\\\[\]*_`~|<>])/g, '\\$1');
  const content = (mention ? '<@' + mention + '> ' : '') + link + ' — ' + title;
  const task = Effect.gen(function* () {
    const api = options.api ?? new DiscordApi({ client: yield* HttpClient.HttpClient, tokenFile: botTokenFile(input.home) });
    const bot = (yield* api.me()).id;
    // Discord remembers a nonce only briefly. The bot's own PR link survives a crash and later title edits.
    let root: Message | undefined;
    let cursor = '0';
    do {
      const page = yield* api.messages({ channel, after: Option.some(cursor) });
      root = page.find(m => m.type === 0 && m.author.id === bot && m.content.replace(/^<@!?\d+> /, '').startsWith(link));
      if (root || page.length < PAGE) break;
      cursor = page.at(-1)!.id;
    } while (true);
    root ??= yield* api.post({
      channel, content, nonce: keyOf({ of: input.key, id: 'root' }), ...(mention ? { mention } : {}),
    });
    // A thread opened on a message has the message's ID, even if the create response was lost.
    const found = yield* api.findChannel(root.id);
    const thread = Option.isSome(found) ? found.value : yield* api.startThread({
      channel, message: root.id, name: threadNameOf({ text: label + ' ' + pr.title, tag: bot }),
    });
    checkThread(thread, channel, root.id, bot);
    return thread.id;
  });
  return Effect.runPromise(task.pipe(Effect.provide(FetchHttpClient.layer)), { signal: input.signal });
}

export async function publishDiscord(
  input: Destination & { thread: string; brief: string },
  options: { api?: DiscordApi } = {},
): Promise<void> {
  input.signal.throwIfAborted();
  const parts = splitForDiscord(input.brief);
  if (!parts.length) throw new Error('Empty Discord PR brief');
  const task = Effect.gen(function* () {
    const api = options.api ?? new DiscordApi({ client: yield* HttpClient.HttpClient, tokenFile: botTokenFile(input.home) });
    const bot = (yield* api.me()).id;
    checkThread(yield* api.channel(input.thread), input.channel, input.thread, bot);
    // A failed delivery may have posted a prefix, including multiple identical parts.
    let next = 0;
    let cursor = input.thread;
    while (next < parts.length) {
      const page = yield* api.messages({ channel: input.thread, after: Option.some(cursor) });
      for (const m of page) {
        if (m.type === 0 && m.author.id === bot && m.content === parts[next]) next++;
      }
      if (page.length < PAGE) break;
      cursor = page.at(-1)!.id;
    }
    for (; next < parts.length; next++) {
      const content = parts[next]!;
      yield* api.post({ channel: input.thread, content, nonce: keyOf({ of: input.key, id: 'brief:' + next + ':' + content }) });
    }
  });
  await Effect.runPromise(task.pipe(Effect.provide(FetchHttpClient.layer)), { signal: input.signal });
}
