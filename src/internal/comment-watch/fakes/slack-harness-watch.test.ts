/** A whole watch on one place whose workflow answers through a Slack harness, so every source is tested with the same one. */
import { expect, spyOn } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as harness from '../../slack-harness';
import { makeCommentWatch } from '../service';
import { DELIVER_WORKFLOW } from '../workflow/deliver';
import { FIND_WORKFLOW } from '../workflow/find';
import { POST_WORKFLOW } from '../workflow/post';
import { FakeJev } from './fake-jev.test';
import { FakeT3 } from './fake-t3.test';
import { FakeWriter, refinementIntake } from './fake-writer.test';
import { TEST_MODEL, withModel } from './model-line.test';
import { MODEL_MISSING_FAILURE } from '../style';
import { TAG, type Place } from './places.test';

const reviewer = { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } as const;
const PLAN = 'I will rename the tab.';
const ANSWER = 'I renamed the tab.';

export type AnsweredPlace = Pick<Place, 'source' | 'comment' | 'approve' | 'holding' | 'later'>;

/** A comment is answered with the harness's plan, and the approval of that plan with what the harness did. T3 hears nothing. */
export const answersThroughSlackHarness = async (place: AnsweredPlace) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-harness-watch-'));
  const told = new FakeT3();
  const invoke = spyOn(harness, 'runSlackHarness').mockResolvedValueOnce(`**Plan**\n- ${PLAN}`)
    .mockResolvedValueOnce(withModel(`**Plan**\n- ${PLAN}`)).mockResolvedValueOnce(withModel(`- ${ANSWER}`));
  /** Real time in the first turn: the fakes date what they hold from now. */
  let now = Date.now() / 1000 - 61;
  const watch = await makeCommentWatch({
    folder, sources: [place.source()], told, harness: { name: 'reviewer', home: folder, harnesses: { reviewer } },
    tag: TAG, now: () => now, jev: new FakeJev(), writer: new FakeWriter(), writerModel: 'fake:.fake (fake-model)',
    handOverFeedback: refinementIntake(path.join(folder, 'refinement')).handOver,
  });
  const idle = async (workflow: string) => {
    const deadline = Date.now() + 10_000;
    while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow))) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
      await Bun.sleep(20);
    }
  };
  /** One turn of Find, then all it left to deliver and to post. */
  const turn = async () => {
    now += 61;
    place.later();
    const find = Option.getOrThrow(EffectArray.findFirst(watch.platform.steps.declaredWorkflows(), (w) => w.name === FIND_WORKFLOW));
    await watch.runtime.runPromise(find.startOn({ turn: now }, { wait: true }));
    await watch.deliver();
    await idle(DELIVER_WORKFLOW);
    // The harness answers after its delivery began, and the next turn takes up the answer.
    now += 61;
    await watch.deliver();
    await idle(DELIVER_WORKFLOW);
    await watch.post();
    await idle(POST_WORKFLOW);
  };
  try {
    await turn();
    place.comment('rename the tab');
    await turn();
    expect(place.holding(PLAN)).toHaveLength(0);
    await turn();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(Option.getOrThrow(EffectArray.get(invoke.mock.calls, 1))[0].prompt).toContain(MODEL_MISSING_FAILURE);
    expect(place.holding(PLAN)).toHaveLength(1);
    expect(place.holding(PLAN)[0]).toContain(TEST_MODEL);
    place.approve(PLAN);
    await turn();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.map(([{ settings }]) => settings)).toEqual([reviewer, reviewer, reviewer]);
    expect(Option.getOrThrow(EffectArray.get(invoke.mock.calls, 2))[0].prompt).toContain(PLAN);
    expect(place.holding(ANSWER)).toHaveLength(1);
    expect(place.holding(ANSWER)[0]).toContain(TEST_MODEL);
    expect(told.posts).toEqual([]);
  } finally {
    invoke.mockRestore();
    await watch.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
};
