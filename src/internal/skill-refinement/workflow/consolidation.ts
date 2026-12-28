/**
 * SKILL CONSOLIDATION: A REVIEW OF EVERY SYNCED SKILL TOGETHER, AND TESTED CHANGES THAT MAKE THEM CLEARER AND SHORTER.
 * Skill refinement changes the skills one feedback item at a time, so nothing there looks at them as a whole: on Alex's
 * Mac every one of its 9 installs to 2026-12-14 grew a skill (405 words in all) and none shrank one. A consolidation is
 * due when none was ever recorded, when the last one on any machine installed a change (its review is re-run on the
 * new text), or when the synced skills changed since it was recorded: so they go round after round, at once, until a
 * review finds nothing it can install, and start again on the next change to a skill.
 *
 *   Pick              takes the consolidation that is due.
 *   Calibrate judge   as in Skill refinement: a judge below its baseline ends the run before any model call.
 *   Review            the generative model reads every synced skill whole, every example file's title, every A/B
 *                     case's gist and the sentences two skills both state, and lists findings of five kinds:
 *                     contradictions between rules, overlap (a rule, example, case or whole skill in more than one
 *                     place, to merge), stale text (an example, case, rule or skill no longer relevant, to delete),
 *                     wordy text and unclear text.
 *   Draft change      for every finding, contradictions first, candidate changes
 *                     (`change.ts`) that resolve it and leave the synced skills shorter; any rule may be deleted or
 *                     merged, since A/B, not a check of kept rules, tests it. A contradiction is resolved
 *                     toward his newer dated words in the skills' history, quoted as the authorization; where his words
 *                     do not settle it, Draft says so and the finding is recorded for him, never decided.
 *   Choose cases      the A/B cases of every section a candidate rewrites.
 *   A/B, Judge        as in Skill refinement, with no case of an item: a candidate that fails a case the current text
 *                     passes never installs; of the rest, the most passes and then the fewest words win.
 *   Install change    the winner, through the same gates again on text that changed since Draft.
 *   Record findings   every finding with what became of it, in the run's folder and, so every machine reads when the
 *                     last consolidation was, in the synced `autonomous-skill-refinement/consolidations/`.
 */
