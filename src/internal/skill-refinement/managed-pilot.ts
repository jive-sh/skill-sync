import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runManagedTurn } from 'skill-sync-managed-runtime';
import { findCommand } from '../agents/command';
import { loadSettings, loadToken } from '../config';
import { fetchServer } from '../server';
import { makeManagedIntake } from './feedback/managed-intake';
import { managedWorkerCredentials } from './managed-worker-credentials';
import { makeManagedWorkerFiles } from './managed-worker-files';
import { locateSkillCopy } from './paths';

/**
 * One managed proof item on the existing worker before the daemon is upgraded.
 * The caller supplies a stable item ID so a retry has the same organization task.
 */
async function pilot(item: string, file: string) {
  const home = homedir();
  const settings = loadSettings();
  const copy = locateSkillCopy({ home, claudeConfigDir: process.env['SKILL_REFINEMENT_CLAUDE_CONFIG_DIR'] });
  const claudeCommand = findCommand({ name: 'claude', home, also: [join(home, '.claude', 'local', 'claude')] });
  if (settings === undefined || copy === null || claudeCommand === undefined || loadToken() === undefined) {
    throw new Error('The managed pilot needs this machine’s configured skill-sync and Claude sign-ins.');
  }
  const text = await Bun.file(file).text();
  if (text.trim().length === 0) throw new Error('The feedback item is empty.');
  const typesafeApiKey = () => process.env['TYPESAFE_API_KEY']
    ?? (existsSync(copy.jevKeyFile) ? readFileSync(copy.jevKeyFile, 'utf8').trim() : '');
  if (typesafeApiKey().length === 0) throw new Error('The managed pilot needs the machine’s existing Jev configuration.');

  const grants = await managedWorkerCredentials(home);
  const send = makeManagedIntake({ site: grants.site, token: grants.intakeToken });
  const { task } = await send({ item, text });
  console.log('Managed feedback task ' + task);

  const { forRun } = makeManagedWorkerFiles({ site: grants.site, token: grants.workToken });
  const cacheRoot = join(copy.folders.local, 'managed-worker');
  for (;;) {
    const result = await runManagedTurn({
      deployment: grants.deployment, token: grants.workToken, filesForRun: forRun,
      worker: settings.machine, cacheRoot,
      skillSync: async (path, init) => {
        const token = loadToken();
        if (token === undefined) throw new Error('The skill-sync machine is signed out.');
        return fetchServer({ ...settings, token }, path, { ...init, redirect: 'error' });
      },
      jev: { apiKey: typesafeApiKey, model: 'jev-latest' },
      writer: { claudeCommand, claudeConfigDir: copy.accountFolder, model: 'claude-opus-5-5', scratch: join(cacheRoot, 'writer') },
    });
    if (result.installedTask === task) {
      console.log('Managed feedback installed ' + task);
      return;
    }
    if (!result.worked) await Bun.sleep(5_000);
  }
}

if (import.meta.main) {
  const [item, file, extra] = process.argv.slice(2);
  if (item === undefined || file === undefined || extra !== undefined) {
    console.error('Usage: managed-refinement-pilot <existing-feedback-id> <feedback-file>');
    process.exitCode = 2;
  } else {
    await pilot(item, file).catch(() => {
      // SDK errors can carry request context. Keep credential and feedback details out of process output.
      console.error('The managed pilot stopped. Check this machine’s sign-ins and the organization task.');
      process.exitCode = 1;
    });
  }
}
