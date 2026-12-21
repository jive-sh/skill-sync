/** A Slack Web API fixture. Channel history is newest first, replies are paginated oldest first and require the user token. */
import { Effect } from 'effect';
import { FakeService } from '../../fakes/fake-fetch.test';
import { SlackApi, type Message } from './api';
import { saveSlackTokens } from './credentials';
import { SlackChannelSource } from './impl';
import type { SlackChannelSettings } from './settings';

export const tokens = { botToken: 'xoxb-' + 'b'.repeat(30), userToken: 'xoxp-' + 'p'.repeat(30) };
export const CHANNEL = 'C123ABC';
export const MENTION = '<@UAGENT>';
const error = (code: string) => Response.json({ ok: false, error: code });

export class FakeSlack extends FakeService {
  readonly messages: Message[] = [];
  readonly reactions = new Map<string, Map<string, Set<string>>>();
  readonly posts: Array<{ thread_ts: string; text: string; blocks: unknown[]; channel: string; reply_broadcast: boolean }> = [];
  readerTeam = 'TONE';
  channel = { id: CHANNEL, name: 'agents', is_member: true, is_archived: false, is_im: false, is_mpim: false };
  private time = 2_000_000_000;
  constructor() {
    super('https://slack.com', async (request) => this.answer(request));
    this.tokens.clear();
    this.tokens.add(tokens.botToken);
    this.tokens.add(tokens.userToken);
  }

  source(tokenFile: string, project = 'project', channels: ReadonlyArray<SlackChannelSettings> = [{ kind: 'slack-channel', channel: CHANNEL, project }]) {
    Effect.runSync(saveSlackTokens({ file: tokenFile, tokens }));
    return new SlackChannelSource({
      channels, tag: 'clanker',
      api: new SlackApi({ client: this.client(), tokenFile, now: () => { this.time += 5; return this.time * 1000; } }),
    });
  }

  say(input: Omit<Message, 'ts'>) {
    this.time += 1;
    const ts = this.time + '.000012';
    this.messages.push({ user: 'UPERSON', ...input, ts });
    return ts;
  }

  reactors(input: { ts: string; name: string }) {
    const byName = this.reactions.get(input.ts) ?? new Map<string, Set<string>>();
    this.reactions.set(input.ts, byName);
    const users = byName.get(input.name) ?? new Set<string>();
    byName.set(input.name, users);
    return users;
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = url.pathname.slice('/api/'.length);
    const query = url.searchParams;
    const user = request.headers.get('authorization')?.startsWith('Bearer xoxp-') === true;
    if (method === 'auth.test') return Response.json({ ok: true, url: 'https://workspace.slack.com/',
      ...(user ? { user: 'reader', user_id: 'UREADER', team_id: this.readerTeam } : { user: 'watch', user_id: 'UAGENT', team_id: 'TONE', bot_id: 'BAGENT' }) });
    if (user !== (method === 'conversations.replies')) return error('not_allowed_token_type');
    if (method === 'bots.info') return query.get('bot') === 'BAGENT'
      ? Response.json({ ok: true, bot: { id: 'BAGENT', app_id: 'AAPP', user_id: 'UAGENT' } })
      : error('bot_not_found');
    if (method === 'conversations.info') return Response.json({ ok: true, channel: this.channel });
    if (method === 'conversations.history') {
      const latest = query.get('latest');
      const roots = this.messages.filter((m) => !m.thread_ts && (!latest || m.ts < latest)).reverse();
      const messages = roots.slice(0, 2).map((m) => {
        const reply = this.messages.findLast((p) => p.thread_ts === m.ts);
        return reply ? { ...m, thread_ts: m.ts, latest_reply: reply.ts } : m;
      });
      return Response.json({ ok: true, messages, has_more: roots.length > 2 });
    }
    if (method === 'conversations.replies') {
      const root = query.get('ts');
      const thread = this.messages.filter((m) => m.ts === root || m.thread_ts === root);
      if (!thread.length) return error('thread_not_found');
      const start = Number(query.get('cursor'));
      return Response.json({ ok: true, messages: thread.slice(start, start + 2),
        response_metadata: { next_cursor: start + 2 < thread.length ? String(start + 2) : '' } });
    }
    if (method === 'chat.postMessage') {
      const sent = await request.json() as FakeSlack['posts'][number];
      this.posts.push(sent);
      const ts = this.say({ user: 'UAGENT', bot_id: 'BAGENT', text: sent.text.replace('🤖', ':robot_face:'), thread_ts: sent.thread_ts, blocks: sent.blocks });
      return Response.json({ ok: true, ts, channel: CHANNEL });
    }
    if (method === 'users.info') return Response.json({ ok: true, user: { is_bot: query.get('user') === 'UROBOT' } });
    if (method === 'reactions.get') {
      const reactions = [...(this.reactions.get(query.get('timestamp')!) ?? [])].map(([name, users]) => ({ name, users: [...users], count: users.size }));
      const message = this.messages.find(m => m.ts === query.get('timestamp'));
      return message ? Response.json({ ok: true, message: { ...message, reactions } }) : error('message_not_found');
    }
    if (method === 'reactions.add' || method === 'reactions.remove') {
      const body = await request.json() as { name: string; timestamp: string };
      const users = this.reactors({ ts: body.timestamp, name: body.name });
      if (method === 'reactions.add') users.add('UAGENT');
      else users.delete('UAGENT');
      return Response.json({ ok: true });
    }
    return error('unknown_method');
  }
}
