/**
 * JEV THROUGH JIVE: one organization's classifier, asked as the person signed in to Jive on this machine. Each question
 * is that organization's `connectors:on` action `classifier.classifier classify`, the call `jive org <organization> on
 * classifier.classifier classify` makes. jive-daemon carries it (`ProxyOrganizationWorkerFunction`) with the session
 * it holds, and the organization's TypeSafe connector holds the key and checks the account's `classify` grant. No key
 * is on this machine.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Option, Schema } from 'effect';
import { CONNECTOR_ACTION_CALL_DEFAULTS, CONNECTORS_ON_ACTION, encodeOnActionArgs, OnResultSchema } from 'jive-abstract-organization/app/connectors/on-client.js';
import { Resources } from 'skill-sync-managed-runtime';
import { askJiveDaemon, JIVE_DAEMON_UNREADABLE, RUN_JIVE_UPGRADE } from '../jive-daemon';
import { JevError } from './interface';

/** The classifier resource type as `jive-resource-provider-classifier` declares it, and the module its client calls. */
const CLASSIFIER = { provider: 'classifier', resource: 'classifier', module: 'classifiers' } as const;

/** jive-daemon waits on the organization's action, which Convex ends after 10 minutes. */
const CLASSIFY_TIMEOUT_SECONDS = 600;
/** An answer holds a probability or a choice per question: a megabyte leaves room for many labels. */
const CLASSIFY_MAX_CHARACTERS = 1024 * 1024;
/** What jive-daemon 0.49.0 and earlier answer a connector action: they carry worker functions only. */
const CONNECTOR_ACTION_NOT_CARRIED = `Worker proxy does not allow calling ${CONNECTORS_ON_ACTION}.`;
const SIGNED_OUT = 'this machine is not signed in to Jive';

/** The organization's answer as jive-daemon passes it on: Convex's success envelope around `connectors:on`'s result. */
const decodeProxiedAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ status: Schema.Literal('success'), value: OnResultSchema })));

/**
 * The platform's `Resources` for one organization's classifier, which the classifier's typed client calls. Where the
 * organization gives no answer, the call fails with why as its cause: `OutsideServiceUnavailable` for a refusal, a
 * machine signed out of Jive, a jive-daemon too old or not running, or an organization that can't be reached, which Jev's
 * callers retry without counting a try; `JevError` for an answer that is not one.
 */
export class OrganizationClassifier implements Resources.IResources {
  constructor(private readonly input: { readonly home: string; readonly organization: string }) {}

  *call(request: Parameters<Resources.IResources['call']>[0]): Effect.fn.Return<unknown, Resources.ResourceCallFailed> {
    const { home, organization } = this.input;
    const failed = (cause: OutsideServiceUnavailable | JevError) =>
      new Resources.ResourceCallFailed({ resource: request.resource, call: `${request.module}.${request.function}`, cause });
    const unavailable = (reason: string) => failed(new OutsideServiceUnavailable({ service: 'jev', reason }));
    const invalid = (reason: string) => failed(new JevError({ reason }));
    if (request.module !== CLASSIFIER.module) return yield* Effect.fail(invalid(`${organization}'s classifier has no ${request.module} functions`));
    const what = `the question to ${organization}'s classifier`;
    const answer = yield* Effect.tryPromise({
      try: () => askJiveDaemon({
        home, what, timeoutSeconds: CLASSIFY_TIMEOUT_SECONDS, maxCharacters: CLASSIFY_MAX_CHARACTERS,
        request: {
          _tag: 'ProxyOrganizationWorkerFunction', organization, kind: 'action', path: CONNECTORS_ON_ACTION,
          // The session is jive-daemon's to add: it takes only an empty one from skill-sync.
          argsJson: JSON.stringify(encodeOnActionArgs({
            ...CONNECTOR_ACTION_CALL_DEFAULTS, provider: CLASSIFIER.provider, resource: CLASSIFIER.resource, action: request.function,
            sessionToken: '', maybeArgs: Option.some({ id: request.resource, ...request.args }),
          })),
        },
      }),
      // No answer came: jive-daemon is stopped, missing or silent.
      catch: (error) => unavailable(error instanceof Error ? error.message : `jive-daemon could not be asked ${what}`),
    });
    const response = answer.response;
    if ((response?._tag === 'Failed' && answer.requestId === '')
      || (response?._tag === 'Refused' && (response['reason'] === JIVE_DAEMON_UNREADABLE || response['reason'] === CONNECTOR_ACTION_NOT_CARRIED))) {
      return yield* Effect.fail(unavailable(`jive-daemon is too old to ask ${organization}'s classifier: ${RUN_JIVE_UPGRADE}`));
    }
    if (answer.requestId !== answer.sentId) return yield* Effect.fail(unavailable(`jive-daemon answered another request instead of ${what}`));
    if (response?._tag === 'Refused' && response['reason'] === SIGNED_OUT) {
      return yield* Effect.fail(unavailable(`this machine is not signed in to Jive, so it can't ask ${organization}'s classifier: run \`jive user login\``));
    }
    if (response?._tag === 'Refused' && typeof response['reason'] === 'string') {
      return yield* Effect.fail(unavailable(`jive-daemon could not ask ${organization}'s classifier: ${response['reason']}`));
    }
    if (response?._tag === 'Failed' && typeof response['message'] === 'string') {
      return yield* Effect.fail(unavailable(`jive-daemon could not ask ${organization}'s classifier: ${response['message']}`));
    }
    if (response?._tag !== 'ProxiedWorkerFunction' || response['status'] !== 200 || typeof response['bodyJson'] !== 'string') {
      return yield* Effect.fail(invalid(`jive-daemon answered ${what} with neither a result nor a reason`));
    }
    const maybeAnswered = decodeProxiedAnswer(response['bodyJson']);
    if (Option.isNone(maybeAnswered)) return yield* Effect.fail(invalid(`jive-daemon passed on an answer from ${organization} that is not a connector action's result`));
    const result = maybeAnswered.value.value;
    if (result.status === 'answered') return result.result;
    if (result.status === 'refused') {
      return yield* Effect.fail(unavailable(`${organization} refused to classify: ${result.reason}. It answers only once its TypeSafe connector is connected (\`jive org ${organization} connect typesafe\`) and this account holds a classify grant on ${request.resource}`));
    }
    return yield* Effect.fail(unavailable(`${organization} asks for an approval before it classifies, which skill-sync can't give`));
  }
}
