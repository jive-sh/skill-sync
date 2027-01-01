import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Layer, Option, pipe } from 'effect';
import { classifierClient, Resources } from 'skill-sync-managed-runtime';
import { Jev, JevError, type IJev, type JevAnswers, type JevQuestion } from './interface';

/** The model alias every workflow here asks. */
export const JEV_MODEL = 'jev-latest';

/** The Jive organization whose TypeSafe connector answers Jev's questions (`OrganizationClassifier`), the only place its key is kept. */
export const JEV_ORGANIZATION = 'ozyman42';

/** Where Jev is asked: a classifier's resources (`OrganizationClassifier`), and the model to ask for. */
export interface JevConfig {
  readonly classifier: Resources.IResources;
  readonly model: string;
}

/** A question as the classifier's client takes it: a label that needs no explaining has `Option.none()`, not null. */
const clientQuestion = (question: JevQuestion) => question.type === 'noul'
  ? question
  : { ...question, criteria: Object.fromEntries(Object.entries(question.criteria).map(([label, criterion]) => [label, Option.fromNullOr(criterion)])) };

class JevImpl implements IJev {
  constructor(private readonly config: JevConfig) {}

  *ask<Q extends Readonly<Record<string, JevQuestion>>>(input: { readonly state: unknown; readonly questions: Q }): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable> {
    const questions = Object.fromEntries(Object.entries(input.questions).map(([key, question]) => [key, clientQuestion(question)]));
    const reply = yield* pipe(
      classifierClient({ resource: this.config.model }).ask({ state: input.state, questions }),
      Effect.provideService(Resources.Resources, this.config.classifier),
      Effect.catchTags({
        // The classifier's resources give why no answer came as the cause; any other cause is an answer that isn't one.
        ResourceCallFailed: (failed) => Effect.fail(failed.cause instanceof OutsideServiceUnavailable || failed.cause instanceof JevError ? failed.cause : new JevError({ reason: failed.message })),
        ClassifierUnavailable: ({ reason }) => Effect.fail(new OutsideServiceUnavailable({ service: 'jev', reason })),
        ClassificationFailed: ({ reason }) => Effect.fail(new JevError({ reason })),
      }),
    );
    const answers: Readonly<Record<string, unknown>> = reply.answers;
    return { ...reply, answers: answers as JevAnswers<Q>['answers'] };
  }
}

/**
 * The organization's classifier first; where it cannot answer at all (`OutsideServiceUnavailable`: refused, signed out,
 * unreachable, TypeSafe out of credit), the same questions go to `fallback`. Any other failure of the classifier's stands.
 * Where the fallback cannot answer either, the failure names both reasons.
 */
class JevWithFallback implements IJev {
  constructor(private readonly classifier: IJev, private readonly fallback: IJev) {}

  *ask<Q extends Readonly<Record<string, JevQuestion>>>(input: { readonly state: unknown; readonly questions: Q }): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable> {
    const { fallback } = this;
    return yield* Effect.catchTag(Effect.gen(() => this.classifier.ask(input)), 'OutsideServiceUnavailable', (refused) => Effect.catchTag(
      Effect.gen(() => fallback.ask(input)),
      'OutsideServiceUnavailable',
      (alsoRefused) => Effect.fail(new OutsideServiceUnavailable({ service: 'jev', reason: `Jev: ${refused.reason} / then ${alsoRefused.reason}` })),
    ));
  }
}

/** Jev on the organization's classifier, with `fallback` answering where it cannot (`JevWithFallback`); the classifier alone without one. */
export const JevLive = (config: JevConfig, fallback?: IJev) =>
  Layer.succeed(Jev, fallback === undefined ? new JevImpl(config) : new JevWithFallback(new JevImpl(config), fallback));
