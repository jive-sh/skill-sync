/**
 * THE A/B EXAMPLES: replies and actions Alex objected to (or labelled good), kept in `agentic-collaboration/evals/cases`.
 * Each is replayed under every skill version a run tests: a writer writes the reply or action under that version, and Jev
 * judges it against what the case had to convey and what went wrong (`agentic-collaboration` section 1, Test before
 * installing).
 */
import { Array as EffectArray, Effect, Option, Predicate, Schema } from 'effect';
import { refinement } from 'skill-sync-managed-runtime';
import fs from 'node:fs';
import path from 'node:path';

export const { CasesError, EvalCase, actionJudgePrompt, judgeOf, judgeVersion, replayable, writerPrompt } = refinement.evals;
type EvalCase = refinement.evals.EvalCase;
type CasesError = refinement.evals.CasesError;
type CaseSection = refinement.evals.CaseSection;
type Retirement = refinement.evals.Retirement;

const decodeCase = Schema.decodeUnknownEffect(Schema.fromJsonString(EvalCase));

/** One case file of `folder`, decoded. */
export const readCase = (input: { readonly folder: string; readonly file: string }): Effect.Effect<EvalCase, CasesError> => Effect.gen(function* () {
  const text = yield* Effect.try({ try: () => fs.readFileSync(path.join(input.folder, input.file), 'utf8'), catch: (e) => new CasesError({ reason: `${input.file} could not be read: ${String(e)}` }) });
  return yield* Effect.mapError(decodeCase(text), (e) => new CasesError({ reason: `${input.file} is not a case: ${e.message}` }));
});

/** Every case that can be replayed, with the file that holds it: a reply case with its intended meaning, or an action case with its state. */
export const readCaseFiles = (folder: string): Effect.Effect<ReadonlyArray<{ readonly file: string; readonly evalCase: EvalCase }>, CasesError> => Effect.gen(function* () {
  const files = yield* Effect.try({ try: () => fs.readdirSync(folder).filter((f) => f.endsWith('.json')).sort(), catch: (e) => new CasesError({ reason: `the cases could not be listed: ${String(e)}` }) });
  const out: Array<{ readonly file: string; readonly evalCase: EvalCase }> = [];
  for (const file of files) {
    const evalCase = yield* readCase({ folder, file });
    if (replayable(evalCase)) out.push({ file, evalCase });
  }
  return out;
});

/** Every case that can be replayed: a reply case with its intended meaning, or an action case with its state. */
export const readCases = (folder: string): Effect.Effect<ReadonlyArray<EvalCase>, CasesError> =>
  Effect.map(readCaseFiles(folder), (files) => files.map((f) => f.evalCase));

/**
 * Writes the section that owns a case into its file, keeping every other field as the file has it. Written beside it under
 * a name starting with a dot, which neither `readCases` nor skill-sync reads, then renamed over it, so no reader on this
 * machine or another ever sees half a case.
 */
export const recordCaseSection = (input: { readonly folder: string; readonly file: string; readonly section: CaseSection }): Effect.Effect<void, CasesError> => Effect.try({
  try: () => {
    const file = path.join(input.folder, input.file);
    const next = path.join(input.folder, `.${input.file}.writing`);
    const existing: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Predicate.isObject(existing)) throw new Error(`${input.file} is not a JSON object`);
    fs.writeFileSync(next, JSON.stringify({ ...existing, section: input.section }, undefined, 1));
    fs.renameSync(next, file);
  },
  catch: (e) => new CasesError({ reason: `case ${input.file}'s section could not be recorded: ${e instanceof Error ? e.message : String(e)}` }),
});

/**
 * Moves case `id` from `folder` to `retiredFolder`, under the same file name, with `retired` beside its own fields: a
 * retired case is kept, so what it once required can be read back, and no run reads it. Fails for an id no file holds.
 */
export const retireCase = (input: { readonly folder: string; readonly retiredFolder: string; readonly id: string; readonly retired: Retirement }): Effect.Effect<string, CasesError> => Effect.try({
  try: () => {
    const maybeFile = EffectArray.findFirst(
      fs.readdirSync(input.folder).filter((f) => f.endsWith('.json')),
      (f) => {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(input.folder, f), 'utf8'));
        return Predicate.isObject(parsed) && 'id' in parsed && parsed['id'] === input.id;
      },
    );
    if (Option.isNone(maybeFile)) throw new Error(`no case file holds ${input.id}`);
    const file = maybeFile.value;
    fs.mkdirSync(input.retiredFolder, { recursive: true });
    const existing: unknown = JSON.parse(fs.readFileSync(path.join(input.folder, file), 'utf8'));
    const kept = { ...(Predicate.isObject(existing) ? existing : {}), retired: input.retired };
    fs.writeFileSync(path.join(input.retiredFolder, file), JSON.stringify(kept, undefined, 1));
    fs.rmSync(path.join(input.folder, file));
    return file;
  },
  catch: (e) => new CasesError({ reason: `case ${input.id} could not be retired: ${e instanceof Error ? e.message : String(e)}` }),
});
