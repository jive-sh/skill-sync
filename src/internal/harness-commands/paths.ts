/** WHERE ONE MACHINE KEEPS THE FILES OF ITS SLACK HARNESS COMMANDS: a folder of their own, with their own records and engine. */
import path from 'node:path';

/** The workflow's code, which step records link their definitions to. */
export const CODE_ROOT = import.meta.dir;

export const commandsFolder = (home: string) => path.join(home, '.jive', 'harness-commands');
/** How far each channel is answered (`channels.ts`). */
export const channelsDatabase = (folder: string) => path.join(folder, 'channels.db');
/** The platform's records of its runs. */
export const commandsRecords = (folder: string) => path.join(folder, 'harness-commands.db');
/** The workflow engine's own database. */
export const commandsEngineDatabase = (folder: string) => path.join(folder, 'harness-commands-engine.db');
/** The platform's texts, by content hash. */
export const commandsTexts = (folder: string) => path.join(folder, 'texts');
