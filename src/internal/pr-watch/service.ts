import { Array as EffectArray, Effect, Option, pipe } from 'effect';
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

const requireDestination = (settings: PrSettings, rule: Rule) =>
  Option.getOrElse(
    Option.fromUndefinedOr(settings.destinations.get(rule.destination)),
    () => { throw new Error(`Unknown PR Watch destination ${rule.destination}`); },
  );

const requireState = (states: ReadonlyMap<string, WatchedRule>, ruleId: string) =>
  Option.getOrElse(
    Option.fromUndefinedOr(states.get(ruleId)),
    () => { throw new Error(`Unknown PR Watch rule ${ruleId}`); },
  );

export function delivery(input: {
  home: string; settings: PrSettings; transport: ICommentRouterTransport; slack: SlackApi;
}): Callbacks & { destinationKey: (rule: Rule) => string } {
  const { home, settings, slack } = input;
  const destination = (rule: Rule) => requireDestination(settings, rule);
  return {
    destinationKey(rule) {
      const { kind, channel } = destination(rule);
      return kind + '/' + channel;
    },
    readIntake({ rule, channel, after, signal }) {
      const maybeAfter = Option.fromNullOr(after);
      return Effect.runPromise(Effect.gen(function* () {
        const bot = yield* slack.identity();
        yield* slack.channel(channel);
        let page = yield* slack.history({ channel });
        const cursor = Option.match(EffectArray.head(page.messages), {
          onSome: (message) => message.ts,
          onNone: () => Option.getOrElse(maybeAfter, () => '0'),
        });
        const texts: string[] = [];
        if (Option.isNone(maybeAfter) && rule.onFirstRun === 'recordExisting') return { texts, cursor };
        for (;;) {
          for (const message of page.messages) {
            if (Option.exists(maybeAfter, (cutoff) => cutoff.length > 0 && message.ts <= cutoff)) return { texts, cursor };
            const maybeText = Option.fromUndefinedOr(message.text).pipe(Option.filter((text) => text.length > 0));
            const rootMessage = !Option.exists(Option.fromUndefinedOr(message.thread_ts), (ts) => ts.length > 0 && ts !== message.ts);
            if (Option.isSome(maybeText) && !mine({ message, bot }) && rootMessage) texts.push(maybeText.value);
          }
          const hasNextCursor = Option.fromUndefinedOr(page.response_metadata).pipe(
            Option.flatMap((meta) => Option.fromUndefinedOr(meta.next_cursor)),
            Option.exists((next) => next.length > 0),
          );
          const hasMore = Option.contains(Option.fromUndefinedOr(page.has_more), true);
          if (!hasMore && !hasNextCursor) break;
          const latest = Option.getOrElse(
            EffectArray.last(page.messages),
            () => { throw new Error('Slack intake page was empty'); },
          ).ts;
          page = yield* slack.history({ channel, latest });
          if (Option.exists(EffectArray.head(page.messages), (first) => first.ts >= latest)) {
            throw new Error('Slack intake history did not advance');
          }
        }
        return { texts, cursor };
      }), { signal });
    },
    async findThread({ rule, key, signal }) {
      const { kind, channel } = destination(rule);
      if (kind !== 'slack-channel') return;
      return Effect.runPromise(Effect.gen(() => slack.findPost({ channel, requestId: 'pr-root:' + key })), { signal });
    },
    openThread({ rule, pr, signal, key }) {
      const { kind, channel } = destination(rule);
      const mention = Option.match(
        Option.fromUndefinedOr(rule.mention).pipe(Option.filter((value) => value.length > 0)),
        { onNone: () => ({}), onSome: (value) => ({ mention: value }) },
      );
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
  const maybeDeps = Option.fromUndefinedOr(dependencies);
  const slack = new SlackApi({ client, tokenFile: slackTokenFile(home, settings.slack), slack: settings.slack });
  const io = Option.match(maybeDeps, {
    onNone: () => delivery({ ...input, slack }),
    onSome: (deps) => deps.io,
  });
  const reviews = reviewScans(settings, () => Effect.runPromise(pipe(
    Effect.gen(() => slack.identity()),
    Effect.map(({ origin }) => Option.some(origin)),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(Option.getOrUndefined),
  )));
  return defineReviews(platform, settings, reviews, (startBrief) =>
    Option.match(maybeDeps, {
      onNone: () => makePrWatch({ home, ...settings.watch, ...io, startBrief, onScan: reviews.onScan }),
      onSome: (deps) => makePrWatch({ home, ...settings.watch, ...io, startBrief, onScan: reviews.onScan }, deps.gh),
    }));
}

function threadLinkOption(message: string, channel: string, thread: string): Option.Option<string> {
  return Option.fromNullOr(URL.parse(message)).pipe(
    Option.filter((url) => url.protocol === 'https:' && url.hostname.endsWith('.slack.com') && /^\d+\.\d+$/.test(thread)),
    Option.map((url) => url.origin + '/archives/' + channel + '/p' + thread.replace('.', '')),
  );
}

function threadLink(message: string, channel: string, thread: string): string | undefined {
  return Option.getOrUndefined(threadLinkOption(message, channel, thread));
}

const noSlackUrl = async (): Promise<string | undefined> => Option.getOrUndefined(Option.none<string>());

/** Only the configured destination gets its queue. The public status keeps counts only. `slackUrl` is the workspace's. */
export function reviewScans(settings: PrSettings, slackUrl: () => Promise<string | undefined> = noSlackUrl) {
  const scans = new Map<string, ReviewScan>();
  const states = new Map<string, WatchedRule>();
  const absent = Option.getOrNull(Option.none<never>());
  for (const rule of settings.watch.rules) {
    states.set(rule.id, {
      id: rule.id, organization: rule.organization, destination: requireDestination(settings, rule).channel,
      inputs: [...(rule.needsMyReview ? ['direct'] : []), ...(rule.needsTeamReview ? ['team'] : []), ...rule.intakeChannels],
      harness: rule.brief.harness, lastRead: absent, failing: absent, login: absent, matches: absent,
    });
  }
  const onScan = (rule: Rule, result: ReviewScan | null) => {
    const prior = requireState(states, rule.id);
    const at = new Date().toISOString();
    Option.match(Option.fromNullOr(result), {
      onSome: (scan) => {
        scans.set(rule.id, scan);
        states.set(rule.id, { ...prior, login: scan.login, matches: scan.matches, lastRead: at, failing: absent });
      },
      onNone: () => {
        scans.delete(rule.id);
        const failing = Option.getOrElse(
          Option.fromNullOr(prior.failing),
          () => ({ since: at, reason: 'check GitHub identity, access and intake channels' }),
        );
        states.set(rule.id, { ...prior, failing });
      },
    });
  };

  const context = async (channel: string, message?: string): Promise<string | undefined> => {
    const maybeMessage = Option.fromUndefinedOr(message).pipe(Option.filter((value) => value.length > 0));
    const lines = ['PR Watch opens one thread per new match in this channel and posts a review brief there. Authorship alone does not qualify.'];
    let remaining = 2300 - lines.join('\n').length;
    const add = (line: string) => {
      remaining -= line.length + 1;
      if (remaining < 0) return false;
      lines.push(line);
      return true;
    };
    for (const rule of settings.watch.rules) {
      const destination = requireDestination(settings, rule);
      if (destination.kind !== 'slack-channel' || destination.channel !== channel) continue;
      const state = requireState(states, rule.id);
      const maybeScan = Option.fromUndefinedOr(scans.get(rule.id));
      const inputs = [
        rule.needsMyReview && 'direct requests for the account to review PRs by others',
        rule.needsTeamReview && 'team review requests',
        rule.intakeChannels.length && 'Slack intake links',
      ].filter(Boolean).join(', ');
      const suffix = Option.match(maybeScan, {
        onSome: (scan) => `GitHub account ${scan.login}, ${scan.matches} matches at ${state.lastRead}.` +
          (scan.incomplete ? ' Some intake links could not be verified.' : ''),
        onNone: () => Option.isSome(Option.fromNullOr(state.failing))
          ? 'Latest scan failed. Current matches unknown.'
          : 'First scan pending. Current matches unknown.',
      });
      if (!add(`Rule ${rule.id} in ${rule.organization} watches ${inputs}. ${suffix}`)) return [...lines, 'More rules omitted.'].join('\n');
      if (Option.isNone(maybeScan)) continue;
      const scan = maybeScan.value;
      const rows = await scan.sample();
      for (const { url, receipt, review } of rows) {
        const maybeReceipt = Option.fromNullOr(receipt);
        const maybeThread = Option.flatMap(maybeReceipt, (r) =>
          Option.fromNullOr(r.thread).pipe(Option.filter((value) => value.length > 0)));
        const status = Option.match(maybeReceipt, {
          onNone: () => 'delivery status unknown',
          onSome: (r) => Option.contains(Option.fromUndefinedOr(r.withdrawn), true)
            ? 'review request withdrawn before a thread was confirmed'
            : r.done
              ? (Option.isSome(maybeThread) ? 'brief published' : 'recorded on first scan without a thread')
              : Option.isSome(maybeThread) ? 'thread opened, brief pending' : 'thread pending',
        });
        const maybeLink = Option.flatMap(maybeMessage, (msg) =>
          Option.flatMap(maybeThread, (thread) => threadLinkOption(msg, channel, thread)));
        const line = `- ${url} (${review ? 'review requested' : 'intake link'}, ${status})` +
          Option.match(maybeLink, { onNone: () => '', onSome: (link) => ' ' + link });
        if (!add(line)) return [...lines, 'More matches omitted.'].join('\n');
      }
      if (rows.length < scan.matches && !add(`${scan.matches - rows.length} more matches omitted.`)) return [...lines, 'More matches omitted.'].join('\n');
    }
    return Option.getOrUndefined(lines.length > 1 ? Option.some(lines.join('\n')) : Option.none());
  };
  return { onScan, status: () => [...states.values()], context, threadLink, slackUrl };
}
