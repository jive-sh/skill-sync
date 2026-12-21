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
import { ReviewConflict, startPrWatch, type Callbacks, type makePrWatch, type ReviewScan } from './engine';
import type { PrSettings, Rule } from './settings';
import { parseReviewPlan, reviewPlanInstructions } from './review-plan';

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
  const io = delivery({ ...input, slack });
  const { onScan, onReady, trackThreads, status, context, action } = reviewScans(settings);
  const stop = startPrWatch({ home, ...settings.watch, ...io, openThread: trackThreads(io.openThread), onScan, onReady });
  return { stop, status, context, action };
}

type Enqueue = ReturnType<typeof makePrWatch>['enqueueReviews'];

/** Keep the same authorized delivery untold. A retry reconciles the same PR Watch jobs. */
export class ReviewPending extends Error {
  constructor() {
    super('PR Watch has not confirmed all review threads yet');
    this.name = 'ReviewPending';
  }
}

function threadLink(message: string, channel: string, thread: string) {
  const url = URL.parse(message);
  if (url?.protocol === 'https:' && url.hostname.endsWith('.slack.com') && /^\d+\.\d+$/.test(thread)) {
    return url.origin + '/archives/' + channel + '/p' + thread.replace('.', '');
  }
  return undefined;
}

/** Only the configured destination gets its queue. The public status keeps counts only. */
export function reviewScans(settings: PrSettings) {
  const scans = new Map<string, ReviewScan>();
  const states = new Map<string, WatchedReviews>();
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

  let enqueue: Enqueue | undefined;
  const onReady = (ready: Enqueue) => { enqueue = ready; };
  const selectable = (rule: Rule, channel: string, assignment: string) => {
    const dest = settings.destinations.get(rule.destination);
    return dest?.kind === 'slack-channel' && dest.channel === channel && dest.harness && dest.harness !== 't3'
      && assignment === 'slack:' + dest.harness && rule.brief.harness !== 't3'
      && Object.hasOwn(settings.harnesses, rule.brief.harness) && (rule.needsMyReview || rule.needsTeamReview);
  };

  // Enqueue snapshots jobs before scheduling. Keep a root that settles in this turn
  // visible to the caller without attaching more waiters on every workflow retry.
  const opening = new Map<string, { thread: string | null }>();
  const trackThreads = (open: Callbacks['openThread']): Callbacks['openThread'] => async job => {
    const dest = settings.destinations.get(job.rule.destination)!;
    if (dest.kind !== 'slack-channel') return open(job);
    const key = dest.channel + '/' + job.pr.url;
    const receipt: { thread: string | null } = { thread: null };
    opening.set(key, receipt);
    try {
      receipt.thread = await open(job);
      return receipt.thread;
    } finally {
      setImmediate(() => { if (opening.get(key) === receipt) opening.delete(key); });
    }
  };

  const action = async (input: { channel: string; assignment: string; text: string; url: string }) => {
    const { channel, assignment, text } = input;
    const plan = parseReviewPlan(text);
    if (!plan) {
      if (/\bopen review threads?\b/i.test(text)) {
        return '- I could not identify one review rule and an exact list of PRs in the approved plan. Please confirm the rule and the GitHub PR URLs in a new plan.';
      }
      return;
    }
    const rule = settings.watch.rules.find(r => r.id === plan.ruleId);
    if (!rule || !selectable(rule, channel, assignment)) {
      return '- The approved rule is unavailable for Slack review requests in this channel.';
    }
    if (!enqueue) throw new ReviewPending();
    let receipts: Awaited<ReturnType<Enqueue>>;
    try {
      receipts = await enqueue(rule.id, plan.urls, input.url);
    } catch (error) {
      if (error instanceof ReviewConflict) {
        return '- Another rule owns a pending review thread for this selection. I did not queue new threads for this plan.';
      }
      if (error instanceof Error && error.message === 'Selection includes a PR outside the current review requests') {
        return '- I did not queue new threads because at least one PR does not match the current review requests. Please confirm the PR URLs in a new plan.';
      }
      if (error instanceof Error && error.message === 'GitHub account changed') {
        return '- The GitHub account has changed. Please confirm the account and request a new plan.';
      }
      // A failed search or an interrupted commit says nothing about eligibility or prior delivery.
      throw new ReviewPending();
    }
    // Enqueue reads the approved jobs and rechecks missing roots on retry. Take roots
    // already settling this turn, but never hold Deliver for Slack, a free slot or a brief.
    if (receipts.length !== plan.urls.length) throw new ReviewPending();
    const roots = receipts.map(receipt => receipt.unavailable ? undefined : receipt.thread ? receipt : opening.get(channel + '/' + receipt.url));
    if (roots.some(root => root && !root.thread)) await new Promise<void>(resolve => setImmediate(resolve));
    const replies = receipts.map(({ url, unavailable }, i) => {
      if (url !== plan.urls[i]) throw new ReviewPending();
      const pr = '[' + url.slice('https://github.com/'.length).replace('/pull/', '#') + '](' + url + ')';
      if (unavailable) {
        const reason = unavailable === 'revoked' ? 'it no longer matches the current review requests' : 'the review rule or account changed';
        return '- ' + pr + ' was queued, but ' + reason + '. I could not confirm a review thread.';
      }
      const root = roots[i]?.thread;
      if (!root) throw new ReviewPending();
      const link = threadLink(input.url, channel, root);
      return link ? '- ' + pr + ' has a [review thread](' + link + ').'
        : '- ' + pr + ' has a review thread in this channel. I could not confirm its link.';
    });
    return replies.join('\n');
  };

  const context = (channel: string, assignment?: string, message?: string): string | undefined => {
    const lines = ['PR Watch opens one thread per new match in this channel and posts a review brief there. Authorship alone does not qualify.'];
    const choices = new Set(assignment ? settings.watch.rules.filter(rule => selectable(rule, channel, assignment)) : []);
    if (choices.size) lines.push(reviewPlanInstructions, 'Use only rules marked selectable and only current GitHub review requests.');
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
      if (!add(`Rule ${rule.id} in ${rule.organization} watches ${inputs}.${choices.has(rule) ? ' This rule is selectable.' : ''} ${suffix}`)) return [...lines, 'More rules omitted.'].join('\n');
      if (!scan) continue;
      const rows = scan.sample();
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
  return { onScan, onReady, trackThreads, status: () => [...states.values()], context, action };
}
