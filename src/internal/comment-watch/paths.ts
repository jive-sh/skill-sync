/** WHERE ONE MACHINE KEEPS THE COMMENT WATCH'S FILES: its own folder, so its database and engine share nothing with skill refinement's. */
import path from 'node:path';

/** The workflow's code, which step records link their definitions to. */
export const CODE_ROOT = import.meta.dir;

export const watchFolder = (home: string) => path.join(home, '.jive', 'comment-watch');
/** The platform's database, which also holds the watch's own tables (`store/`). */
export const watchDatabase = (folder: string) => path.join(folder, 'comment-watch.db');
/** The workflow engine's own database. */
export const watchEngineDatabase = (folder: string) => path.join(folder, 'comment-watch-engine.db');
/** The platform's texts, by content hash. */
export const watchTexts = (folder: string) => path.join(folder, 'texts');
/** What is held until it is delivered or posted: an event, a delivery, a reply, one file each, then deleted. */
export const watchHeld = (folder: string) => path.join(folder, 'held');
/** The agent harness's log of every agent session, verbatim, in a file of its own (`harness/log.ts`). */
export const harnessLog = (folder: string) => path.join(folder, 'harness-log.db');
/** The agent harness's receipts, until each is told, and each agent session's empty working folder. */
export const harnessFolder = (folder: string) => path.join(folder, 'harness');
/** Where T3 is told of what was found: webhook addresses, each its own credential, apart from the settings. */
export const t3File = (home: string) => path.join(home, '.jive', 'comment-watch-t3.json');
