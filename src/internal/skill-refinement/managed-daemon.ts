import { Option } from 'effect';
import { join } from 'node:path';
import { classifierBinding, classifierConnector } from './model-bindings';
import { managedDeploymentFetch } from './managed-deployment-fetch';
import { managedWorkerCredentials } from './managed-worker-credentials';
import type { runManagedTurn } from 'skill-sync-managed-runtime';
import type { startSkillRefinement } from './service';

type Managed = NonNullable<Parameters<typeof startSkillRefinement>[0]['managed']>;
type TurnInput = Parameters<Managed['workOnce']>[0];
/** One request to skill-sync's service, signed in as this machine: the managed steps read and install the synced skills through it. */
export type SkillSyncServiceRequest = Parameters<typeof runManagedTurn>[0]['skillSync'];

export const managedDaemon = ({ home, machineId, signal, skillSync }: {
  readonly home: string;
  /**
   * This machine's ID while it is signed in: the label the workflow platform shows for the worker ("run by <label>").
   * People see it there, so it is the ID and never the machine's key.
   */
  readonly machineId: () => string | undefined;
  readonly signal: AbortSignal;
  readonly skillSync: SkillSyncServiceRequest;
}): Managed => {
  // A literal import lets the executable bundle the managed runtime before it is needed.
  let run: typeof runManagedTurn | undefined;
  return {
    signal,
    connect: async () => {
      const credentials = await managedWorkerCredentials(home);
      run ??= (await import('skill-sync-managed-runtime')).runManagedTurn;
      return credentials;
    },
    workOnce: async ({ deployment, token, filesForRun, config, writer, modelOffers }: TurnInput) => {
      if (run === undefined) throw new Error('Managed skill refinement is not connected');
      const worker = machineId();
      if (worker === undefined) throw new Error('this machine is not signed in to skill-sync, so it has no ID to work under');
      const { maybeStep, maybeInstalledTask } = await run({
        deployment, token, filesForRun, worker, request: managedDeploymentFetch,
        skillSync,
        cacheRoot: join(config.folders.local, 'managed-worker'),
        jev: {
          apiKey: () => classifierBinding(config)?.key ?? '', model: config.jevModel,
          maybeConnector: Option.map(Option.fromUndefinedOr(classifierBinding(config)), () => classifierConnector),
        },
        modelOffers,
        writer,
      });
      return { worked: Option.isSome(maybeStep), installedTask: Option.getOrUndefined(maybeInstalledTask) };
    },
  };
};