import { refinement } from 'skill-sync-managed-runtime';
import { A_STEP_FAILS, RUN_ENDS, RUN_STARTS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Result, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { jsonIn, Writer } from '../writer/interface';
import { encodeCase, readCases } from '../evals/cases';
import { evalCasesFolder, retiredCasesFolder, runFolder, type WorkflowFolders } from '../paths';
import { sentencesInSeveralSkills, shaOf, SkillFiles, skillsTextSha, totalWords } from '../skills/skill-text';
import {
  Candidate, CANDIDATE_JSON, CHANGE_POWERS, checkCandidate, installCandidate, InstalledChange, installedWords, plainTexts, PREFER_SHORTER, readSkillsNow,
  shasOf, skillsContext,
} from './change';
import { action, activity, onEvent } from '../../workflow-activity';
import { installationEffects, type SkillRefinementDeps, Calibration, Chosen, chooseExamples, Drafted, OWNING_SKILL, Ranked, Replies, type defineSkillRefinement } from './skill-refinement';
import { writeWithSpend } from '../../writer/step-spend';

export const CONSOLIDATION = 'Skill consolidation';
export const CONSOLIDATION_DESCRIPTION = 'Reviews every synced skill together, and installs tested changes that make them clearer and shorter.';
/** Findings one review lists at most, so its reply fits the model's output; the next review lists the rest. */
const MOST_FINDINGS = 30;
/** Words of the touched skills' history a Draft reads for his dated words, newest kept. */
const HISTORY_WORDS = 15_000;

/** One thing the review found. `quotes` are exact text from the skills, examples or cases it is about. */
export const Finding = Schema.Struct({
  kind: Schema.Literals(['contradiction', 'overlap', 'stale', 'wordy', 'unclear']),
  skills: Schema.Array(Schema.String),
  what: Schema.String,
  quotes: Schema.Array(Schema.String),
});
export type Finding = typeof Finding.Type;
/** The order findings are taken in: a contradiction makes agents fail whichever rule they break, so it goes first. */
const KIND_ORDER: ReadonlyArray<Finding['kind']> = ['contradiction', 'overlap', 'stale', 'wordy', 'unclear'];

const Reviewed = Schema.Struct({ findings: Schema.Array(Finding), wordsBefore: Schema.Finite, file: Schema.String, costUsd: Schema.Finite });
const DraftedFinding = Schema.Struct({ ...Drafted.fields, forAlex: Schema.optionalKey(Schema.String) });
type DraftedFinding = typeof DraftedFinding.Type;
/** What Draft change reads of the writer's answer. */
const FindingDraft = Schema.Struct({ candidates: Schema.Array(Candidate), history: Schema.String, for_alex: Schema.optionalKey(Schema.NullOr(Schema.String)) });
/** What became of a finding: installed, left for Alex, or tried with no change installed ('not reached' is in records of runs before 0.23.0). */
export const FindingOutcome = Schema.Struct({
  finding: Finding,
  status: Schema.Literals(['installed', 'for Alex', 'not installed', 'not reached']),
  why: Schema.String,
});
const Recorded = Schema.Struct({ file: Schema.String, synced: Schema.String, wordsBefore: Schema.Finite, wordsAfter: Schema.Finite, findings: Schema.Array(FindingOutcome) });
/** The last consolidation recorded on any machine, as `consolidationDue` reads it. `skillsSha` is absent from records before 0.23.0. */
export interface LastConsolidation { readonly at: number; readonly installed: number; readonly skillsSha: string | undefined }
export const ConsolidationOutcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean });

/** Where every machine's consolidation records are: synced with the skill that owns this process. */
export const consolidationsFolder = (folders: WorkflowFolders) => path.join(folders.skills, OWNING_SKILL, 'consolidations');

/**
 * THE CONSOLIDATION DUE NOW, by its item id, or none: when no consolidation was ever recorded (`last` null), when the last
 * one installed a change, or when the synced skills' text (`skillsSha`) differs from what it left. Its id names the
 * consolidation it follows, so it stays the same until one is recorded. Pure.
 */
export const consolidationDue = (input: { readonly last: LastConsolidation | null; readonly skillsSha: string }): string | null => {
  if (input.last === null) return 'consolidation-after-none';
  const due = input.last.installed > 0 || input.last.skillsSha !== input.skillsSha;
  return due ? `consolidation-after-${new Date(input.last.at).toISOString().replace(/[:.]/g, '-')}` : null;
};

/** The last consolidation recorded on any machine, or null for none. */
const lastConsolidation = (folders: WorkflowFolders): LastConsolidation | null => {
  const dir = consolidationsFolder(folders);
  if (!fs.existsSync(dir)) return null;
  const records = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    const value = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { readonly at?: string; readonly skillsSha?: string; readonly findings?: ReadonlyArray<{ readonly status?: string }> };
    const at = Date.parse(value.at ?? '');
    return { at: Number.isNaN(at) ? 0 : at, installed: (value.findings ?? []).filter((f) => f.status === 'installed').length, skillsSha: value.skillsSha };
  });
  return records.length === 0 ? null : records.reduce((latest, r) => (r.at > latest.at ? r : latest));
};

