import { action, activity, enqueue, enqueued, onEvent, timer } from '../workflow-activity';
import { A_STEP_FAILS, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Layer, Option, Schema, String as EffectString } from 'effect';
import { z } from 'zod';
import type { WorkflowEvent } from '../workflows';
import type { makePrWatch } from './engine';
import type { reviewScans } from './service';
import type { PrSettings, Rule } from './settings';

export const PR_WATCH = 'PR Watch';
const BRIEF = 'Publish PR brief';
const Fields = z.strictObject({
  ruleId: z.string().regex(/^[\w-]+$/),
  urls: z.array(z.string().max(512).regex(/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*$/)).min(1).max(20),
});
/** `origin` keeps the shape earlier versions stored, so a run they began can resume. */
const Selection = Schema.Struct({
  ruleId: Schema.String, urls: Schema.Array(Schema.String),
  origin: Schema.Struct({ url: Schema.String }),
});
type Start = (workflow: string, payload: object, wait: boolean) => Promise<unknown>;
type Watch = Awaited<ReturnType<typeof makePrWatch>>;

export async function defineReviews(platform: WorkflowPlatform<never>, settings: PrSettings, scans: ReturnType<typeof reviewScans>,
  make: (startBrief: (key: string, run: string) => Promise<unknown>) => Promise<Watch>) {
  const { defineStep, defineWorkflow } = platform.steps;
  const at = import.meta.path;
  let start: Start = async () => { throw new Error('Workflow engine has not started'); };
  const watch = await make((key, run) => start(BRIEF, { key, run }, true));
  const rules = settings.watch.rules.filter(r => r.needsMyReview || r.needsTeamReview);
  const destination = (rule: Rule) => Option.getOrElse(
    Option.fromUndefinedOr(settings.destinations.get(rule.destination)),
    () => { throw new Error(`Unknown PR Watch destination ${rule.destination}`); },
  );
  function validate(ruleId: string) {
    const rule = Option.getOrElse(
      EffectArray.findFirst(rules, (r) => r.id === ruleId),
      () => { throw new Error('Unknown or disabled review rule'); },
    );
    return destination(rule);
  }

  const scan = defineStep({ name: 'Find review requests', runs: 'deterministic', shared: true, at,
    description: 'Read current review requests and intake links. Reconcile unfinished deliveries.', success: Schema.Void });
  const select = defineStep({ name: 'Queue selected reviews', runs: 'deterministic', at,
    description: 'Verify the entire selection against the current review requests before scheduling any threads.', success: Schema.Void });
  const intake = defineWorkflow({
    at, item: null, description: 'Watch for pull requests from other authors awaiting review. Open one thread and prepare a brief per match.',
    steps: () => [
      activity({ step: scan, inputs: [timer(`On startup and every ${settings.watch.pollSeconds} seconds`)], effects: [enqueue(BRIEF)] }),
      activity({ step: select, inputs: [onEvent('workflow', 'requestReviews')], effects: [enqueue(BRIEF)] }),
    ],
    graph: () => [
      { from: RUN_STARTS, to: scan.name, when: 'poll due' },
      { from: RUN_STARTS, to: select.name, when: 'review selection submitted' },
      { from: scan.name, to: RUN_ENDS, when: 'matched' },
      { from: select.name, to: RUN_ENDS, when: 'queued' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'retry with fresh eligibility' },
    ],
  })(PR_WATCH, { payload: { run: Schema.String, selection: Schema.NullOr(Selection) },
    idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
  const intakeLayer = intake.toLayer(({ selection }, executionId) => Option.match(Option.fromNullOr(selection), {
    onNone: () => scan.run(Effect.tryPromise({ try: () => watch.poll(), catch: () => 'Review scan unavailable' })),
    onSome: (selected) => select.run(Effect.tryPromise({
      try: async () => {
        validate(selected.ruleId);
        await watch.enqueueReviews(selected.ruleId, selected.urls, selected.origin.url, executionId);
      }, catch: () => 'Could not queue this selection of current review requests',
    })),
  }));

  const publish = defineStep({ name: 'Prepare and publish', runs: 'agentic', model: 'configured review harness', at,
    description: 'Reuse or open the review thread, draft with the configured harness and verify eligibility and revision before posting.',
    success: Schema.String, reason: result => result });
  const brief = defineWorkflow({
    at, item: null, description: 'Publish a review brief in its own thread.', fedBy: [PR_WATCH], steps: () => [
      activity({ step: publish, inputs: [enqueued], effects: [action('discussion', 'create review thread'), action('discussion', 'publish brief')] }),
    ],
    graph: () => [
      { from: RUN_STARTS, to: publish.name, when: 'eligible review' },
      { from: publish.name, to: RUN_ENDS, when: 'published or requires another scan' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'reconcile on the next scan' },
    ],
  })(BRIEF, { payload: { key: Schema.String, run: Schema.String }, idempotencyKey: ({ run }) => run,
    success: Schema.String, error: Schema.String });
  const briefLayer = brief.toLayer(({ key, run }) => publish.run(Effect.tryPromise({
    try: () => watch.publishBrief(key, run), catch: () => 'Review delivery interrupted',
  }), { subject: key }));

  const event: WorkflowEvent = {
    workflow: PR_WATCH, event: 'requestReviews',
    description: 'Request one thread per selected PR. Use canonical GitHub URLs for current review requests only. Retry the same request to read thread receipts.',
    async schema() {
      const channels = new Set(rules.map(rule => destination(rule).channel));
      const queues = await Promise.all([...channels].map(channel => scans.context(channel)));
      return { ...z.toJSONSchema(Fields), description: [
        'Review rules: ' + rules.map(r => r.id + ' in ' + r.organization).join(', '),
        ...queues.flatMap((queue) => Option.toArray(Option.fromUndefinedOr(queue).pipe(Option.filter((text) => !EffectString.isEmpty(text))))),
      ].join('\n') };
    },
    validate(fields) {
      const { ruleId, urls } = Fields.parse(fields);
      if (new Set(urls.map(url => url.toLowerCase())).size !== urls.length) throw new Error('Duplicate PR');
      validate(ruleId);
    },
    async submit({ fields, requestId }) {
      const { ruleId, urls } = Fields.parse(fields);
      if (new Set(urls.map(url => url.toLowerCase())).size !== urls.length) throw new Error('Duplicate PR');
      const dest = validate(ruleId);
      const origin = { url: 'urn:skill-sync:' + requestId };
      // The selection ledger binds the original run to its receipts. An attempt that
      // failed before committing needs a fresh execution id, even for the same request.
      const read = async () => Option.fromUndefinedOr(await watch.selectedReviews(origin.url, ruleId, urls));
      const taskKeyOf = (saved: NonNullable<Awaited<ReturnType<Watch['selectedReviews']>>>) =>
        Option.fromNullishOr(saved.task).pipe(Option.filter((task) => !EffectString.isEmpty(task)));
      let maybeSaved = await read();
      if (Option.isNone(maybeSaved) || maybeSaved.value.retry || Option.isNone(taskKeyOf(maybeSaved.value))) {
        const payload = { run: requestId + '/' + crypto.randomUUID(), selection: { ruleId, urls, origin } };
        await start(PR_WATCH, payload, true);
        maybeSaved = await read();
      }
      const maybeTaskKey = Option.flatMap(maybeSaved, taskKeyOf);
      if (Option.isNone(maybeSaved) || Option.isNone(maybeTaskKey)) throw new Error('Selection was not recorded');
      const saved = maybeSaved.value;
      const maybeTask = Option.fromNullOr(await Effect.runPromise(platform.storage.tasks.taskId({ workflow: PR_WATCH, item: maybeTaskKey.value })));
      if (Option.isNone(maybeTask)) throw new Error('Review task unavailable');
      const hasThread = saved.reviews.some(({ thread }) => Option.exists(Option.fromNullOr(thread), (ts) => !EffectString.isEmpty(ts)));
      const maybeSlackUrl = dest.kind === 'slack-channel' && hasThread
        ? Option.fromUndefinedOr(await scans.slackUrl()).pipe(Option.filter((url) => !EffectString.isEmpty(url)))
        : Option.none<string>();
      return {
        taskId: String(maybeTask.value),
        destination: dest.channel,
        reviews: saved.reviews.map((row) => {
          const maybeLink = Option.flatMap(maybeSlackUrl, (slackUrl) =>
            Option.flatMap(
              Option.fromNullOr(row.thread).pipe(Option.filter((thread) => !EffectString.isEmpty(thread))),
              (thread) => Option.fromUndefinedOr(scans.threadLink(slackUrl, dest.channel, thread)).pipe(Option.filter((link) => !EffectString.isEmpty(link))),
            ));
          return {
            ...row,
            ...Option.match(maybeLink, { onNone: () => ({}), onSome: (link) => ({ link }) }),
          };
        }),
      };
    },
  };
  let due = 0;
  return {
    layer: Layer.merge(intakeLayer, briefLayer), status: scans.status, stop: watch.stop, events: rules.length ? [event] : [],
    bind: (runner: Start) => { start = runner; },
    async turn() {
      if (Date.now() < due) return;
      due = Infinity;
      try { await start(PR_WATCH, { run: crypto.randomUUID(), selection: null }, true); }
      finally { due = Date.now() + settings.watch.pollSeconds * 1000; }
    },
  };
}
