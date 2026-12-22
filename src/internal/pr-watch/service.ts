import { Effect, pipe } from 'effect';
import type { HttpClient } from 'effect/http';
import { mine, SlackApi } from '../slack/api';
import { slackTokenFile } from '../slack/app';
import type { ICommentRouterTransport } from '../comment-router';
import { draftBrief } from './brief';
import { slackBrief } from '../slack/format';
import { openDiscord, publishDiscord } from './discord';
import { makePrWatch, type Callbacks, type ReviewScan } from './engine';
import type { PrSettings, Rule } from './settings';
import type { WorkflowPlatform } from '@jive-sh/workflow-platform';
import type { GitHub } from './github';
import type { WatchedRule } from './watching';
import { defineReviews } from './workflow';

export function delivery(input: {
  home: string; settings: PrSettings; transport: ICommentRouterTransport; slack: SlackApi;
}): Callbacks & { destinationKey: (rule: Rule) => string } {
  const { home, settings, slack } = input;
  const destination = (rule: Rule) => settings.destinations.get(rule.destination)!;
  return {
    destinationKey(rule) {
      const { kind, channel } = destination(rule);
      return kind + '/' + channel;
    },
    readIntake({ rule, channel, after, signal }) {
      return Effect.runPromise(Effect.gen(function* () {
        const bot = yield* slack.identity();
        yield* slack.channel(channel);
        let page = yield* slack.history({ channel });
        const cursor = page.messages[0]?.ts ?? after ?? '0';
        const texts: string[] = [];
        if (after === null && rule.onFirstRun === 'recordExisting') return { texts, cursor };
        for (;;) {
          for (const message of page.messages) {
            if (after && message.ts <= after) return { texts, cursor };
            if (message.text && !mine({ message, bot }) && (!message.thread_ts || message.thread_ts === message.ts)) texts.push(message.text);
          }
          if (!page.has_more && !page.response_metadata?.next_cursor) break;
          const latest = page.messages.at(-1)!.ts;
          page = yield* slack.history({ channel, latest });
          if (page.messages.length && page.messages[0]!.ts >= latest) throw new Error('Slack intake history did not advance');
        }
        return { texts, cursor };
      }), { signal });
    },
    async findThread({ rule, key, signal }) {
      const { kind, channel } = destination(rule);
      if (kind !== 'slack-channel') return undefined;
      return Effect.runPromise(Effect.gen(() => slack.findPost({ channel, requestId: 'pr-root:' + key })), { signal });
    },
    openThread({ rule, pr, signal, key }) {
      const { kind, channel } = destination(rule);
      const mention = rule.mention ? { mention: rule.mention } : {};
      if (kind === 'discord-channel') return openDiscord({ home, channel, key, pr, signal, ...mention });
      return Effect.runPromise(Effect.gen(() => slack.postOnce({
        channel, requestId: 'pr-root:' + key, text: 'PR', ...mention,
        link: { url: pr.url, label: pr.repository + '#' + pr.number + ' ' + pr.title },
      })), { signal });
    },
    draft(job) {
      return draftBrief({ home, job, settings, transport: input.transport });
    },
    async publish({ rule, signal, thread, key, brief }) {
      const { kind, channel } = destination(rule);
      if (kind === 'discord-channel') return publishDiscord({ home, channel, key, signal, thread, brief });
      await Effect.runPromise(Effect.gen(() => slack.postOnce({
        channel, root: thread, requestId: 'pr-brief:' + key, ...slackBrief(brief),
      })), { signal });
    },
  };
}

export function defineReviewWatch(input: {
  home: string; settings: PrSettings; transport: ICommentRouterTransport; client: HttpClient.HttpClient;
  platform: WorkflowPlatform<never>;
}, dependencies?: { io: Callbacks & { destinationKey: (rule: Rule) => string }; gh: GitHub }) {
  const { home, settings, client, platform } = input;
  const slack = new SlackApi({ client, tokenFile: slackTokenFile(home, settings.slack), slack: settings.slack });
  const io = dependencies?.io ?? delivery({ ...input, slack });
  const reviews = reviewScans(settings, () => Effect.runPromise(pipe(
    Effect.gen(() => slack.identity()), Effect.map(({ origin }) => origin), Effect.orElseSucceed(() => undefined),
  )));
  return defineReviews(platform, settings, reviews, startBrief =>
    makePrWatch({ home, ...settings.watch, ...io, startBrief, onScan: reviews.onScan }, dependencies?.gh));
}

