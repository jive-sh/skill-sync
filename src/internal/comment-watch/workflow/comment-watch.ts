/**
 * COMMENT WATCH: the workflow made of finding the comments left for an agent, delivering them to whoever answers, checking and
 * posting replies, settling verified plans, handing the feedback comments give to skill refinement, and asking for an hourly
 * check-in on each approved plan whose worker turn runs.
 */
import type { ActivityModel } from 'skill-sync-managed-runtime/activity';
import { activity, workflowActivity } from '../../workflow-activity';
import type { WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Layer, Option, Schema } from 'effect';
import type { IJev } from '../../jev/interface';
import type { IWriter } from '../../writer/interface';
import type { DispatchServices } from '../dispatch/send';
import { defineDeliver, DELIVER_WORKFLOW } from './deliver';
import { defineFeedback, FEEDBACK_WORKFLOW, type HandOverFeedback } from './feedback';
import { defineFind, FIND_WORKFLOW } from './find';
import { definePost, POST_WORKFLOW } from './post';
import { defineRemind, REMIND_WORKFLOW } from './remind';
import { defineProgress, PROGRESS_WORKFLOW } from './progress';
import { defineSettle, SETTLE_WORKFLOW } from './settle';
import { defineThreadTitle, TITLE_WORKFLOW } from './thread-title';

export const COMMENT_WATCH = 'Comment watch';

export const defineCommentWatch = (deps: DispatchServices & {
  readonly platform: WorkflowPlatform<never>;
  readonly jev: IJev;
  /** The inference subscriptions in their configured order, which every agent step of the watch runs on. */
  readonly writer: IWriter;
  readonly writerModel: string;
  readonly preferences?: readonly ActivityModel[] | undefined;
  readonly handOver: HandOverFeedback;
  readonly wake: (target: string) => void;
  readonly rests: (item: string) => void;
  readonly onQueued: () => void;
}) => {
  const find = defineFind(deps);
  const deliver = defineDeliver(deps);
  const post = definePost(deps);
  const settle = defineSettle(deps);
  const title = defineThreadTitle(deps);
  const feedback = defineFeedback(deps);
  const progress = defineProgress(deps);
  const remind = defineRemind(deps);
  const { defineWorkflow, defineWorkflowStep, graphOfFeeds } = deps.platform.steps;
  const parts = [FIND_WORKFLOW, DELIVER_WORKFLOW, POST_WORKFLOW, SETTLE_WORKFLOW, TITLE_WORKFLOW, FEEDBACK_WORKFLOW, PROGRESS_WORKFLOW, REMIND_WORKFLOW].map((name) => {
    const child = Option.match(
      EffectArray.findFirst(deps.platform.steps.declaredWorkflows(), (d) => d.name === name),
      {
        onNone: () => { throw new Error(`comment watch workflow not declared: ${name}`); },
        onSome: (declared) => declared,
      },
    );
    return activity({ step: defineWorkflowStep(name), inputs: workflowActivity(child).inputs.filter(input => input.name !== 'event' || input.resource !== 'workflow.step') });
  });
  defineWorkflow({
    at: import.meta.path, item: Option.getOrNull(Option.none<never>()), description: 'Finds the comments left for an agent in the places this machine watches, routes them to the assigned agent, requests missing replies until answered, posts the answers, hands the feedback they give to skill refinement, and posts an hourly check-in on each approved plan while its worker turn runs.',
    steps: () => parts,
    graph: () => graphOfFeeds(parts.map((p) => p.name)),
  })(COMMENT_WATCH, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
  return {
    receive: find.receive,
    layer: Layer.mergeAll(find.layer as Layer.Layer<never>, deliver.layer as Layer.Layer<never>, post.layer as Layer.Layer<never>, settle.layer as Layer.Layer<never>,
      title.layer as Layer.Layer<never>, feedback.layer as Layer.Layer<never>, progress.layer as Layer.Layer<never>, remind.layer as Layer.Layer<never>),
  };
};
