import { Option } from 'effect';
import { join } from 'node:path';
import { classifierBinding, classifierConnector } from './model-bindings';
import { managedWorkerProxy } from './managed-worker-credentials';
import { ManagedUsageReports } from './managed-usage';
import type { ServiceBackoff } from '../service-backoff';
import type { runManagedTurn } from 'skill-sync-managed-runtime';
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
  let run: typeof runManagedTurn | undefined;
  return {
    signal,
    connect: async () => {
      const proxy = await managedWorkerProxy(home, organization);
      run ??= (await import('skill-sync-managed-runtime')).runManagedTurn;
      return proxy;
    },
    workOnce: async ({ deployment, request, filesForRun, config, writer, modelOffers, usage }: TurnInput) => {
      if (run === undefined) throw new Error('Managed skill refinement is not connected');
      const worker = machineId();
      if (worker === undefined) throw new Error('this machine is not signed in to skill-sync, so it has no ID to work under');
      // A step taken now would fail at its first read of the synced skills, and the organization would hand out the next at once.
      const maybeWaitEnd = serviceBackoff.waitEndsAt();
      if (Option.isSome(maybeWaitEnd)) {
        throw new Error(`the Skill Sync service is refusing this machine's requests, so it takes nothing until ${new Date(maybeWaitEnd.value).toISOString()}, when the wait after its last refusal ends`);
      }
      const reports = usage && new ManagedUsageReports({
        deployment, request,
        usage: {
          signal: AbortSignal.any([signal, usage.signal, reportingSession?.() ?? signal]),
          observeOffers: usage.observeOffers,
          *enabled() {
            return (yield* usage.enabled()) && machineId() === worker && Option.isNone(serviceBackoff.waitEndsAt());
          },
        },
      });
      return run({
        deployment,
        // The pinned runtime requires this callback. The proxy discards the authorization header.
        token: async () => '',
        filesForRun,
        worker,
        request: reports?.request ?? request,
        skillSync,
        cacheRoot: join(config.folders.local, 'managed-worker'),
        jev: {
          apiKey: () => classifierBinding(config)?.key ?? '', model: config.jevModel,
          maybeConnector: Option.map(Option.fromUndefinedOr(classifierBinding(config)), () => classifierConnector),
        },
        modelOffers,
        writer,
      }).finally(() => reports?.close());
    },
  };
};
