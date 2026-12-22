/** WHERE ONE MACHINE KEEPS PR WATCH'S FILES: a folder of its own, so its records and engine share nothing with another workflow's. */
import path from 'node:path';

/** The workflow's code, which step records link their definitions to. */
export const CODE_ROOT = import.meta.dir;

export const prWatchFolder = (home: string) => path.join(home, '.jive', 'pr-watch');
/** The scans, jobs and review selections PR Watch keeps itself (`engine.ts`). */
export const prWatchDatabase = (folder: string) => path.join(folder, 'watch.db');
/** The platform's records of its runs. */
export const prWatchRecords = (folder: string) => path.join(folder, 'pr-watch.db');
/** The workflow engine's own database. */
export const prWatchEngineDatabase = (folder: string) => path.join(folder, 'pr-watch-engine.db');
/** The platform's texts, by content hash. */
export const prWatchTexts = (folder: string) => path.join(folder, 'texts');
/** Where a T3 agent leaves the brief it wrote. */
export const prWatchBriefs = (folder: string) => path.join(folder, 'briefs');
