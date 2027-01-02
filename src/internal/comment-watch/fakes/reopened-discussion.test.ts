/** A whole watch on one ticket whose only conversation is settled, asked something new, answered, and settled again. */
import { expect } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RESOLVING, SETTLED_REPLY } from '../protocol';
import { makeCommentWatch } from '../service';
import type { ICommentSource } from '../source/interface';
import { DELIVER_WORKFLOW } from '../workflow/deliver';
import { FIND_WORKFLOW } from '../workflow/find';
import { POST_WORKFLOW } from '../workflow/post';
import { SETTLE_WORKFLOW } from '../workflow/settle';
import { FakeJev } from './fake-jev.test';
import { FakeT3 } from './fake-t3.test';
import { FakeWriter, refinementIntake } from './fake-writer.test';
import { withModel } from './model-line.test';
import { TAG } from './places.test';

/** A ticket with nothing asked in it yet. Each `at` is in seconds from now. */
export interface OneConversation {
  source(): ICommentSource;
  ask(input: { readonly text: string; readonly at: number }): void;
  settle(at: number): void;
  /** The agent's posts holding `text`. */
  holding(text: string): ReadonlyArray<string>;
}

export const requestReopensDiscussion = async (place: OneConversation) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'reopened-discussion-'));
  const told = new FakeT3();
  /** Real time in the first turn: the fakes date what they hold from now. */
  let now = Date.now() / 1000 - 61;
  const watch = await makeCommentWatch({
    folder, sources: [place.source()], told, t3Project: 'project', tag: TAG, now: () => now, jev: new FakeJev(), writer: new FakeWriter(),
    writerModel: 'fake:.fake (fake-model)', handOverFeedback: refinementIntake(path.join(folder, 'refinement')).handOver,
  });
  const idle = async (workflow: string) => {
    const deadline = Date.now() + 10_000;
    while (await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow))) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${workflow}`);
      await Bun.sleep(20);
    }
  };
  /** One turn of Find, then all it left to deliver, to settle and to post. */
  const turn = async () => {
    now += 61;
    const find = Option.getOrThrow(EffectArray.findFirst(watch.platform.steps.declaredWorkflows(), (w) => w.name === FIND_WORKFLOW));
    await watch.runtime.runPromise(find.startOn({ turn: now }, { wait: true }));
    await watch.deliver();
    await idle(DELIVER_WORKFLOW);
    await watch.settle();
    await idle(SETTLE_WORKFLOW);
    await watch.post();
    await idle(POST_WORKFLOW);
  };
  const answer = async (text: string) => {
    expect(await watch.reply({ key: Option.getOrThrow(EffectArray.last(told.keys())), text: withModel(text) })).toHaveProperty('posted');
    await idle(POST_WORKFLOW);
    expect(place.holding(text)).toHaveLength(1);
  };
  const asked = () => new Set(told.keys()).size;
  try {
    await turn();
    place.ask({ text: 'rename the tab', at: 20 });
    await turn();
    expect(asked()).toBe(1);
    await answer('- I renamed the tab.');
    place.settle(30);
    await turn();
    expect(place.holding(RESOLVING)).toHaveLength(1);

    place.ask({ text: 'change the icon', at: 40 });
    await turn();
    expect(asked()).toBe(2);
    await answer('- I changed the icon.');
    // The signal that settled it is still there on every read, and settles it no more.
    await turn();
    place.ask({ text: 'change the title', at: 50 });
    await turn();
    expect(asked()).toBe(3);
    await answer('- I changed the title.');
    expect(place.holding(RESOLVING)).toHaveLength(1);

    place.settle(70);
    await turn();
    expect(place.holding(RESOLVING)).toHaveLength(2);
    expect(place.holding(SETTLED_REPLY)).toEqual([]);
    // Found only now, but written before the discussion was settled.
    place.ask({ text: 'change the footer', at: 60 });
    await turn();
    expect(asked()).toBe(3);
    expect(place.holding(SETTLED_REPLY)).toHaveLength(1);
  } finally {
    await watch.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
};
