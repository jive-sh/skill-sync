import { localPlatform } from '../local-platform';
import { CODE_ROOT, commandsEngineDatabase, commandsRecords, commandsTexts } from './paths';

export const commandsPlatform = (folder: string) => localPlatform({
  folder, root: folder, sourceRoot: CODE_ROOT, texts: commandsTexts(folder), recordVariable: 'HARNESS_COMMANDS_STEP_RECORD',
  records: commandsRecords(folder), engine: commandsEngineDatabase(folder),
});
