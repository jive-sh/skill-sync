import { join } from 'node:path';
import { managedDeploymentFetch } from './managed-deployment-fetch';
import { managedWorkerCredentials } from './managed-worker-credentials';
import type { runManagedTurn } from 'skill-sync-managed-runtime';
import type { startSkillRefinement } from './service';

type Managed = NonNullable<Parameters<typeof startSkillRefinement>[0]['managed']>;
type TurnInput = Parameters<Managed['workOnce']>[0];
/** One request to skill-sync's service, signed in as this machine: the managed steps read and install the synced skills through it. */
export type SkillSyncServiceRequest = Parameters<typeof runManagedTurn>[0]['skillSync'];

export const managedDaemon = ({ home, machine, signal, skillSync }: {
  readonly home: string;
  readonly machine: string;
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
    workOnce: async ({ deployment, token, filesForRun, config, live }: TurnInput) => {
      if (run === undefined) throw new Error('Managed skill refinement is not connected');
      return run({
        deployment, token, filesForRun, worker: machine, request: managedDeploymentFetch,
        skillSync,
        cacheRoot: join(config.folders.local, 'managed-worker'),
        jev: { apiKey: config.typesafeApiKey, model: config.jevModel },
        writer: {
          claudeCommand: live.claudeCommand, claudeConfigDir: config.claudeConfigDir,
          model: config.writerModel, scratch: join(config.folders.local, 'managed-worker', 'writer'),
        },
      });
    },
  };
};
