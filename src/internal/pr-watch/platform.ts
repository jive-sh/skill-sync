import { localPlatform } from '../local-platform';
import { CODE_ROOT, prWatchEngineDatabase, prWatchRecords, prWatchTexts } from './paths';

export const prWatchPlatform = (folder: string) => localPlatform({
  folder, root: folder, sourceRoot: CODE_ROOT, texts: prWatchTexts(folder), recordVariable: 'PR_WATCH_STEP_RECORD',
  records: prWatchRecords(folder), engine: prWatchEngineDatabase(folder),
});
