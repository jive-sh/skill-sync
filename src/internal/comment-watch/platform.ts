import { localPlatform } from '../local-platform';
import { CODE_ROOT, watchDatabase, watchEngineDatabase, watchTexts } from './paths';

export { textStore } from '../local-platform';

export const commentWatchPlatform = (folder: string) => localPlatform({
  folder, root: folder, sourceRoot: CODE_ROOT, texts: watchTexts(folder), recordVariable: 'COMMENT_WATCH_STEP_RECORD',
  records: watchDatabase(folder), engine: watchEngineDatabase(folder),
});