/** The review's prompt: every skill whole, every example's title, every case's gist, and what two skills both state. Pure. */
export const reviewPrompt = (input: {
  readonly skills: string;
  readonly examples: ReadonlyArray<{ readonly skill: string; readonly name: string; readonly title: string }>;
  readonly cases: ReadonlyArray<{ readonly id: string; readonly gist: string }>;
  readonly repeated: ReadonlyArray<{ readonly sentence: string; readonly skills: ReadonlyArray<string> }>;
}): string => [
  input.skills,
  `Every example file, by skill, name and title:\n${input.examples.map((e) => `${e.skill}/examples/${e.name}: ${e.title}`).join('\n')}`,
  `Every A/B case, by id, with his reaction:\n${input.cases.map((c) => `${c.id}: ${c.gist}`).join('\n')}`,
  input.repeated.length === 0 ? '' : `Sentences two skills or more both state, word for word:\n${input.repeated.map((r) => `- ${r.skills.join(', ')}: ${r.sentence}`).join('\n')}`,
  'Review these skills together, as one body of rules every agent working for Alex loads, and list what makes them longer or harder to follow than they need to be. Five kinds of finding:'
    + ' "contradiction": two rules that require opposite things;'
    + ' "overlap": one rule, example or A/B case stated or kept in more than one place, to merge into one: two example files or two cases about the same behavior, and two skills whose rules cover the same ground, which should be one skill;'
    + ' "stale": text to delete because it no longer applies: an example file or A/B case about a tool, process, package or incident the skills no longer rely on, or one that teaches nothing its rule does not already say; a rule about something no longer used; a whole skill no agent needs any more;'
    + ' "wordy": text that states its rule in more words than it needs;'
    + ' "unclear": text an agent could read two ways, or could not act on.'
    + ` Most valuable first, at most ${MOST_FINDINGS}. For each give "skills" (every skill it touches), "what" (the problem in one sentence) and "quotes" (the exact text it is about, copied from the skills, or an example file's or case's name).`,
  'Return only JSON: {"findings": [{"kind": "overlap", "skills": ["..."], "what": "...", "quotes": ["..."]}]}',
].filter(Boolean).join('\n\n');

/** Draft's prompt for one finding. `history` is his dated words for the skills it touches, from their `history.md`. Pure. */
export const consolidationDraftPrompt = (input: { readonly finding: Finding; readonly skills: string; readonly history: string; readonly extra: string }): string => [
  `A finding of the review of every synced skill together (${input.finding.kind}), in the skills ${input.finding.skills.join(', ')}: ${input.finding.what}\nThe text it is about:\n${input.finding.quotes.map((q) => `- ${q}`).join('\n')}`,
  input.skills,
  input.extra,
  input.history === '' ? '' : `Alex's dated words for these skills, from their history.md, newest last:\n${input.history}`,
  `Write 2 different candidate changes that resolve the finding, each a change to the synced skills. ${CHANGE_POWERS} ${PREFER_SHORTER}`
    + ' Each must leave the synced skills shorter overall, in words, with no file more than the skills it creates; one that does not is refused.'
    + ' Shrinking the skills is the point: a candidate may delete or merge rules, whole skills, example files and A/B cases, with no rule kept only because no other skill states it. It installs only if it fails no A/B case the current text passes.',
  input.finding.kind === 'contradiction'
    ? 'Resolve the contradiction toward his newer words: keep the rule his later dated words ask for, and copy those exact words into authorization_quotes. Where his words above do not settle which rule stands, write no candidate and say why in "for_alex": he decides, not you.'
    : 'Where his words above directly contradict a requirement you replace, copy them into authorization_quotes; otherwise leave it empty.',
  `Also write the history entry for the skill the finding is first about (a "## " heading naming the change, the date, and why). Return only JSON: {"candidates": [${CANDIDATE_JSON}], "history": "...", "for_alex": null}`,
].filter(Boolean).join('\n\n');

/** The newest `HISTORY_WORDS` words of the touched skills' history files, each under its skill's name. */
const historyOf = (input: { readonly root: string; readonly skills: ReadonlyArray<string> }): string => {
  const each = Math.floor(HISTORY_WORDS / Math.max(1, input.skills.length));
  return input.skills.flatMap((skill) => {
    const file = path.join(input.root, skill, 'history.md');
    if (!fs.existsSync(file)) return [];
    const all = fs.readFileSync(file, 'utf8').split(/(?<=\s)/);
    return [`# History of ${skill}\n${all.slice(Math.max(0, all.length - each)).join('')}`];
  }).join('\n\n');
};