function threadLink(message: string, channel: string, thread: string) {
  const url = URL.parse(message);
  if (url?.protocol === 'https:' && url.hostname.endsWith('.slack.com') && /^\d+\.\d+$/.test(thread)) {
    return url.origin + '/archives/' + channel + '/p' + thread.replace('.', '');
  }
  return undefined;
}

/** Only the configured destination gets its queue. The public status keeps counts only. `slackUrl` is the workspace's, for a request that came from no message there. */
export function reviewScans(settings: PrSettings, slackUrl: () => Promise<string | undefined> = async () => undefined) {
  const scans = new Map<string, ReviewScan>();
  const states = new Map<string, WatchedRule>();
  for (const rule of settings.watch.rules) {
    states.set(rule.id, {
      id: rule.id, organization: rule.organization, destination: settings.destinations.get(rule.destination)!.channel,
      inputs: [...(rule.needsMyReview ? ['direct'] : []), ...(rule.needsTeamReview ? ['team'] : []), ...rule.intakeChannels],
      harness: rule.brief.harness, lastRead: null, failing: null, login: null, matches: null,
    });
  }
  const onScan = (rule: Rule, result: ReviewScan | null) => {
    const prior = states.get(rule.id)!;
    const at = new Date().toISOString();
    if (result) {
      scans.set(rule.id, result);
      states.set(rule.id, { ...prior, login: result.login, matches: result.matches, lastRead: at, failing: null });
    } else {
      scans.delete(rule.id);
      states.set(rule.id, { ...prior, failing: prior.failing ?? { since: at, reason: 'check GitHub identity, access and intake channels' } });
    }
  };

  const context = async (channel: string, message?: string): Promise<string | undefined> => {
    const lines = ['PR Watch opens one thread per new match in this channel and posts a review brief there. Authorship alone does not qualify.'];
    let remaining = 2300 - lines.join('\n').length;
    const add = (line: string) => {
      remaining -= line.length + 1;
      if (remaining < 0) return false;
      lines.push(line);
      return true;
    };
    for (const rule of settings.watch.rules) {
      const destination = settings.destinations.get(rule.destination)!;
      if (destination.kind !== 'slack-channel' || destination.channel !== channel) continue;
      const state = states.get(rule.id)!;
      const scan = scans.get(rule.id);
      const inputs = [
        rule.needsMyReview && 'direct requests for the account to review PRs by others',
        rule.needsTeamReview && 'team review requests',
        rule.intakeChannels.length && 'Slack intake links',
      ].filter(Boolean).join(', ');
      const suffix = scan ? `GitHub account ${scan.login}, ${scan.matches} matches at ${state.lastRead}.` +
        (scan.incomplete ? ' Some intake links could not be verified.' : '')
        : state.failing ? 'Latest scan failed. Current matches unknown.' : 'First scan pending. Current matches unknown.';
      if (!add(`Rule ${rule.id} in ${rule.organization} watches ${inputs}. ${suffix}`)) return [...lines, 'More rules omitted.'].join('\n');
      if (!scan) continue;
      const rows = await scan.sample();
      for (const { url, receipt, review } of rows) {
        const status = !receipt ? 'delivery status unknown'
          : receipt.withdrawn ? 'review request withdrawn before a thread was confirmed'
          : receipt.done ? (receipt.thread ? 'brief published' : 'recorded on first scan without a thread')
          : receipt.thread ? 'thread opened, brief pending' : 'thread pending';
        const link = message && receipt?.thread && threadLink(message, channel, receipt.thread);
        if (!add(`- ${url} (${review ? 'review requested' : 'intake link'}, ${status})` + (link ? ' ' + link : ''))) return [...lines, 'More matches omitted.'].join('\n');
      }
      if (rows.length < scan.matches && !add(`${scan.matches - rows.length} more matches omitted.`)) return [...lines, 'More matches omitted.'].join('\n');
    }
    return lines.length > 1 ? lines.join('\n') : undefined;
  };
  return { onScan, status: () => [...states.values()], context, threadLink, slackUrl };
}
