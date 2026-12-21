import { Effect } from 'effect';
import type { HttpClient } from 'effect/http';
import { SlackApi } from '../comment-watch/source/slack-channel/api';
import { mine } from '../comment-watch/source/slack-channel/messages';
import { slackTokenFile } from '../comment-watch/source/slack-channel/settings';
import type { WatchedReviews } from '../comment-watch/watching';
import type { ICommentRouterTransport } from '../comment-watch/t3';
import { draftBrief } from './brief';
import { slackBrief } from '../comment-watch/source/slack-channel/format';
import { openDiscord, publishDiscord } from './discord';
import { startPrWatch, type Callbacks } from './engine';
import type { PrSettings, Rule } from './settings';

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
      return draftBrief({ home, job, project: destination(job.rule).project, settings, transport: input.transport });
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

export function startReviewWatch(input: {
  home: string; settings: PrSettings; transport: ICommentRouterTransport; client: HttpClient.HttpClient;
}) {
  const { home, settings, client } = input;
  const slack = new SlackApi({ client, tokenFile: slackTokenFile(home, settings.slack), slack: settings.slack });
  const states = new Map<string, WatchedReviews>();
  for (const rule of settings.watch.rules) {
    states.set(rule.id, {
      id: rule.id, organization: rule.organization, destination: settings.destinations.get(rule.destination)!.channel,
      inputs: [...(rule.needsMyReview ? ['direct'] : []), ...(rule.needsTeamReview ? ['team'] : []), ...rule.intakeChannels],
      harness: rule.brief.harness, lastRead: null, failing: null, login: null, matches: null,
    });
  }
  const stop = startPrWatch({
    home, ...settings.watch, ...delivery({ ...input, slack }),
    onScan(rule, result) {
      const prior = states.get(rule.id)!;
      const at = new Date().toISOString();
      states.set(rule.id, result
        ? { ...prior, ...result, lastRead: at, failing: null }
        : { ...prior, failing: prior.failing ?? { since: at, reason: 'check GitHub identity, access and intake channels' } });
    },
  });
  return { stop, status: () => [...states.values()] };
}
