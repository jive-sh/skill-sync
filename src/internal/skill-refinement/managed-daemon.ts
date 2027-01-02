import { Effect, Option } from 'effect';
import { join } from 'node:path';
import { classifierBindingOption, classifierConnector } from './model-bindings';
import { makeJiveDaemonLiveWait, makeJiveDaemonModelReport, managedWorkerProxy } from './managed-worker-credentials';
import { servedSteps } from './managed-wait';
import { ManagedUsageReports } from './managed-usage';
import type { ServiceBackoff } from '../service-backoff';
import { refinementVersion, workflows, type runManagedTurn } from 'skill-sync-managed-runtime';
import { computeResourcesOf } from 'skill-sync-managed-runtime/activity';
import type { startSkillRefinement } from './service';

type Managed = NonNullable<Parameters<typeof startSkillRefinement>[0]['managed']>;
type TurnInput = Parameters<Managed['workOnce']>[0];
/** One request to skill-sync's service, signed in as this machine: the managed steps read and install the synced skills through it. */
export type SkillSyncServiceRequest = Parameters<typeof runManagedTurn>[0]['skillSync'];

export const managedDaemon = ({ home, organization, machineId, serviceBackoff, signal, skillSync, reportingSession }: {
  readonly home: string;
  /** The Jive organization to proxy managed worker traffic to; defaults to `jive-sh`. */
  readonly organization?: string;
  /** The daemon's one wait after the Skill Sync service refused a request for its load or its fault (`fetchServer`). */
  readonly serviceBackoff: ServiceBackoff;
  /**
   * This machine's ID while it is signed in: the label the workflow platform shows for the worker ("run by <label>").
   * People see it there, so it is the ID and never the machine's key.
   */
  readonly machineId: () => string | undefined;
  readonly reportingSession?: () => AbortSignal;
  readonly signal: AbortSignal;
  readonly skillSync: SkillSyncServiceRequest;
}): Managed => {
  // A literal import lets the executable bundle the managed runtime before it is needed.
  let maybeRun = Option.none<typeof runManagedTurn>();
  const report = makeJiveDaemonModelReport(home, organization);
  const steps = servedSteps({ workflows, computeStepsOf: (graph) => computeResourcesOf(graph).flatMap((resource) => resource.steps) });
  return {
    signal,
    awaitAnswer: makeJiveDaemonLiveWait(home, steps, organization),
    // Reported as a take reports them: each workflow at the package's version, with this machine's offers for it.
    renewReport: async (modelOffers) => {
      try {
        const offers = await Promise.all(workflows.map(async (workflow) =>
          (await Effect.runPromise(Effect.gen(() => modelOffers(workflow)))).map((offer) => ({ ...offer, workflow: workflow.name }))));
        return await report({ packageVersions: Object.fromEntries(workflows.map(({ name }) => [name, refinementVersion])), modelOffers: offers.flat() });
      } catch {
        return Option.none();
      }
    },
    connect: async () => {
      const proxy = await managedWorkerProxy(home, organization);
      if (Option.isNone(maybeRun)) {
        maybeRun = Option.some((await import('skill-sync-managed-runtime')).runManagedTurn);
      }
      return proxy;
    },
    workOnce: async ({ deployment, request, filesForRun, config, writer, modelOffers, usage }: TurnInput) => {
      if (Option.isNone(maybeRun)) throw new Error('Managed skill refinement is not connected');
      const maybeWorker = Option.fromUndefinedOr(machineId());
      if (Option.isNone(maybeWorker)) throw new Error('this machine is not signed in to skill-sync, so it has no ID to work under');
      const worker = maybeWorker.value;
      // A step taken now would fail at its first read of the synced skills, and the organization would hand out the next at once.
      const maybeWaitEnd = serviceBackoff.waitEndsAt();
      if (Option.isSome(maybeWaitEnd)) {
        throw new Error(`the Skill Sync service is refusing this machine's requests, so it takes nothing until ${new Date(maybeWaitEnd.value).toISOString()}, when the wait after its last refusal ends`);
      }
      const maybeReports = Option.map(
        Option.fromUndefinedOr(usage),
        (activeUsage) => {
          const reportingSignal = Option.match(Option.fromUndefinedOr(reportingSession), {
            onNone: () => signal,
            onSome: (session) => session(),
          });
          return new ManagedUsageReports({
            deployment,
            request,
            usage: {
              signal: AbortSignal.any([signal, activeUsage.signal, reportingSignal]),
              observeOffers: activeUsage.observeOffers,
              *enabled() {
                return (yield* activeUsage.enabled()) && Option.contains(Option.fromUndefinedOr(machineId()), worker) && Option.isNone(serviceBackoff.waitEndsAt());
              },
            },
          });
        },
      );
      return maybeRun.value({
        deployment,
        // The pinned runtime requires this callback. The proxy discards the authorization header.
        token: async () => '',
        filesForRun,
        worker,
        request: Option.match(maybeReports, { onNone: () => request, onSome: (reports) => reports.request }),
        skillSync,
        cacheRoot: join(config.folders.local, 'managed-worker'),
        jev: {
          apiKey: () => Option.match(classifierBindingOption(config), { onNone: () => '', onSome: ({ key }) => key }),
          model: config.jevModel,
          maybeConnector: Option.map(classifierBindingOption(config), () => classifierConnector),
        },
        modelOffers,
        writer,
      }).finally(() => {
        if (Option.isSome(maybeReports)) maybeReports.value.close();
      });
    },
  };
};
