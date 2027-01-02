import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Array as EffectArray, Effect, Option } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as harness from '../../slack-harness';
import { FakeJev } from '../fakes/fake-jev.test';
import { FakeT3 } from '../fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from '../fakes/fake-writer.test';
import { withModel } from '../fakes/model-line.test';
import { targetKey } from '../key';
import { watchDatabase } from '../paths';
import { FIND_EVERY_SECONDS, makeCommentWatch } from '../service';
import { CHANNEL, FakeSlack, MENTION } from '../source/slack-channel/fake-slack.test';
import { REMINDER_INTERVAL_SECONDS } from '../store/reminders';
import { DELIVER_WORKFLOW } from './deliver';
import { FIND_WORKFLOW } from './find';
import { POST_WORKFLOW } from './post';
import { REMIND_WORKFLOW } from './remind';

test.each(['told', 'told then withdrawn', 'redraft after withdrawal', 'vote removed', 'already answered', 'told and vote removed', 'told and already answered'])('Find checks a legacy Slack approval after a confirmed T3 handoff without repeating work (%s)', async state => {
  const home = mkdtempSync(join(tmpdir(), 'slack-reconcile-'));
  const slack = new FakeSlack();
  const told = new FakeT3();
  const tell = spyOn(told, 'tell');
  const channels = [{ id: 'reviews', kind: 'slack-channel', channel: CHANNEL }] as const;
  const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } as const;
  const plan = '**Plan**\n- Open review threads for rule direct: https://github.com/acme/repo/pull/42';
  const report = '- I could not verify that the review thread was created.';
  const redraft = state === 'redraft after withdrawal';
  const jev = new FakeJev();
  const invoke = spyOn(harness, 'runSlackHarness').mockResolvedValueOnce(withModel(plan));
  if (redraft) {
    jev.fragmentsIn.add('Unconfirmed draft');
    invoke.mockResolvedValueOnce(withModel('- Unconfirmed draft.'));
  }
  invoke.mockResolvedValue(withModel(report));
  let now = Date.now() / 1000;
  const start = async () => {
    const source = slack.source(join(home, 'tokens'), channels);
    const watch = await makeCommentWatch({
      folder: home, sources: [source], told,
      harness: { name: 'reviewer', home, harnesses: { reviewer } },
      tag: 'clanker', now: () => now, jev, writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)',
      handOverFeedback: refinementIntake(join(home, 'refinement')).handOver,
    });
    const idle = async (workflow: string) => {
      const deadline = Date.now() + 10_000;
      while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow))) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
        await Bun.sleep(20);
      }
    };
    const turn = async () => {
      const find = Option.getOrThrow(EffectArray.findFirst(watch.platform.steps.declaredWorkflows(), w => w.name === FIND_WORKFLOW));
      now += FIND_EVERY_SECONDS;
      await watch.runtime.runPromise(find.startOn({ turn: now }, { wait: true }));
      await watch.remind();
      await idle(REMIND_WORKFLOW);
      // Find and Remind leave Deliver starting: joining that start keeps it from looking idle before its run exists.
      await watch.deliver();
      await idle(DELIVER_WORKFLOW);
      now += FIND_EVERY_SECONDS;
      await watch.deliver();
      await idle(DELIVER_WORKFLOW);
      await watch.post();
      await idle(POST_WORKFLOW);
    };
    return { source, watch, turn };
  };

  let active = await start();
  try {
    await active.turn();
    const root = slack.say({ text: 'Review queue' });
    slack.say({ thread_ts: root, text: MENTION + ' open a thread for review #42' });
    await active.turn();
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]).toMatchObject({ thread_ts: root, text: expect.stringContaining(plan) });
    const votes = slack.reactors({ ts: Option.getOrThrow(EffectArray.last(slack.messages)).ts, name: '+1' });
    votes.add('UPERSON');

    // Commit the actual approval and Slack cursor without starting the current dispatch path.
    const { source, watch: { store } } = active;
    const { key, id, queue } = await Effect.runPromise(Effect.gen(function* () {
      const listing = yield* source.newSince(yield* store.cursorOf(source.id));
      const [key] = yield* store.take({ source: source.id, listing, pickup: Option.none(), tag: Option.none(), at: now, *classify() { return 'queued'; } });
      const approval = Option.getOrThrow(EffectArray.findFirst(listing.events, item => item.event.key === key)).event;
      expect(approval.kind).toBe('plan approved');
      const queue = targetKey(approval.target);
      const { id } = yield* store.prepare({ target: approval.target, queue: Option.some(queue), events: [approval.key], sentBack: [], message: 'Legacy handoff', at: now });
      yield* store.recordDispatch({ id, at: now, exclusive: false });
      yield* store.recordTold({ id, at: now + 1 });
      if (state !== 'told' && !state.startsWith('told and ')) yield* store.withdraw({ id, keys: [approval.key], whole: true, at: now + 2 });
      return { key: approval.key, id, queue };
    }));
    await active.watch.stop();
    // Legacy approvals bypassed the named route, unlike the original request in the same thread.
    const db = new Database(watchDatabase(home));
    try {
      db.run('DELETE FROM comment_runs WHERE key = ?', [key]);
      db.run('DELETE FROM comment_routes WHERE key = ?', [key]);
      db.run('UPDATE comments SET target_key = ? WHERE key = ?', [queue, key]);
      expect(db.query('SELECT assignment FROM comment_routes JOIN comment_conversations USING(conversation)').all())
        .toEqual([{ assignment: 'slack:reviewer' }]);
    } finally {
      db.close();
    }

    if (state.endsWith('vote removed')) votes.delete('UPERSON');
    if (state.endsWith('already answered')) slack.say({ thread_ts: root, user: 'UAGENT', bot_id: 'BAGENT', text: '🤖: - I checked the request.' });
    // A withdrawn delivery needs reconciliation on the first scan, before a silence timeout.
    now += state.startsWith('told and ') || state === 'told' ? REMINDER_INTERVAL_SECONDS : 2;
    active = await start();
    expect(await Effect.runPromise(Effect.gen(() => active.watch.store.remindersDue(now, [active.source])))).toEqual([]);
    await active.turn();
    const recover = state === 'told' || state === 'told then withdrawn' || redraft;
    expect(invoke).toHaveBeenCalledTimes(recover ? 2 : 1);
    if (recover) {
      const [reminder] = Option.getOrThrow(EffectArray.get(invoke.mock.calls, 1));
      expect(reminder.settings).toEqual(reviewer);
      expect(reminder.prompt).toContain('Return the missing report for approval delivery ' + id);
      expect(reminder.prompt).toContain('Do not start, resume or repeat work');
      expect(reminder.prompt).not.toContain('workflows_submit_event');
      expect(reminder.prompt).toContain('https://github.com/acme/repo/pull/42');
      if (redraft) {
        expect(slack.posts).toHaveLength(1);
        await active.watch.stop();
        active = await start();
        await active.turn();
        expect(Option.getOrThrow(EffectArray.get(invoke.mock.calls, 2))[0].prompt).toContain('Unconfirmed draft');
        // Collect the asynchronous draft on its next wake, before the reminder interval.
        await active.turn();
      }
      expect(await Effect.runPromise(Effect.gen(() => active.watch.store.isAnswered(key)))).toBeTrue();
      expect(slack.posts[1]).toMatchObject({ thread_ts: root, text: expect.stringContaining(report) });
    }

    now += REMINDER_INTERVAL_SECONDS;
    await active.turn();
    expect(slack.posts).toHaveLength(recover ? 2 : 1);
    expect(invoke).toHaveBeenCalledTimes(redraft ? 3 : recover ? 2 : 1);
    expect(tell).not.toHaveBeenCalled();
  } finally {
    await active.watch.stop();
    invoke.mockRestore();
    tell.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