export interface ConsolidationDeps {
  readonly platform: WorkflowPlatform<never>;
  readonly folders: WorkflowFolders;
  readonly configFingerprint: () => string;
  readonly models: SkillRefinementDeps['models'];
  readonly parts: ReturnType<typeof defineSkillRefinement>['parts'];
  /** Draft's system prompt, with the rules for changing skills (`draftSystem`). */
  readonly system: (howToChange: string) => string;
}

const writeJson = (file: string, value: unknown) => Effect.sync(() => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 1)); });
const readJson = <A>(file: string) => Effect.sync(() => JSON.parse(fs.readFileSync(file, 'utf8')) as A);

export const defineSkillConsolidation = (deps: ConsolidationDeps) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const at = import.meta.path;
  const { parts } = deps;

  const PICK = defineStep({ name: 'Pick consolidation', runs: 'deterministic', at, description: 'Takes the consolidation that is due.', success: Schema.Option(Schema.String), subject: (o) => Option.getOrNull(o), picked: Option.isSome });
  const CALIBRATE = defineStep({ name: 'Calibrate judges', runs: 'agentic', shared: true, at, description: 'As in Skill refinement: a judge below its baseline is not used.', success: Calibration, reason: (c) => parts.calibrationLine(c) });
  const REVIEW = defineStep({ name: 'Review', runs: 'agentic', at, description: 'The generative model reviews every synced skill together, with every example\'s title and case\'s gist, and lists contradictions, overlap to merge, stale text to delete, and wordy and unclear text.', success: Reviewed, reason: (r) => `${r.findings.length} findings: ${KIND_ORDER.map((k) => `${r.findings.filter((f) => f.kind === k).length} ${k}`).join(', ')}` });
  const DRAFT = defineStep({ name: 'Draft change', runs: 'agentic', at, description: 'The generative model drafts candidate changes that resolve one finding and leave the skills shorter, or leaves a contradiction his words do not settle for him.', success: DraftedFinding, reason: (d) => d.forAlex !== undefined ? `for Alex: ${d.forAlex}` : `${d.candidates.filter((c) => c.applies).length} of ${d.candidates.length} candidates apply` });
  const CHOOSE = defineStep({ name: 'Choose cases', runs: 'agentic', model: deps.models.jev, at, description: 'The A/B cases of every section a candidate rewrites.', success: Chosen, reason: (c) => `${c.cases.length} of ${c.considered} cases` });
  const AB = defineStep({ name: 'Compare', runs: 'agentic', at, description: 'The generative model writes each chosen case under the current text and each candidate.', success: Replies, reason: (r) => `${r.replies} replies, $${r.costUsd.toFixed(2)}` });
  const JUDGE = defineStep({ name: 'Judge change', runs: 'agentic', at, description: 'Each reply is judged by its case kind\'s judge; a candidate failing a case the current text passes never wins, and the shortest of equals does.', success: Ranked, reason: (r) => r.why });
  const INSTALL = defineStep({ name: 'Install change', runs: 'agentic', model: deps.models.jev, at, description: 'Writes the winner to the synced skills, through the same gates again on text that changed since Draft.', success: InstalledChange, writes: [], reason: (i) => installedWords(i) });
  const RECORD = defineStep({ name: 'Record findings', runs: 'deterministic', at, description: 'Records every finding and what became of it, here and in the synced consolidations folder.', success: Recorded, writes: [], reason: (r) => `${r.findings.filter((f) => f.status === 'installed').length} installed, ${r.findings.filter((f) => f.status === 'for Alex').length} for Alex; ${r.wordsBefore} to ${r.wordsAfter} words` });

  const due = () => consolidationDue({ last: lastConsolidation(deps.folders), skillsSha: skillsTextSha(deps.folders.skills) });

  const review = (run: string) => Effect.gen(function* () {
    const files = yield* SkillFiles;
    const writer = yield* Writer;
    const now = yield* readSkillsNow();
    const examples: Array<{ readonly skill: string; readonly name: string; readonly title: string }> = [];
    for (const [skill, names] of now.examples) {
      for (const name of names) examples.push({ skill, name, title: (yield* files.exampleText({ skill, name })).split('\n').find((l) => l.trim() !== '')?.replace(/^#+\s*/, '').slice(0, 160) ?? '' });
    }
    const cases = (yield* readCases(evalCasesFolder(deps.folders))).map((c) => ({ id: c.id, gist: `${c.his_reaction.replace(/\s+/g, ' ').slice(0, 160)}${Option.match(c.section, { onNone: () => '', onSome: ({ label }) => ` (${label})` })}` }));
    const howToChange = (yield* files.skillText(OWNING_SKILL)).text;
    const written = yield* writeWithSpend(writer, 'review', {
      system: deps.system(howToChange),
      prompt: reviewPrompt({ skills: skillsContext({ now, first: [] }), examples, cases, repeated: sentencesInSeveralSkills(plainTexts(now)) }),
    });
    const decoded = yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ findings: Schema.Array(Finding) })))(jsonIn(written.text)), (e) => `the review was not the JSON asked for: ${e.message}`);
    const findings = [...decoded.findings].filter((f) => f.skills.some((s) => now.texts.has(s))).sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)).slice(0, MOST_FINDINGS);
    const file = path.join(runFolder(deps.folders, run), 'review.json');
    yield* writeJson(file, { findings, raw: written.text });
    return { findings, wordsBefore: totalWords(plainTexts(now)), file, costUsd: written.spend.costUsd };
  });

  const draft = (input: { readonly run: string; readonly n: number; readonly finding: Finding }) => Effect.gen(function* () {
    const files = yield* SkillFiles;
    const writer = yield* Writer;
    const now = yield* readSkillsNow();
    const primary = input.finding.skills.find((s) => now.texts.has(s))!;
    const quoted = input.finding.quotes.join('\n');
    // The example files and cases the finding names, whole, so a merge of them can be written.
    const extraExamples: string[] = [];
    for (const [skill, names] of now.examples) for (const name of names) if (quoted.includes(name) || input.finding.what.includes(name)) extraExamples.push(`Example ${skill}/examples/${name}:\n${yield* files.exampleText({ skill, name })}`);
    const extraCases = (yield* readCases(evalCasesFolder(deps.folders))).filter((c) => new RegExp(`\\b${c.id}\\b`).test(`${quoted}\n${input.finding.what}`)).map((c) => `Case ${c.id}:\n${JSON.stringify(encodeCase(c), null, 1)}`);
    const history = historyOf({ root: deps.folders.skills, skills: input.finding.skills.filter((s) => now.texts.has(s)) });
    const howToChange = (yield* files.skillText(OWNING_SKILL)).text;
    const written = yield* writeWithSpend(writer, `draft finding ${input.n}`, {
      system: deps.system(howToChange),
      prompt: consolidationDraftPrompt({ finding: input.finding, skills: skillsContext({ now, first: input.finding.skills }), history, extra: [...extraExamples, ...extraCases].join('\n\n') }),
    });
    const reply = yield* Effect.mapError(
      Schema.decodeUnknownEffect(Schema.fromJsonString(FindingDraft))(jsonIn(written.text)),
      (e) => `the draft for finding ${input.n} was not the JSON asked for: ${e.message}`,
    );
    const file = path.join(runFolder(deps.folders, input.run), `draft-finding-${input.n}.json`);
    const on = shasOf(now);
    const base = { skill: primary, draftedOn: now.texts.get(primary)!.sha, on, file, costUsd: written.spend.costUsd };
    const replied = Schema.encodeSync(FindingDraft)(reply);
    const drafted = { ...base, on: Option.some(on) };
    if (typeof reply.for_alex === 'string' && reply.for_alex.trim() !== '') {
      yield* writeJson(file, { ...replied, ...base, history: reply.history, raw: written.text, checks: [] });
      return { ...drafted, candidates: [], forAlex: reply.for_alex } satisfies DraftedFinding;
    }
    const candidates = yield* Effect.forEach(reply.candidates, (candidate) => Effect.map(
      checkCandidate({ now, primary, itemText: history, candidate, casesFolder: evalCasesFolder(deps.folders), mustShrink: true, mayDeleteRules: true }),
      (checked) => ({ summary: candidate.summary, ...checked }),
    ));
    yield* writeJson(file, { ...replied, ...base, raw: written.text, history: reply.history, historyRead: history, checks: Schema.encodeSync(Drafted.fields.candidates)(candidates) });
    return { ...drafted, candidates } satisfies DraftedFinding;
  });

  const install = (input: { readonly item: string; readonly drafted: DraftedFinding; readonly winner: number }) => Effect.gen(function* () {
    const reply = Schema.decodeUnknownSync(Schema.Struct({ ...FindingDraft.fields, historyRead: Schema.String }))(yield* readJson<unknown>(input.drafted.file));
    const winner = reply.candidates[input.winner - 1]!;
    const deletesPrimary = Option.exists(winner.deleted_skills, (deleted) => deleted.includes(input.drafted.skill));
    const installed = yield* installCandidate({
      primary: input.drafted.skill, historySkill: deletesPrimary ? OWNING_SKILL : input.drafted.skill,
      draftedOn: Option.getOrElse(input.drafted.on, () => ({})), candidate: winner,
      authorizations: Option.getOrElse(input.drafted.candidates[input.winner - 1]!.authorizations, () => []),
      maybeCheckpoint: Option.none(), maybeExample: Option.none(), maybeEvalCase: Option.none(),
      itemText: reply.historyRead, mustShrink: true, mayDeleteRules: true, history: reply.history,
      cases: { folder: evalCasesFolder(deps.folders), retiredFolder: retiredCasesFolder(deps.folders), by: input.item },
    });
    return installed.record;
  });

  const record = (input: { readonly item: string; readonly run: string; readonly wordsBefore: number; readonly findings: ReadonlyArray<typeof FindingOutcome.Type> }) => Effect.gen(function* () {
    const now = yield* readSkillsNow();
    const wordsAfter = totalWords(plainTexts(now));
    const at = new Date().toISOString();
    const value = { item: input.item, run: input.run, at, wordsBefore: input.wordsBefore, wordsAfter, skillsSha: skillsTextSha(deps.folders.skills), findings: input.findings };
    const file = path.join(runFolder(deps.folders, input.run), 'findings.json');
    const synced = path.join(consolidationsFolder(deps.folders), `${input.item}.json`);
    yield* writeJson(file, value);
    yield* writeJson(synced, value);
    return { file, synced, wordsBefore: input.wordsBefore, wordsAfter, findings: input.findings };
  });

  /** One finding through Draft, the cases, A/B, Judge and Install: what became of it. */
  const resolve = (input: { readonly item: string; readonly run: string; readonly n: number; readonly finding: Finding }) => Effect.gen(function* () {
    const call = { call: input.n };
    const drafted: DraftedFinding = yield* DRAFT.run(draft(input), call);
    if (drafted.forAlex !== undefined) return { status: 'for Alex' as const, why: drafted.forAlex };
    const applying = drafted.candidates.flatMap((c, i) => (c.applies ? [{ version: i + 1, check: c }] : []));
    if (applying.length === 0) return { status: 'not installed' as const, why: `no candidate applies: ${drafted.candidates.map((c) => c.why).join('; ')}` };
    const chosen: Chosen = yield* CHOOSE.run(chooseExamples({ sections: [...new Set(applying.flatMap((a) => Option.getOrElse(a.check.sections, () => [])))], casesFolder: evalCasesFolder(deps.folders) }), call);
    const wordsAfter = new Map(applying.map((a) => [a.version, Option.match(a.check.words, { onNone: () => Number.POSITIVE_INFINITY, onSome: ({ after }) => after })] as const));
    // No case is owned by a section it rewrites: nothing can fail, and its gates (`checkCandidate`) are the test. The shortest installs.
    const winner = chosen.cases.length === 0
      ? [...applying].sort((a, b) => wordsAfter.get(a.version)! - wordsAfter.get(b.version)!)[0]!.version
      : Option.getOrNull((yield* JUDGE.run(parts.judge({ run: input.run, replies: yield* AB.run(parts.ab({ run: input.run, drafted, cases: chosen.cases, maybeOwnCase: Option.none(), round: input.n, maybePrevious: Option.none() }), call), round: input.n, maybeCurrentTextVerdicts: Option.none(), wordsAfter }), call)).winner);
    if (winner === null) return { status: 'not installed' as const, why: 'no candidate passes every case the current text passes' };
    const installed = yield* INSTALL.run(install({ item: input.item, drafted, winner }), call);
    return { status: 'installed' as const, why: `${drafted.candidates[winner - 1]!.summary}: ${installedWords(installed)}${chosen.cases.length === 0 ? '; no A/B case covers the sections it changes' : ''}` };
  });

  const workflow = defineWorkflow<typeof ConsolidationOutcome.Type>({
    at, item: 'consolidation', finishedWord: 'recorded',
    model: deps.models.writer,
    description: CONSOLIDATION_DESCRIPTION,
    steps: () => [
      activity({ step: PICK, inputs: [onEvent('synced skills', 'initial review', 'text changed', 'previous review installed changes')], question: 'Is a review due?' }),
      activity({ step: CALIBRATE, routing: deps.models, modelGroup: refinement.steps.CALIBRATE.modelGroup, question: 'Are the judges calibrated?' }),
      activity({ step: REVIEW, routing: deps.models, modelGroup: refinement.steps.DRAFT.modelGroup, question: 'Is there a finding to resolve?' }),
      activity({ step: DRAFT, routing: deps.models, modelGroup: refinement.steps.DRAFT.modelGroup, question: 'Can a change be tested?' }),
      activity({ step: CHOOSE, routing: deps.models, modelGroup: refinement.steps.CHOOSE.modelGroup, question: 'Are there cases to compare?', effects: [action('evaluation case', 'assign section')] }),
      activity({ step: AB, routing: deps.models, modelGroup: refinement.steps.AB.modelGroup }),
      activity({ step: JUDGE, routing: deps.models, modelGroup: refinement.steps.JUDGE.modelGroup, question: 'Did a change win?' }),
      activity({ step: INSTALL, routing: deps.models, modelGroup: refinement.steps.INSTALL.modelGroup, question: 'Are there more findings?', effects: installationEffects }),
      activity({ step: RECORD, effects: [action('synced consolidation', 'record findings')] }),
    ],
    picksQueueHead: true,
    pending: () => Effect.sync(() => {
      const item = due();
      return { lines: item === null ? [] : [{ label: 'consolidations due', items: [item] }], waits: [] };
    }),
    // A consolidation that failed runs again once a skill, the workflow's code or its judge changes.
    taskInputs: () => Effect.sync(() => {
      const item = due();
      const code = deps.platform.steps.versionOf(CONSOLIDATION).version;
      return new Map(item === null ? [] : [[item, { fingerprint: shaOf(`${skillsTextSha(deps.folders.skills)}\n${deps.configFingerprint()}\ncode ${code}`) }]]);
    }),
    outcomes: (o) => (o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: o.finished }]),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'each run' },
      { from: PICK.name, to: CALIBRATE.name, when: 'a consolidation is due' },
      { from: PICK.name, to: RUN_ENDS, when: 'the run is past its run limit' },
      { from: CALIBRATE.name, to: REVIEW.name, when: 'the judges are calibrated' },
      { from: CALIBRATE.name, to: RUN_ENDS, when: 'a judge is below its baseline' },
      { from: REVIEW.name, to: DRAFT.name, when: 'a finding to resolve' },
      { from: REVIEW.name, to: RECORD.name, when: 'no finding' },
      { from: DRAFT.name, to: CHOOSE.name, when: 'a candidate applies' },
      { from: DRAFT.name, to: DRAFT.name, when: 'no candidate applies, or the finding is left for Alex: the next finding' },
      { from: DRAFT.name, to: RECORD.name, when: 'no candidate applies, or the finding is left for Alex, and no finding is left this run' },
      { from: CHOOSE.name, to: AB.name, when: 'a case is owned by a section a candidate rewrites' },
      { from: CHOOSE.name, to: INSTALL.name, when: 'no case is: the shortest candidate installs' },
      { from: AB.name, to: JUDGE.name, when: 'always' },
      { from: JUDGE.name, to: INSTALL.name, when: 'a candidate wins' },
      { from: JUDGE.name, to: DRAFT.name, when: 'no candidate wins: the next finding' },
      { from: JUDGE.name, to: RECORD.name, when: 'no candidate wins, and no finding is left this run' },
      { from: INSTALL.name, to: DRAFT.name, when: 'the next finding' },
      { from: INSTALL.name, to: RECORD.name, when: 'no finding is left this run' },
      { from: RECORD.name, to: RUN_ENDS, when: 'always' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })(CONSOLIDATION, {
    payload: { run: Schema.String },
    idempotencyKey: ({ run }) => run,
    success: ConsolidationOutcome,
    error: Schema.String,
  });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(Effect.map(queueNow({ workflow: CONSOLIDATION, run }), (queue) => Option.fromNullishOr(queue[0]?.ref.item)));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing picked', finished: false };
    const item = picked.value;
    const calibration = yield* CALIBRATE.run(parts.calibrate());
    if (!calibration.usable) return { item, outcome: `the judge is not calibrated: ${parts.calibrationLine(calibration)}`, finished: false };
    const reviewed = yield* REVIEW.run(review(run));
    const outcomes: Array<typeof FindingOutcome.Type> = [];
    for (const [i, finding] of reviewed.findings.entries()) {
      // One finding's failure is recorded and the next is tried; an outside service failing ends the run, as no try.
      const resolved = yield* Effect.result(resolve({ item, run, n: i + 1, finding }));
      if (Result.isFailure(resolved)) {
        const failure: unknown = resolved.failure;
        if (typeof failure === 'object' && failure !== null && (failure as { readonly _tag?: unknown })._tag === 'OutsideServiceUnavailable') return yield* Effect.fail(failure as never);
        outcomes.push({ finding, status: 'not installed', why: `it failed: ${typeof failure === 'string' ? failure : String((failure as { readonly reason?: unknown })?.reason ?? failure)}` });
      } else outcomes.push({ finding, ...resolved.success });
    }
    const recorded = yield* RECORD.run(record({ item, run, wordsBefore: reviewed.wordsBefore, findings: outcomes }));
    const installed = outcomes.filter((o) => o.status === 'installed').length;
    const forAlex = outcomes.filter((o) => o.status === 'for Alex').length;
    return { item, outcome: `${reviewed.findings.length} findings, ${installed} installed, ${forAlex} for Alex: synced skills ${recorded.wordsBefore} to ${recorded.wordsAfter} words`, finished: true };
  }));

  return { workflow, layer, due, steps: { PICK, CALIBRATE, REVIEW, DRAFT, CHOOSE, AB, JUDGE, INSTALL, RECORD } };
};
