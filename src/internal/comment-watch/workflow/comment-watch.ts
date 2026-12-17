/**
 * COMMENT WATCH: the workflow made of finding the comments left for an agent, and every hour those its reads missed; delivering
 * them to whoever answers, and again where no reply came; checking and posting replies; settling verified plans; and handing
 * the feedback comments give to skill refinement.
 */
import type { WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Layer, Schema } from 'effect';
import type { IJev } from '../../jev/interface';
import type { IWriter } from '../../writer/interface';
import type { DispatchServices } from '../dispatch/send';
import { defineDeliver, DELIVER_WORKFLOW } from './deliver';
import { defineFeedback, FEEDBACK_WORKFLOW, type HandOverFeedback } from './feedback';
import { defineFind, FIND_WORKFLOW } from './find';
import { defineFindMissed, MISSED_SCHEDULE, MISSED_WORKFLOW } from './find-missed';
import { defineHandOverAgain, HAND_OVER_WORKFLOW } from './hand-over-again';
import { definePost, POST_WORKFLOW } from './post';
import { defineSettle, SETTLE_WORKFLOW } from './settle';
import { defineThreadTitle, TITLE_WORKFLOW } from './thread-title';

export const COMMENT_WATCH = 'Comment watch';

export const defineCommentWatch = (deps: DispatchServices & {
  readonly platform: WorkflowPlatform<never>;
  readonly jev: IJev;
  /** The inference subscriptions in their configured order, which every agent step of the watch runs on. */
  readonly writer: IWriter;
  readonly writerModel: string;
  readonly handOver: HandOverFeedback;
  readonly wake: (target: string) => void;
  readonly rests: (item: string) => void;
  readonly onQueued: () => void;
}) => {
  const find = defineFind(deps);
  const missed = defineFindMissed(deps);
  const deliver = defineDeliver(deps);
  const again = defineHandOverAgain(deps);
  const post = definePost(deps);
  const settle = defineSettle(deps);
  const title = defineThreadTitle(deps);
  const feedback = defineFeedback(deps);
  const { defineWorkflow, defineWorkflowStep, graphOfFeeds } = deps.platform.steps;
  const parts = [FIND_WORKFLOW, MISSED_WORKFLOW, DELIVER_WORKFLOW, HAND_OVER_WORKFLOW, POST_WORKFLOW, SETTLE_WORKFLOW, TITLE_WORKFLOW, FEEDBACK_WORKFLOW]
    .map((name) => defineWorkflowStep(name));
  defineWorkflow({
    at: import.meta.path, item: null, description: 'Finds the comments left for an agent in the places this machine watches, routes them to the assigned agent, posts the answers, and hands the feedback they give to skill refinement.',
    steps: () => parts,
    graph: () => graphOfFeeds(parts.map((p) => p.name)),
  })(COMMENT_WATCH, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
  return {
    layer: Layer.mergeAll(find.layer as Layer.Layer<never>, missed.layer as Layer.Layer<never>, deliver.layer as Layer.Layer<never>, again.layer as Layer.Layer<never>,
      post.layer as Layer.Layer<never>, settle.layer as Layer.Layer<never>, title.layer as Layer.Layer<never>, feedback.layer as Layer.Layer<never>),
    /** The watch's workflows its runner starts on a schedule, as it starts the platform's own: their trigger. */
    scheduled: [{ name: missed.name, ...MISSED_SCHEDULE, start: missed.start }],
  };
};
