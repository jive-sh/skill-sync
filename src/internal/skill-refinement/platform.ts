import { localPlatform } from '../local-platform';
import { CODE_ROOT, engineDatabase, platformDatabase, textsFolder, type WorkflowFolders } from './paths';

export const skillRefinementPlatform = (folders: WorkflowFolders) => localPlatform({
  folder: folders.local, root: folders.skills, sourceRoot: CODE_ROOT, texts: textsFolder(folders),
  recordVariable: 'SKILL_REFINEMENT_STEP_RECORD', records: platformDatabase(folders), engine: engineDatabase(folders),
});

export type SkillRefinementPlatform = ReturnType<typeof skillRefinementPlatform>;
