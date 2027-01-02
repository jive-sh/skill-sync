import { AgentStep } from '@jive-sh/workflow-platform';
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { unavailable } from '../../writer/selection';
import { namesOnStep, writeWithSpend } from '../../writer/step-spend';
import { readCase, readCaseFiles, readCases, recordCaseSection, retireCase } from '../evals/cases';
import { evalCasesFolder, retiredCasesFolder, runFolder, type WorkflowFolders } from '../paths';

export const writeJson = (file: string, value: unknown) => Effect.sync(() => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, undefined, 1));
});
export const readJson = <A>(file: string): Effect.Effect<A> => Effect.sync(() => JSON.parse(fs.readFileSync(file, 'utf8')));

/** The SQLite runner stores artifacts here and charges inference to the active local step. */
export const localHost = {
  readCase, readCaseFiles, readCases, recordCaseSection, retireCase,
  evalCasesFolder, retiredCasesFolder, runFolder, join: path.join, readJson, writeJson,
  exists: (file: string) => Effect.sync(() => fs.existsSync(file)),
  caseNames: (folders: WorkflowFolders) => Effect.sync(() => {
    const retired = retiredCasesFolder(folders);
    return [...fs.readdirSync(evalCasesFolder(folders)), ...(fs.existsSync(retired) ? fs.readdirSync(retired) : [])];
  }),
  writeWithSpend, writeOnSubscription: writeWithSpend, unavailable,
  recordJevSpend: (id: string, model: string, inputTokens: number, outputTokens: number) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => {
    step.usage(id, namesOnStep(step, model), { input_tokens: inputTokens, output_tokens: outputTokens });
  })),
};
