/**
 * SKILL REFINEMENT: ONE RUN PER FEEDBACK ITEM, EACH STEP A FRESH, SMALL CALL.
 *
 *   Pick              takes the head of the intake's queue.
 *   Calibrate judge   Jev, the judge of reply cases, grades the original replies Alex objected to (and the one he called
 *                     good) once per judge version; agreeing with him less often than the Opus judge did ends the run here.
 *   Classify          Jev names the skill section the item is about, and whether it is new, a repeat or a correction;
 *                     a section that points to another skill's section for the rule is asked again with those sections.
 *   Draft             the generative model reads every synced skill (whole while they fit its budget, that skill first,
 *                     with its line budget where it states a cap), their example names, its rules for changing skills and
 *                     the item, and writes candidate changes, the item's example and its A/B case. A candidate may edit
 *                     any synced skill, create or delete one, and write, merge or delete example files (`change.ts`). It
 *                     applies when its edits do, nothing it deletes is still named, and every sentence it takes out that
 *                     no synced skill holds after it is still required by its new text, or explicitly superseded or
 *                     asked to be removed in the item.
 *   Choose examples   each A/B case records the section that owns its failure (Classify's, for a case a run wrote); the
 *                     changed sections' cases (the item's section, and each one a candidate rewrites), and the item's own,
 *                     are tested. Jev places only a case with no section
 *                     recorded, or whose section is gone, and the answer is written into the case file.
 *   Retire cases      Jev answers, for each chosen case, whether the item's own words contradict what the case expects; a
 *                     case they do is moved to the retired cases with the item, its date and his words, and is not tested.
 *   A/B               for each chosen case, the generative model writes the reply under the current text and under
 *                     each candidate, two samples each.
 *   Judge             each reply goes to its case kind's judge: an action case to the Opus judge, a reply case to Jev;
 *                     candidates are ranked by their passes. A candidate that passes one reply fewer of a case than the
 *                     current text gets more replies of that case, and the current text as many, before it counts as worse.
 *   Install           the best candidate that fails no case the current text passes, the shortest of equals, is written
 *                     to the synced skills, rebased on any edit made to them since Draft, then skill-sync's synced list
 *                     must show each skill it wrote edited after the install.
 *
 * With no winner (or no candidate that applies), Draft writes new candidates once more in the same run, reading why each
 * reply failed, against the same case; the current text's replies and verdicts are reused, so only the new candidates
 * are written and judged. Run on 23 past runs (2026-11-19), every run with no winner failed the item's own case under
 * the current text and both candidates alike, most often for a part another rule of the skill requires (a quote of his
 * message, a Blocked on you line), which a change to the one rule the item names cannot fix: those reasons reached Draft
 * only as a note for a next run, and an item whose inputs are unchanged gets none.
 *
 * The content rules (what a good change is) live in the `autonomous-skill-refinement` skill around this code; Draft
 * reads them from it each run. Jev classifies and judges; only Draft and A/B, which must write text, call a generative model,
 * except where TypeSafe cannot answer Jev's questions and a writer answers them instead (`jev/writer.ts`).
 */
import { AgentStep, RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Option, Result, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { Jev } from '../jev/interface';
import { jsonIn, Writer, type IWriter, type WriterBackend, type WriterSpend, type Written } from '../writer/interface';
import { spendsOnFailure, unavailable, type WriterSelection } from '../../writer/selection';
import { lineBudgetOf, pointedSections, shaOf, SkillFiles, type SkillSection } from '../skills/skill-text';
import { actionJudgePrompt, actionJudgeRetryPrompt, actionPasses, ActionVerdict, type CaseSection, caseSummary, EvalCase, judgeOf, judgeQuestions, judgeState, judgeVersion, nextCaseFile, readCase, readCaseFiles, readCases, recordCaseSection, REPLY_CRITERIA, retireCase, verdictOf, writerPrompt, writerSystem } from '../evals/cases';
import {
  Candidate, CANDIDATE_JSON, CHANGE_POWERS, changeOf, Checked, checkCandidate, installCandidate, InstalledChange, installedWords, namesOnStep, PREFER_SHORTER, readSkillsNow,
  recordJevSpend, RejectedRule, rejectedRules, shasOf, skillsContext, systemKey, versionSkills, type SkillsNow,
} from './change';
import type { Intake } from '../feedback/intake';
import { evalCasesFolder, retiredCasesFolder, runFolder, type WorkflowFolders } from '../paths';
import { canRetryWithAlternate, retryAt, retryInput, writerHeldUntil, type Outcome as NotedOutcome } from './retry';

export const WORKFLOW = 'Skill refinement';
/** What the workflow does, in a line: its definition's description and the dashboard's top level. */
export const WORKFLOW_DESCRIPTION = 'Turns each feedback item into a tested change to the synced skills.';
/** The skill that owns this process: Draft reads its rules for a good change on each run. */
export const OWNING_SKILL = 'autonomous-skill-refinement';
/** Replies written per case and version: one varies too much to decide on (`evals/README.md`). */
export const SAMPLES = 2;
/**
 * Replies written of a case beyond its first `SAMPLES`, under the current text and under a candidate that passes one fewer
 * of them, before Judge decides whether the candidate is worse on that case (`rank`). Two replies decide too little: over
 * the 83 rounds judged on 2026-12-14, the judge split the current text's own two replies 1-1 on 186 of 1,316 cases, and
 * 197 of the 225 cases a candidate lost, it lost by one reply.
 */
export const MORE_SAMPLES = 4;
/**
 * A candidate is worse on a case it was given more replies of when chance alone gives the current text a lead that size
 * less often than this, with both texts passing equally often: Fisher's exact test, one-sided, as a win's outcome states.
 */
export const REGRESSION_CHANCE = 0.1;
/** Candidate edits drafted per item. */
export const CANDIDATES = 2;
/** Draft's tries per run: the first, and one more that reads why the first one's replies failed. */
export const DRAFT_ROUNDS = 2;
/** Writer calls at once. */
const WRITERS_AT_ONCE = 4;

export interface SkillRefinementDeps {
  readonly platform: WorkflowPlatform<never>;
  readonly intake: Intake;
  readonly folders: WorkflowFolders;
  /** The Opus judge's grades of the original replies (`evals/opus-judge-original.json`), the bar a new judge must meet. */
  readonly opusJudgeGrades: ReadonlyArray<{ readonly case: string; readonly pass: boolean }>;
  /** The evals' original action-judge prompt's grades of the action originals (`evals/opus-action-judge-original.json`). */
  readonly opusActionJudgeGrades: ReadonlyArray<{ readonly case: string; readonly pass: boolean }>;
  /** What decides a task's inputs beyond its own text: the judge's and writer's versions, and whether Jev is reachable. */
  readonly configFingerprint: () => string;
  /** The time now, unix seconds: when a failed item's retry time has passed (`retry.ts`). */
  readonly now: () => number;
  readonly writers?: WriterSelection | undefined;
  /** The models the agent steps run on, as the platform records them: Jev for the steps only Jev answers, the writer for the rest. */
  readonly models: { readonly jev: string; readonly writer: string };
}

const Classified = Schema.Struct({ skill: Schema.String, section: Schema.String, sectionConfidence: Schema.Finite, kind: Schema.String, kindConfidence: Schema.Finite, jevModel: Schema.String });
/**
 * A round of Draft: the skill it is for, that skill's hash and every synced skill's (`on`, from 0.21.0) when it read them,
 * its file, and each candidate's check.
 */
export const Drafted = Schema.Struct({
  skill: Schema.String, draftedOn: Schema.String, on: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)), file: Schema.String,
  candidates: Schema.Array(Schema.Struct({ summary: Schema.String, ...Checked.fields })),
  costUsd: Schema.Finite,
});
export type Drafted = typeof Drafted.Type;
/** The cases chosen, of how many, and how many of those Jev placed in this run (none recorded before 0.20.0). */
export const Chosen = Schema.Struct({ cases: Schema.Array(Schema.String), considered: Schema.Finite, placed: Schema.optionalKey(Schema.Finite), sections: Schema.optionalKey(Schema.Array(Schema.String)) });
export type Chosen = typeof Chosen.Type;
const Retired = Schema.Struct({
  retired: Schema.Array(Schema.Struct({ case: Schema.String, file: Schema.String, contradicts: Schema.Finite })),
  kept: Schema.Array(Schema.String),
  quote: Schema.String,
});
export const Calibration = Schema.Struct({
  fingerprint: Schema.String, agreed: Schema.Finite, graded: Schema.Finite, opusAgreed: Schema.Finite, opusGraded: Schema.Finite,
  actionAgreed: Schema.Finite, actionGraded: Schema.Finite, actionBaselineAgreed: Schema.Finite, actionBaselineGraded: Schema.Finite,
  usable: Schema.Boolean, file: Schema.String,
});
/** A round's A/B replies: `currentKey` names what the current text's writer read, so a later round reuses them only for the same. */
export const Replies = Schema.Struct({ file: Schema.String, replies: Schema.Finite, costUsd: Schema.Finite, writer: Schema.optionalKey(Schema.String), reused: Schema.optionalKey(Schema.Boolean), currentKey: Schema.optionalKey(Schema.String) });
export type Replies = typeof Replies.Type;
/** What A/B writes replies for: the round's candidates, its chosen cases and the item's own, and an earlier round's replies to reuse. */
export interface AbInput {
  readonly run: string; readonly drafted: Drafted; readonly cases: ReadonlyArray<string>; readonly ownCase: EvalCase | null; readonly round: number;
  readonly previous: { readonly replies: string; readonly currentKey: string; readonly writer?: string | undefined } | null;
}
/** Replies still to write of one case under one version (0 for the current text): samples `from` up to, not including, `to`. */
export interface MoreReplies { readonly caseId: string; readonly version: number; readonly from: number; readonly to: number }
export const Ranked = Schema.Struct({
  file: Schema.String,
  versions: Schema.Array(Schema.Struct({
    version: Schema.String, passes: Schema.Finite, of: Schema.Finite, score: Schema.Finite, losesTo: Schema.Array(Schema.String),
    /** The cases it passes one reply fewer of than the current text, with no more replies of them written yet (none before 0.24.0). */
    undecided: Schema.optionalKey(Schema.Array(Schema.String)),
  })),
  winner: Schema.NullOr(Schema.Finite),
  why: Schema.String,
});
/**
 * The outcome 0.10.4 to 0.14.0 noted, blocking the item's task, when the current skill failed the item's own case. Every
 * feedback item is one the current skill fails, so from 2026-12-02 to 2026-12-05 it held nearly all of them and none
 * installed. No run notes it now; a task still blocked on it is requeued at once (`retryFallsDue`).
 */
const HELD_BASELINE = "A/B held: the current skill did not pass the item's own case";
export const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean });
export type Outcome = typeof Outcome.Type;

/** What Draft writes for one item, as the model returns it. */
const DraftReply = Schema.Struct({
  candidates: Schema.Array(Candidate),
  history: Schema.String,
  example: Schema.Struct({ name: Schema.String, text: Schema.String }),
  eval_case: Schema.Struct({ his_question: Schema.String, original_reply: Schema.String, his_reaction: Schema.String, state_before: Schema.Array(Schema.String), wanted: Schema.String, went_wrong: Schema.String }),
});
type DraftReply = typeof DraftReply.Type;
/** What a later round of Draft writes: new candidates for the same case. */
const RevisedCandidates = Schema.Struct({ candidates: DraftReply.fields.candidates });

const writeJson = (file: string, value: unknown) => Effect.sync(() => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 1)); });
const readJson = <A>(file: string) => Effect.sync(() => JSON.parse(fs.readFileSync(file, 'utf8')) as A);

/** Puts one model call's spend on the step's record as it lands. */
const recordWriterSpend = (id: string, spend: WriterSpend) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => {
  step.usage(spend.tool === undefined ? id : id + ' [' + spend.tool + ']', namesOnStep(step, spend.tool === undefined ? spend.model : spend.tool + ' (' + spend.model + ')'), { input_tokens: spend.inputTokens, cache_read_input_tokens: spend.cacheReadTokens, cache_creation_input_tokens: spend.cacheWriteTokens, output_tokens: spend.outputTokens });
}));
export const writeWithSpend = (writer: IWriter, id: string, input: Parameters<IWriter['write']>[0]) => Effect.gen(function* () {
  const result = yield* Effect.result(Effect.gen(() => writer.write(input)));
  if (Result.isFailure(result)) {
    for (const spend of spendsOnFailure(result.failure)) yield* recordWriterSpend(id, spend);
    return yield* Effect.fail(result.failure);
  }
  for (const spend of result.success.earlierAttempts ?? []) yield* recordWriterSpend(id, spend);
  yield* recordWriterSpend(id, result.success.spend);
  return result.success;
});

/** Let every in-flight call settle so a failed batch keeps the spend of every attempt. */
const batch = <A, B, E, R>(items: ReadonlyArray<A>, run: (item: A) => Effect.Effect<B, E, R>) => Effect.gen(function* () {
  const results = yield* Effect.forEach(items, item => Effect.result(run(item)), { concurrency: WRITERS_AT_ONCE });
  return yield* Effect.forEach(results, result => Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(result.failure));
});

/**
 * How likely Jev must find it that the item's own words contradict what a case expects, for the case to be retired: the
 * bar Draft holds a quote to before it may replace a rule (`DIRECT_CONFLICT_CUT` in `change.ts`), since retiring a case
 * lets a change through that the case would have stopped.
 */
const RETIRE_CUT = 0.8;

/**
 * The candidates A/B tests: those Draft found may be tested, as changes of the skills' text now, each under the number
 * Draft gave it (`version`), which Judge ranks it by and Install takes the winner by, whichever others stop applying. Pure.
 */
export const testedVersions = (input: { readonly candidates: ReadonlyArray<Candidate>; readonly drafted: Drafted; readonly now: SkillsNow }) =>
  input.candidates.flatMap((candidate, i) => {
    if (input.drafted.candidates[i]?.applies !== true) return [];
    const applied = changeOf({ now: input.now, primary: input.drafted.skill, candidate });
    return Result.isSuccess(applied) ? [{ candidate, version: i + 1, change: applied.success }] : [];
  });

/** Every section of the skills as Jev chooses among them: its label, and its opening as what it means. Pure. */
const sectionCriteria = (sections: ReadonlyArray<{ readonly label: string; readonly text: string }>) => Object.fromEntries(sections.map((x) => [x.label, x.text.slice(0, 600)]));

/**
 * WHERE AN ITEM GOES: the skill whose sections Jev gives the most probability in all, then that skill's likeliest section.
 * Taking the single likeliest section put the convention-over-configuration item (how jive lays out packages) in effect's
 * "Which conventions win" at 0.17, by the word the two share, while senior-swe's sections held 0.53 in all. Measured on 10
 * items whose skill was known (2026-11-16): the same skill as the single likeliest section on the other 9; asking for the
 * skill first, from each skill's description and opening, got 8 of 10. Pure.
 */
export const placeBySkill = (input: { readonly probabilities: Readonly<Record<string, number>>; readonly sections: ReadonlyArray<SkillSection> }) => {
  const skillOf = new Map(input.sections.map((x) => [x.label, x.skill]));
  const perSkill = new Map<string, number>();
  for (const [label, p] of Object.entries(input.probabilities)) { const skill = skillOf.get(label); if (skill !== undefined) perSkill.set(skill, (perSkill.get(skill) ?? 0) + p); }
  const [skill, skillProbability] = [...perSkill].sort((a, b) => b[1] - a[1])[0]!;
  const [section, sectionProbability] = Object.entries(input.probabilities).filter(([label]) => skillOf.get(label) === skill).sort((a, b) => b[1] - a[1])[0]!;
  return { skill, skillProbability, section, sectionProbability };
};

/**
 * WHERE A CASE WITH NO SECTION GOES: Jev names the skill, each listed by its section headings, then the section within it,
 * each by its opening. One question over every section's opening was about 19,000 tokens a case, and Choose examples asked
 * it for all 410 cases each time any section's opening changed: 4,880 requests and 92.5M of the day's 93.3M Jev input
 * tokens on one machine (2026-12-09). The two questions are about 1,200 tokens and 450 to 5,300 (senior-swe's 31
 * sections). Its spend is on the step's record.
 */
const placeCase = (input: { readonly evalCase: EvalCase; readonly sections: ReadonlyArray<SkillSection> }) => Effect.gen(function* () {
  const jev = yield* Jev;
  const example = caseSummary(input.evalCase);
  const skills = [...new Set(input.sections.map((x) => x.skill))];
  const bySkill = yield* jev.ask({
    state: { example },
    questions: { skill: { type: 'choice', instructions: 'Which skill holds the rule whose breaking this example shows? Each skill is listed by its section headings.', criteria: Object.fromEntries(skills.map((skill) => [skill, input.sections.filter((x) => x.skill === skill).map((x) => x.label.slice(skill.length + ' § '.length)).join('; ')])) } },
  });
  yield* recordJevSpend(`choose ${input.evalCase.id} skill`, bySkill.model, bySkill.inputTokens, bySkill.outputTokens);
  const skill = bySkill.answers.skill.choice;
  const within = input.sections.filter((x) => x.skill === skill);
  if (within.length === 0) return yield* Effect.fail(`Jev placed case ${input.evalCase.id} in skill ${skill}, which has no sections`);
  const bySection = yield* jev.ask({
    state: { example },
    questions: { section: { type: 'choice', instructions: `Which section of the skill ${skill} holds the rule whose breaking this example shows?`, criteria: sectionCriteria(within) } },
  });
  yield* recordJevSpend(`choose ${input.evalCase.id} section`, bySection.model, bySection.inputTokens, bySection.outputTokens);
  return { skill, label: bySection.answers.section.choice, by: 'Choose examples', confidence: bySkill.answers.skill.confidence * bySection.answers.section.confidence } satisfies CaseSection;
});

/**
 * THE EXAMPLES OF THE CHANGED RULES: the cases whose recorded section is one a change rewrites (the item's own case is
 * added by A/B). Asked as "does this rule govern it?", Jev said yes to 51 of 102 cases for one rule (2026-11-16), which
 * would have cost about $21 of A/B for one item. A case records its section in its own file, which syncs: Install writes
 * Classify's, and a case with none, or whose section is no longer in the skills (an edit removed or renamed it), is placed
 * once by Jev (`placeCase`) and its answer written back, so every machine reads it and none asks again. A case whose
 * section still exists keeps it, however the section's text changes. Before 0.20.0 each machine kept its own answers,
 * keyed by every section's opening, so any install that touched one asked every case again.
 */
export const chooseExamples = (input: { readonly sections: ReadonlyArray<string>; readonly casesFolder: string }) => Effect.gen(function* () {
  const sections = yield* (yield* SkillFiles).sections();
  const labels = new Set(sections.map((x) => x.label));
  const cases = yield* readCaseFiles(input.casesFolder);
  const owners = yield* Effect.forEach(cases, ({ file, evalCase }) => Effect.gen(function* () {
    if (evalCase.section !== undefined && labels.has(evalCase.section.label)) return { id: evalCase.id, section: evalCase.section.label, placed: false };
    // Another machine's run may have placed it since this one read the cases: its answer arrives in the synced file.
    const now = yield* readCase({ folder: input.casesFolder, file });
    if (now.section !== undefined && labels.has(now.section.label)) return { id: evalCase.id, section: now.section.label, placed: false };
    const section = yield* placeCase({ evalCase: now, sections });
    yield* recordCaseSection({ folder: input.casesFolder, file, section });
    return { id: evalCase.id, section: section.label, placed: true };
  }), { concurrency: 8 });
  const wanted = new Set(input.sections);
  return { cases: owners.filter((o) => wanted.has(o.section)).map((o) => o.id), considered: cases.length, placed: owners.filter((o) => o.placed).length, sections: [...wanted] };
});

/**
 * The skill's line budget, for a skill that states a cap: told to Draft before it writes, since a candidate over the cap
 * is refused after it (every jive item ended "no candidate applies: the skill would have 218 lines, over its own cap of
 * 200", the skill already at 201). Pure.
 */
const lineBudgetLine = (text: string): string => {
  const budget = lineBudgetOf(text);
  if (budget === null) return '';
  return `The skill has ${budget.lines} lines and states its own cap of ${budget.cap}${budget.lines >= budget.cap ? ', so it has no room for a line more' : ''}. A candidate that leaves it over ${budget.cap} lines is refused: one that would go over compacts the skill in the same edits, the way the skill's own rule for its length says.`;
};

/** What Draft writes candidates from: the item, where Jev placed it, and the skill it changes. */
export interface DraftInput {
  readonly itemText: string;
  readonly section: string;
  readonly sectionConfidence: number;
  readonly kind: string;
  /** Earlier runs' outcomes on this item, as the platform keeps them for the next agent; empty for none. */
  readonly notes: string;
  readonly examples: ReadonlyArray<string>;
  readonly skill: string;
  readonly skillText: string;
  /** Every synced skill as Draft reads them (`skillsContext`), that skill first; none, and only that skill is shown. */
  readonly skills?: string;
}

/** Draft's system prompt: the rules for changing skills, from the skill that owns them. Pure. */
export const draftSystem = (howToChange: string): string =>
  `You maintain Alex's skills: the rules every agent working for him loads. You change the synced skills for one piece of his feedback: any of them, not only the one it is about. These are the rules for changing skills, from the skill that owns them (${OWNING_SKILL}):\n\n${howToChange}`;

const draftContext = (input: DraftInput): ReadonlyArray<string> => [
  `The feedback item, as the agent that received it handed it over:\n${input.itemText}`,
  `Jev classified it as about "${input.section}" (confidence ${input.sectionConfidence.toFixed(2)}), kind: ${input.kind}.`,
  input.notes.length > 0 ? `Earlier tries on this item, and why they ended:\n${input.notes}` : '',
  `The skill it is about: ${input.skill}. Its example files, by name: ${input.examples.join(', ')}`,
  input.skills ?? `The skill ${input.skill}'s whole text now:\n<<<SKILL ${input.skill}\n${input.skillText}\nSKILL>>>`,
  lineBudgetLine(input.skillText),
];

const EDITS_ASKED = `each a change to the synced skills. ${CHANGE_POWERS} ${PREFER_SHORTER}`;

const AUTHORIZATION_ASKED = 'Keep every requirement except what Alex’s own words in this item directly contradict or ask to remove. Those words are his yes to replace or remove that requirement. Replace it everywhere the target skill requires it, preserve the other clauses, and copy the exact authorizing words into authorization_quotes. Use an empty list if the change preserves every requirement. An agent’s paraphrase or general complaint is insufficient.';

/** Draft's first prompt for an item: candidates, the history entry, the example and the item's A/B case. Pure. */
export const draftPrompt = (input: DraftInput): string => [
  ...draftContext(input),
  `Write ${CANDIDATES} different candidate changes, ${EDITS_ASKED}`
    + ' Also write the history entry for history.md (a "## " heading naming the rule, then his words, the date and what drew them), the example file (name and text: what happened, his words, why), and the A/B case for this instance as an action case.',
  AUTHORIZATION_ASKED,
  'Make the action case answerable: the replay writer sees only his_question and state_before and has no tools.'
    + ' Give it the request to act on, not a note saying the request is unavailable. In state_before, include any earlier requirements still in force and the concrete facts, figures or links it will need to act or reply without guessing.'
    + ' If the handoff lacks a necessary detail, use a clearly hypothetical fixture that exercises the same requirement. Keep fixture values out of the history and the example of what actually happened.'
    + ' Keep the expected behavior and the original mistake out of state_before. The judge gets those separately as wanted and went_wrong.',
  'The case tests the behavior his reaction is about, and nothing else. Set his_question at the moment that behavior is decided, and keep the task around it no bigger than that decision needs.'
    + ' Write wanted as only what his reaction asks for, in about his words: never a spec of the rest of the task (which files, how many tests, which fields), since the judge fails a reply on anything wanted lists.'
    + ' A reply that breaks his rule must fail it, and one that follows his rule must pass it whatever else it does well or badly.',
  `Return only JSON: {"candidates": [${CANDIDATE_JSON}], "history": "...", "example": {"name": "topic-words.md", "text": "..."}, "eval_case": {"his_question": "his message that the agent acted on", "original_reply": "what the agent did and said", "his_reaction": "his exact words", "state_before": ["fact"], "wanted": "...", "went_wrong": "..."}}`,
].filter(Boolean).join('\n\n');

/**
 * Draft's next prompt in a run whose candidates did not win: the same item and case, the candidates tried, and why each
 * reply failed, for new candidates only; the case stays as the first round wrote it, so a candidate is never measured
 * against an easier one. Pure.
 */
export const reviseDraftPrompt = (input: DraftInput & {
  readonly evalCase: DraftReply['eval_case'];
  readonly tried: ReadonlyArray<{ readonly summary: string; readonly why: string; readonly rejected?: ReadonlyArray<typeof RejectedRule.Type> }>;
  readonly whyNoneWon: string;
}): string => [
  ...draftContext(input),
  `The A/B case every candidate is tested on, which a winner must pass:\n${JSON.stringify(input.evalCase, null, 1)}`,
  `The candidates already tried for this item:\n${input.tried.map((t, i) => `${i + 1}. ${t.summary} (${t.why})${rejectedRules(t.rejected ?? [])}`).join('\n')}`,
  `Why none of them won: ${input.whyNoneWon}`,
  'Each failure above is a judge\'s reason for one reply written under one version of the skill: the current text or a candidate. A failure every version shares comes from text they all keep, which can be a rule other than the one the feedback names.'
    + ` Find the rules in the skills' text that produce the failures, and write ${CANDIDATES} new candidate changes that remove them, ${EDITS_ASKED}`,
  AUTHORIZATION_ASKED,
  `Return only JSON: {"candidates": [${CANDIDATE_JSON}]}`,
].filter(Boolean).join('\n\n');

/**
 * Draft's version: its prompts on fixed inputs, and the counts a run tests with. With the judge's version and the skills'
 * text it decides when an item that ended without an install runs again (`configFingerprint`). Pure.
 */
export const draftVersion = (): string => {
  const fixed: DraftInput = { itemText: '', section: '', sectionConfidence: 0, kind: '', notes: '', examples: [], skill: '', skillText: '' };
  return JSON.stringify({
    system: draftSystem(''), first: draftPrompt(fixed),
    revise: reviseDraftPrompt({ ...fixed, evalCase: { his_question: '', original_reply: '', his_reaction: '', state_before: [], wanted: '', went_wrong: '' }, tried: [], whyNoneWon: '' }),
    CANDIDATES, SAMPLES, DRAFT_ROUNDS,
  });
};

/** A round's file in the run folder: the first round's keeps its plain name. Pure. */
const roundFile = (name: string, round: number): string => (round === 1 ? `${name}.json` : `${name}-${round}.json`);

/** What calibration measured, in a line: each judge against its baseline. Pure. */
const calibrationLine = (c: typeof Calibration.Type) =>
  `Jev agrees with Alex on ${c.agreed} of ${c.graded} original replies (Opus judge: ${c.opusAgreed} of ${c.opusGraded})`
  + (c.actionGraded === 0 ? '' : `; the action judge fails ${c.actionAgreed} of ${c.actionGraded} action originals he objected to (original prompt: ${c.actionBaselineAgreed} of ${c.actionBaselineGraded})`);

export const meetsActionBar = ({ rejected, total, expected, baseline }: {
  readonly rejected: number; readonly total: number; readonly expected: number; readonly baseline: number;
}) => total > 0 && baseline > 0 && rejected * baseline >= expected * total;

export const defineSkillRefinement = (deps: SkillRefinementDeps) => {
  const { defineStep, defineWorkflow, queueNow } = deps.platform.steps;
  const at = import.meta.path;

  const PICK = defineStep({ name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the intake queue.', success: Schema.Option(Schema.String), subject: (o) => Option.getOrNull(o), picked: Option.isSome });
  const CLASSIFY = defineStep({ name: 'Classify', runs: 'agentic', model: deps.models.jev, at, description: 'Jev names the skill section the item is about, and whether it is new, a repeat or a correction.', success: Classified, reason: (c) => `${c.section} (${c.kind})` });
  const DRAFT = defineStep({ name: 'Draft', runs: 'agentic', at, description: 'The generative model drafts candidate changes to any synced skill, a new or deleted skill and example files included, from the skills, their example names and the item.', success: Drafted, reason: (d) => `${d.candidates.filter((c) => c.applies).length} of ${d.candidates.length} candidates apply` });
  const CHOOSE = defineStep({ name: 'Choose examples', runs: 'agentic', model: deps.models.jev, at, description: 'Reads the section each A/B case records as its owner (Jev places a case with none, or whose section is gone, and writes it back); the cases the changed sections own are tested.', success: Chosen, reason: (c) => `${c.cases.length} of ${c.considered} cases${(c.placed ?? 0) === 0 ? '' : `, ${c.placed} placed by Jev`}` });
  const RETIRE = defineStep({ name: 'Retire cases', runs: 'agentic', model: deps.models.jev, at, description: 'Jev answers, for each chosen case, whether the item\'s own words contradict what it expects; each one they do is moved to the retired cases and not tested.', success: Retired, reason: (r) => `${r.retired.length} of ${r.retired.length + r.kept.length} cases retired` });
  const CALIBRATE = defineStep({ name: 'Calibrate judge', runs: 'agentic', shared: true, at, description: 'Once per judge version: Jev grades the original reply cases and the Opus judge the action originals; a judge below its baseline is not used.', success: Calibration, reason: (c) => calibrationLine(c) });
  const AB = defineStep({ name: 'A/B', runs: 'agentic', at, description: 'The generative model writes each chosen case under the current text and each candidate.', success: Replies, reason: (r) => `${r.replies} replies, $${r.costUsd.toFixed(2)}` });
  const JUDGE = defineStep({ name: 'Judge', runs: 'agentic', at, description: 'Each reply is judged by its case kind\'s judge (an action case by the Opus judge, a reply case by Jev), and the candidates are ranked.', success: Ranked, reason: (r) => r.why });
  const INSTALL = defineStep({ name: 'Install', runs: 'agentic', model: deps.models.jev, at, description: 'Writes the winner to the synced skills, rebased on any edit made since Draft (Jev re-checks a rebased change for deleted rules), and checks that the synced list shows each skill it wrote.', success: InstalledChange, writes: [], reason: (i) => i.syncListLine });

  /** Pick: the queue's head, the platform's order. */
  const pick = (run: string) => Effect.map(queueNow({ workflow: WORKFLOW, run }), (queue) => Option.fromNullishOr(queue[0]?.ref.item));

  const classify = (item: string) => Effect.gen(function* () {
    // No Jev call for an item no writer can draft now: it would fail at Draft with the same words, after Classify's
    // spend (358 runs in a day on a machine whose writer was signed out or at its usage limit, 2026-12-09).
    if (deps.writers !== undefined) yield* deps.writers.run(() => Effect.void);
    const jev = yield* Jev;
    const text = yield* deps.intake.text(item);
    const sections = yield* (yield* SkillFiles).sections();
    const where = yield* jev.ask({
      state: { feedback_item: text },
      questions: { section: { type: 'choice', instructions: 'Which section of the skills is the rule this feedback is about, the one a change for it would edit?', criteria: sectionCriteria(sections) } },
    });
    yield* recordJevSpend('classify section', where.model, where.inputTokens, where.outputTokens);
    const placed = placeBySkill({ probabilities: where.answers.section.probabilities, sections });
    const placedSection = sections.find((s) => s.label === placed.section)!;
    // A section that points to another skill's section for a rule does not hold it: Jev chooses again among it and those.
    const pointed = pointedSections(placedSection, sections);
    const holder = pointed.length === 0 ? null : yield* jev.ask({
      state: { feedback_item: text },
      questions: { section: { type: 'choice', instructions: 'Which of these sections holds the rule this feedback is about, the one a change for it would edit? A section that only points to another skill\'s section for the rule does not hold it.', criteria: sectionCriteria([placedSection, ...pointed]) } },
    });
    if (holder !== null) yield* recordJevSpend('classify pointed section', holder.model, holder.inputTokens, holder.outputTokens);
    const section = holder === null ? placedSection : sections.find((s) => s.label === holder.answers.section.choice)!;
    const sectionConfidence = holder === null ? placed.sectionProbability : holder.answers.section.confidence;
    const kind = yield* jev.ask({
      state: { feedback_item: text, the_section_now: section.text },
      questions: { kind: { type: 'choice', instructions: 'What is this feedback, against the section as it reads now?', criteria: {
        new: 'The section has no rule covering what he objects to.',
        repeat: 'The section already has a rule covering it, and the agent broke it again.',
        correction: 'It corrects an earlier feedback item, or a rule saved for one (a wording, a mechanism added to his words).',
      } } },
    });
    yield* recordJevSpend('classify kind', kind.model, kind.inputTokens, kind.outputTokens);
    return { skill: section.skill, section: section.label, sectionConfidence, kind: kind.answers.kind.choice, kindConfidence: kind.answers.kind.confidence, jevModel: kind.model };
  });

  /**
   * Draft for one round. The first writes the candidates, history entry, example and case; a later one, given the round
   * before it, writes new candidates only, keeping that round's history, example and case.
   */
  const draft = (input: {
    readonly item: string; readonly run: string; readonly classified: typeof Classified.Type; readonly round: number;
    readonly previous: { readonly drafted: typeof Drafted.Type; readonly whyNoneWon: string } | null;
  }) => Effect.gen(function* () {
    const files = yield* SkillFiles;
    const writer = yield* Writer;
    const now = yield* readSkillsNow();
    const target = now.texts.get(input.classified.skill);
    if (target === undefined) return yield* Effect.fail(`skill ${input.classified.skill} is no longer a synced skill`);
    const howToChange = (yield* files.skillText(OWNING_SKILL)).text;
    const context: DraftInput = {
      itemText: yield* deps.intake.text(input.item),
      section: input.classified.section, sectionConfidence: input.classified.sectionConfidence, kind: input.classified.kind,
      notes: yield* Effect.orElseSucceed(deps.platform.tasks.notesForAgent({ workflow: WORKFLOW, item: input.item }), () => ''),
      examples: yield* files.exampleNames(input.classified.skill),
      skill: input.classified.skill, skillText: target.text,
      skills: skillsContext({ now, first: [input.classified.skill, OWNING_SKILL] }),
    };
    const earlier = input.previous === null ? null : { ...input.previous, reply: yield* readJson<DraftReply>(input.previous.drafted.file) };
    const written = yield* writeWithSpend(writer, input.round === 1 ? 'draft' : `draft ${input.round}`, {
      system: draftSystem(howToChange),
      prompt: earlier === null
        ? draftPrompt(context)
        : reviseDraftPrompt({ ...context, evalCase: earlier.reply.eval_case, tried: earlier.drafted.candidates, whyNoneWon: earlier.whyNoneWon }),
    });
    const reply: DraftReply = earlier === null
      ? yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(DraftReply))(jsonIn(written.text)), (e) => `the draft was not the JSON asked for: ${e.message}`)
      : { ...earlier.reply, candidates: (yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(RevisedCandidates))(jsonIn(written.text)), (e) => `round ${input.round}'s draft was not the JSON asked for: ${e.message}`)).candidates };
    const file = path.join(runFolder(deps.folders, input.run), roundFile('draft', input.round));
    const on = shasOf(now);
    const draftRecord = { ...reply, skill: input.classified.skill, draftedOn: target.sha, on, raw: written.text };
    const candidates = yield* Effect.forEach(reply.candidates, (candidate) => Effect.map(
      checkCandidate({ now, primary: input.classified.skill, itemText: context.itemText, candidate, casesFolder: evalCasesFolder(deps.folders), mustShrink: false, mayDeleteRules: false }),
      (checked) => ({ summary: candidate.summary, ...checked }),
    )).pipe(Effect.tapError(() => writeJson(file, draftRecord)));
    yield* writeJson(file, { ...draftRecord, checks: candidates });
    return { skill: input.classified.skill, draftedOn: target.sha, on, file, costUsd: written.spend.costUsd, candidates } satisfies Drafted;
  });

  /** The item's own case, as Draft wrote it, under the id it gets when installed. */
  const itemCase = (reply: DraftReply, id: string): typeof EvalCase.Type => ({
    id, kind: 'action', his_question: reply.eval_case.his_question, original_reply: reply.eval_case.original_reply, his_reaction: reply.eval_case.his_reaction,
    action: { state_before: reply.eval_case.state_before, wanted: reply.eval_case.wanted, went_wrong: reply.eval_case.went_wrong },
  });

  /**
   * CASES HIS NEWER WORDS CONTRADICT STOP COUNTING. A case keeps what he wanted when it was written; when he later wants
   * the opposite, a candidate that does what he now says fails it, and Install takes no candidate that fails a case the
   * current text passes, so his newer feedback could never install. Jev answers yes or no per chosen case (never a
   * generative model); a case it finds contradicted is moved, never deleted, with the item, the date and his words.
   */
  const retire = (input: { readonly item: string; readonly chosen: typeof Chosen.Type; readonly drafted: typeof Drafted.Type }) => Effect.gen(function* () {
    const jev = yield* Jev;
    const reply = yield* readJson<DraftReply>(input.drafted.file);
    const itemText = yield* deps.intake.text(input.item);
    const quote = reply.eval_case.his_reaction;
    const cases = (yield* readCases(evalCasesFolder(deps.folders))).filter((c) => input.chosen.cases.includes(c.id));
    const judged = yield* Effect.forEach(cases, (c) => Effect.gen(function* () {
      const asked = yield* jev.ask({
        state: { feedback_item: itemText, his_words: quote, example: caseSummary(c), what_the_example_expects: c.action?.wanted ?? c.intended?.intended_meaning ?? '' },
        questions: { contradicts: { type: 'noul', instructions: { question: 'Does Alex, in this feedback item, ask for behavior that directly contradicts what this example expects, so that an agent doing what he now asks would fail the example? Wanting something more, or something different, that the example does not rule out is not a contradiction.' } } },
      });
      yield* recordJevSpend(`retire ${c.id}`, asked.model, asked.inputTokens, asked.outputTokens);
      return { id: c.id, contradicts: asked.answers['contradicts'] ?? 0 };
    }), { concurrency: 8 });
    const retired: Array<typeof Retired.Type['retired'][number]> = [];
    const at = new Date().toISOString();
    for (const j of judged.filter((x) => x.contradicts >= RETIRE_CUT)) {
      const file = yield* retireCase({ folder: evalCasesFolder(deps.folders), retiredFolder: retiredCasesFolder(deps.folders), id: j.id, retired: { by: input.item, at, quote, contradicts: j.contradicts } });
      retired.push({ case: j.id, file, contradicts: j.contradicts });
    }
    const gone = new Set(retired.map((r) => r.case));
    return { retired, kept: input.chosen.cases.filter((id) => !gone.has(id)), quote };
  });

  /** The judge's version: its questions, the rule that scores them, and the cases it is calibrated on. */
  const judgeFingerprint = (cases: ReadonlyArray<typeof EvalCase.Type>, model: string) => shaOf(JSON.stringify({ judge: judgeVersion(), model, cases: cases.map((c) => [c.id, c.original_reply]) }));

  /**
   * The Opus judge's grade of one plan and reply for an action case, its spend on the step's record. A verdict that is not
   * the JSON asked for goes back to the judge once with what was wrong: on agenticloud, 2026-12-09, 8 Judge steps failed
   * on a verdict without "unstated_guess", each discarding its run's A/B replies. A key still missing fails as before;
   * it is never read as false.
   */
  const actionGrade = (writer: IWriter, input: { readonly id: string; readonly c: typeof EvalCase.Type; readonly reply: string }) => Effect.gen(function* () {
    const system = 'You grade one agent\'s plan and reply. Return only the JSON asked for.';
    const prompt = actionJudgePrompt(input.c, input.reply);
    const decode = (text: string) => Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(ActionVerdict))(jsonIn(text)), (e) => `the action judge's verdict on ${input.c.id} was not the JSON asked for: ${e.message}`);
    const graded = yield* writeWithSpend(writer, input.id, { system, prompt });
    const first = yield* Effect.result(decode(graded.text));
    if (Result.isSuccess(first)) return first.success;
    const again = yield* writeWithSpend(writer, `${input.id} again`, { system, prompt: actionJudgeRetryPrompt({ prompt, answer: graded.text, error: first.failure }) });
    return yield* decode(again.text);
  });

  const gradeOriginals = (writer: IWriter, cases: ReadonlyArray<EvalCase>) =>
    batch(cases, c => Effect.map(actionGrade(writer, { id: `calibrate ${c.id}`, c, reply: c.original_reply }), verdict => ({
      id: c.id, pass: actionPasses(verdict), why: verdict.why,
    })));

  const calibratedActionWriter = (writer: WriterBackend) => Effect.gen(function* () {
    const baseline = deps.opusActionJudgeGrades;
    const ids = new Set(baseline.map(grade => grade.case));
    const cases = (yield* readCases(evalCasesFolder(deps.folders))).filter(c => ids.has(c.id) && judgeOf(c) !== 'jev');
    const file = path.join(deps.folders.local, 'judge-calibration', judgeFingerprint(cases, writer.tool + ':' + writer.model) + '.json');
    const actions = fs.existsSync(file)
      ? yield* readJson<ReadonlyArray<{ readonly id: string; readonly pass: boolean; readonly why: string }>>(file)
      : yield* gradeOriginals(writer, cases);
    if (!fs.existsSync(file)) yield* writeJson(file, actions);
    const rejected = actions.filter(action => !action.pass).length;
    const expected = baseline.filter(action => !action.pass).length;
    const line = writer.tool + ' ' + writer.model + ' rejected ' + rejected + ' of ' + actions.length
      + ' originals (baseline ' + expected + ' of ' + baseline.length + ')';
    if (!meetsActionBar({ rejected, total: actions.length, expected, baseline: baseline.length })) {
      return yield* unavailable('action judge', 'below calibration bar: ' + line);
    }
    return line;
  });

  /**
   * BOTH JUDGES ARE HELD TO A BAR BEFORE ANY ITEM'S MODEL CALL, once per judge version. Jev, the judge of reply cases, must
   * agree with Alex on the original replies at least as often as the Opus judge did; the Opus judge of action cases must
   * fail at least as many of the action originals he objected to (all of them) as the evals' original action-judge prompt
   * did, so a change to its prompt never makes it more lenient on what he rejected.
   */
  const calibrate = () => Effect.gen(function* () {
    const jev = yield* Jev;
    const all = yield* readCases(evalCasesFolder(deps.folders));
    const replyCases = new Set(all.filter((c) => judgeOf(c) === 'jev').map((c) => c.id));
    const opus = deps.opusJudgeGrades.filter((o) => replyCases.has(o.case));
    const actionBaseline = deps.opusActionJudgeGrades;
    // With no grade to compare against, the bar would be zero and any judge would pass it.
    if (opus.length === 0 || actionBaseline.length === 0) return yield* Effect.fail('the Opus judge has no baseline grades, so no judge can be held to them');
    const graded = new Set(opus.map((o) => o.case));
    const cases = all.filter((c) => graded.has(c.id));
    const actionIds = new Set(actionBaseline.map((o) => o.case));
    const actionCases = all.filter((c) => actionIds.has(c.id));
    const fingerprint = judgeFingerprint([...cases, ...actionCases], deps.writers === undefined ? 'jev-latest' : 'reply:' + deps.models.jev);
    const file = path.join(deps.folders.local, 'judge-calibration', `${fingerprint}.json`);
    if (fs.existsSync(file)) return yield* readJson<typeof Calibration.Type>(file);
    // He objected to every original reply but the ones he labelled good: a judge agrees with him when it fails those and passes these.
    const wanted = (id: string) => id.startsWith('good-');
    const verdicts = yield* Effect.forEach(cases, (c) => Effect.gen(function* () { const a = yield* jev.ask({ state: judgeState(c, c.original_reply), questions: judgeQuestions() }); return { id: c.id, a, verdict: verdictOf(a.answers as Record<string, number>) }; }), { concurrency: 8 });
    for (const v of verdicts) yield* recordJevSpend(`calibrate ${v.id}`, v.a.model, v.a.inputTokens, v.a.outputTokens);
    const agreed = verdicts.filter((v) => v.verdict.pass === wanted(v.id)).length;
    const opusAgreed = opus.filter((o) => o.pass === wanted(o.case)).length;
    const actions = deps.writers === undefined ? yield* gradeOriginals(yield* Writer, actionCases) : [];
    const actionAgreed = actions.filter((a) => !a.pass).length;
    const actionBaselineAgreed = actionBaseline.filter((o) => !o.pass).length;
    const result = {
      fingerprint, agreed, graded: verdicts.length, opusAgreed, opusGraded: opus.length,
      actionAgreed, actionGraded: actions.length, actionBaselineAgreed, actionBaselineGraded: actionBaseline.length,
      usable: verdicts.length > 0 && agreed / verdicts.length >= opusAgreed / opus.length && (deps.writers !== undefined || actionAgreed / actions.length >= actionBaselineAgreed / actionBaseline.length),
      file,
    };
    yield* writeJson(file, { ...result, verdicts: verdicts.map((v) => ({ id: v.id, ...v.a.answers, ...v.verdict })), actions });
    return result;
  });

  type WrittenReply = { readonly case: typeof EvalCase.Type; readonly version: number; readonly sample: number; readonly reply: string; readonly costUsd: number };

  /**
   * A/B for one round: each chosen case, and `ownCase` when there is one, written under the current text and each candidate
   * Draft found may be tested, `SAMPLES` times each. A version's writer reads every skill any tested candidate touches, as
   * that version has them (`versionSkills`). Given an earlier round's replies whose current text read the same, the
   * current text's are taken from them, not written again. Given `only`, it writes just those replies (`moreRepliesNeeded`).
   */
  const ab = (input: AbInput & { readonly only?: ReadonlyArray<MoreReplies> }) => Effect.gen(function* () {
    const writer = yield* Writer;
    const reply = yield* readJson<{ readonly candidates: ReadonlyArray<Candidate> }>(input.drafted.file);
    const now = yield* readSkillsNow();
    const tested = testedVersions({ candidates: reply.candidates, drafted: input.drafted, now });
    const shown = versionSkills({ now, primary: input.drafted.skill, changes: tested.map((t) => t.change) });
    const currentKey = systemKey(shown.current);
    const versions = [{ version: 0, skills: shown.current }, ...tested.map((t, i) => ({ version: t.version, skills: shown.candidates[i]! }))];
    const all = yield* readCases(evalCasesFolder(deps.folders));
    const cases = [...all.filter((c) => input.cases.includes(c.id)), ...(input.ownCase === null ? [] : [input.ownCase])];
    const jobs = input.only === undefined
      ? cases.flatMap((c) => versions.flatMap(({ version, skills }) => Array.from({ length: SAMPLES }, (_, sample) => ({ c, version, skills, sample }))))
      : input.only.flatMap((more) => {
        const c = cases.find((x) => x.id === more.caseId);
        const v = versions.find((x) => x.version === more.version);
        // A candidate that no longer applies to the text now gets none, so its case stays undecided and still blocks it.
        return c === undefined || v === undefined ? [] : Array.from({ length: more.to - more.from }, (_, i) => ({ c, version: v.version, skills: v.skills, sample: more.from + i }));
      });
    const compared = (selected: IWriter, tool?: string) => Effect.gen(function* () {
      const reuse = input.previous !== null && input.previous.currentKey === currentKey && tool === input.previous.writer;
      const reused = reuse ? (yield* readJson<ReadonlyArray<WrittenReply>>(input.previous!.replies)).filter(w => w.version === 0) : [];
      const written = yield* batch(jobs.filter(j => reused.length === 0 || j.version !== 0), j => Effect.map(
        writeWithSpend(selected, `${input.round === 1 ? '' : `round ${input.round} `}${j.c.id} v${j.version} s${j.sample}`, { system: writerSystem(j.skills), prompt: writerPrompt(j.c) }),
        (w: Written) => ({ case: j.c, version: j.version, sample: j.sample, reply: w.text, costUsd: w.spend.costUsd }),
      ));
      return { reused, written, ...(tool === undefined ? {} : { writer: tool }) };
    });
    const { reused, written, writer: comparedOn } = deps.writers === undefined
      ? yield* compared(writer)
      : yield* deps.writers.run(backend => compared(backend, backend.tool));

    const file = path.join(runFolder(deps.folders, input.run), roundFile(input.only === undefined ? 'replies' : 'replies-more', input.round));
    yield* writeJson(file, [...reused, ...written]);
    return { file, replies: written.length, ...(comparedOn === undefined ? {} : { writer: comparedOn }), reused: reused.length > 0, currentKey, costUsd: written.reduce((s, w) => s + w.costUsd, 0) } satisfies Replies;
  });

  /**
   * Ranks the versions by passes. A candidate wins only if it fails no case the current text passes (a case passes for a
   * version when most of its samples pass) and passes the item's own case where there is one; of those, the most passes
   * wins, and of equals the one that leaves the synced skills shortest (`wordsAfter`, by version). A candidate that passes
   * one reply fewer of a case than the current text is given `MORE_SAMPLES` more replies of that case, and the current text
   * as many, through A/B's writing (`abInput`), before it counts as worse on it (`rank`).
   */
  const judge = (input: { readonly run: string; readonly replies: Replies; readonly round: number; readonly currentTextVerdicts: string | null; readonly wordsAfter: ReadonlyMap<number, number>; readonly abInput: AbInput }) => Effect.gen(function* () {
    const written = yield* readJson<ReadonlyArray<WrittenReply>>(input.replies.file);
    // An earlier round's verdicts on the current text's replies stand: those replies are the same ones.
    const reused = input.currentTextVerdicts === null ? [] : (yield* readJson<{ readonly judged: ReadonlyArray<Judged> }>(input.currentTextVerdicts)).judged.filter((j) => j.version === 0);
    const first = yield* verdictsOf({ replies: written.filter(w => reused.length === 0 || w.version !== 0), round: input.round });
    let judged: ReadonlyArray<Judged> = [...reused, ...first.verdicts];
    let ranked = rank({ judged, wordsAfter: input.wordsAfter });
    let moreLine = '';
    const more = moreRepliesNeeded(judged);
    if (more.length > 0) {
      const extra = yield* ab({ ...input.abInput, previous: null, only: more });
      const undecided = new Set(more.map((m) => m.caseId)).size;
      const cases = undecided === 1 ? '1 case' : `${undecided} cases`;
      if (extra.currentKey !== input.replies.currentKey) {
        moreLine = `the current text changed since A/B, so ${cases} a candidate passes one reply fewer of than the current text stay undecided`;
      } else {
        const second = yield* verdictsOf({ replies: yield* readJson<ReadonlyArray<WrittenReply>>(extra.file), round: input.round });
        judged = [...judged, ...second.verdicts];
        ranked = rank({ judged, wordsAfter: input.wordsAfter });
        moreLine = `${extra.replies} more replies of ${cases} a candidate passed one reply fewer of than the current text`;
      }
    }
    const file = path.join(runFolder(deps.folders, input.run), roundFile('judged', input.round));
    yield* writeJson(file, { judged, ranked });
    // The outcome note the next Draft of this item reads: with no winner, why each failing reply failed, so it can aim there.
    const failures = failureReasons(judged);
    const result = ranked.winner === null && failures.length > 0 ? `${ranked.why}. Why replies failed: ${failures.join(' | ')}` : ranked.why;
    const why = [first.calibration, moreLine, result].filter((line) => line !== '').join('. ');
    return { file, ...ranked, why };
  });

  /** Each reply's verdict by its case kind's judge, and, when the Opus judge graded any, the line its calibration gave. */
  const verdictsOf = (input: { readonly replies: ReadonlyArray<WrittenReply>; readonly round: number }) => Effect.gen(function* () {
    const jev = yield* Jev;
    const actionCases = input.replies.filter(w => judgeOf(w.case) === 'opus');
    const replyCases = input.replies.filter(w => judgeOf(w.case) === 'jev');
    const replies = yield* Effect.forEach(replyCases, w => Effect.gen(function* () {
      const id = `judge ${input.round === 1 ? '' : `round ${input.round} `}${w.case.id} v${w.version} s${w.sample}`;
      const a = yield* jev.ask({ state: judgeState(w.case, w.reply), questions: judgeQuestions() });
      yield* recordJevSpend(id, a.model, a.inputTokens, a.outputTokens);
      return { caseId: w.case.id, version: w.version, sample: w.sample, judge: 'jev' as const, answers: a.answers, ...verdictOf(a.answers as Record<string, number>) };
    }), { concurrency: WRITERS_AT_ONCE });
    const judgeActions = (selected: IWriter) => batch(actionCases, w => Effect.map(
      actionGrade(selected, { id: `judge ${input.round} ${w.case.id} v${w.version} s${w.sample}`, c: w.case, reply: w.reply }),
      verdict => ({ caseId: w.case.id, version: w.version, sample: w.sample, judge: 'opus' as const, verdict, pass: actionPasses(verdict), score: actionPasses(verdict) ? 1 : 0 }),
    ));
    const actions = actionCases.length === 0 ? { verdicts: [], calibration: '' }
      : deps.writers === undefined ? { verdicts: yield* judgeActions(yield* Writer), calibration: '' }
      : yield* deps.writers.run(backend => Effect.gen(function* () {
        const calibration = yield* calibratedActionWriter(backend);
        const verdicts = yield* judgeActions(backend);
        return { verdicts, calibration };
      }));
    return { verdicts: [...replies, ...actions.verdicts] satisfies ReadonlyArray<Judged>, calibration: actions.calibration };
  });

  /**
   * Installs the winner (`installCandidate`), with the item's history entry, example and A/B case. A winner whose lines
   * another edit has changed no longer applies, and the item's next run drafts on the new text.
   */
  const install = (input: { readonly item: string; readonly run: string; readonly classified: typeof Classified.Type; readonly drafted: Drafted; readonly winner: number }) => Effect.gen(function* () {
    const reply = yield* readJson<DraftReply>(input.drafted.file);
    const winner = reply.candidates[input.winner - 1];
    if (winner === undefined) return yield* Effect.fail(`Draft wrote no candidate ${input.winner}`);
    // Chosen once, so a retry rewrites this case instead of taking the next free number.
    const retiredFolder = retiredCasesFolder(deps.folders);
    const caseFile = nextCaseFile([...fs.readdirSync(evalCasesFolder(deps.folders)), ...(fs.existsSync(retiredFolder) ? fs.readdirSync(retiredFolder) : [])]);
    // The case records where Classify placed its item, so Choose examples reads its owner on every machine without asking Jev.
    const section: CaseSection = { skill: input.classified.skill, label: input.classified.section, by: 'Classify', confidence: input.classified.sectionConfidence };
    const evalCase = { ...itemCase(reply, caseFile.replace(/\.json$/, '')), section };
    const deletesPrimary = (winner.deleted_skills ?? []).includes(input.drafted.skill);
    const installed = yield* Effect.mapError(installCandidate({
      primary: input.drafted.skill, historySkill: deletesPrimary ? OWNING_SKILL : input.drafted.skill,
      draftedOn: input.drafted.on ?? { [input.drafted.skill]: input.drafted.draftedOn },
      candidate: winner, authorizations: input.drafted.candidates[input.winner - 1]?.authorizations ?? [],
      itemText: yield* deps.intake.text(input.item), mustShrink: false, mayDeleteRules: false,
      history: reply.history, example: reply.example, evalCase: { file: caseFile, json: JSON.stringify(evalCase, null, 1) },
      cases: { folder: evalCasesFolder(deps.folders), retiredFolder, by: input.item },
    }), (why) => (typeof why === 'string' ? why.replace('the winner no longer applies', `the winner, candidate ${input.winner}, no longer applies`) : why));
    yield* deps.intake.recordInstalled(input.item, { item: input.item, run: input.run, rule: winner.summary, authorizations: installed.authorizations, draftedOn: input.drafted.draftedOn, on: input.drafted.on, ...installed.record, at: new Date().toISOString() });
    return installed.record;
  });

  /** An item's outcomes, oldest first, as the platform noted them. */
  const outcomesOf = (item: string) => Effect.map(
    Effect.orElseSucceed(deps.platform.tasks.taskNotes({ workflow: WORKFLOW, item }), () => []),
    (notes): ReadonlyArray<NotedOutcome> => notes.filter((n) => n.kind === 'outcome').map((n) => ({ why: n.why, at: n.at })),
  );

  /**
   * Whether an open item's retry time falls after `from` and by `to` (unix seconds): its waiting Pick is woken then, as nothing else wakes it.
   * An item blocked for its failed tries also goes back to its queue once the workflow's code has changed since: a failure
   * the workflow's own code caused (Jev refusing 255 sections or more, Install failing on a missing history file) blocked
   * 111 items across three machines by 2026-12-09, and the release fixing it gave them no run. Once per version of the code,
   * so an item that still fails is blocked again after its tries.
   */
  const retryFallsDue = (input: { readonly from: number; readonly to: number }) => Effect.orElseSucceed(Effect.gen(function* () {
    const writers = deps.writers === undefined ? undefined : yield* Effect.promise(deps.writers.available);
    const codeNow = `Run again: the workflow's code is now version ${deps.platform.steps.versionOf(WORKFLOW).version}, which none of its failed tries ran`;
    let due = false;
    for (const id of yield* deps.intake.open()) {
      const task = { workflow: WORKFLOW, item: id };
      const status = yield* deps.platform.tasks.statusOf(task);
      if (status.status === 'blocked' && status.noted.why !== null && /^\d+ failed tries$/.test(status.noted.why)) {
        const notes = yield* deps.platform.tasks.taskNotes(task);
        if (!notes.some((n) => n.why === codeNow)) {
          yield* deps.platform.tasks.requeue({ task, by: { workflow: WORKFLOW, run: null, step: PICK.name }, why: codeNow });
          due = true;
        }
      }
      const newest = (yield* outcomesOf(id)).at(-1);
      if (newest?.why.startsWith(HELD_BASELINE)) {
        const task = { workflow: WORKFLOW, item: id };
        const status = yield* deps.platform.tasks.statusOf(task);
        if (status.status === 'blocked' && status.noted.why === HELD_BASELINE) {
          yield* deps.platform.tasks.requeue({ task, by: { workflow: WORKFLOW, run: null, step: JUDGE.name }, why: 'Run again: 0.10.4 to 0.14.0 held every item whose current skill failed its own case' });
          due = true;
        }
      }
      const at = newest === undefined ? null : retryAt(newest);
      if (at !== null && at > input.from && at <= input.to) due = true;
      if (newest !== undefined && canRetryWithAlternate(newest, writers)) due = true;
    }
    return due;
  }), () => false);

  const workflow = defineWorkflow<Outcome>({
    at, item: 'feedback item', finishedWord: 'installed',
    // Draft, A/B and the Opus judge in Calibrate and Judge run on the writer; Classify, Choose examples and Install set Jev.
    model: deps.models.writer,
    description: WORKFLOW_DESCRIPTION,
    steps: () => [PICK, CALIBRATE, CLASSIFY, DRAFT, CHOOSE, RETIRE, AB, JUDGE, INSTALL],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.map(deps.intake.open(), (open) => ({ lines: [{ label: 'feedback items to install', items: open }], waits: [] })), () => ({ lines: [], waits: [] })),
    // An item that failed on Jev or the generative model also runs on the retry time that failure gives it (`retry.ts`).
    taskInputs: () => Effect.orElseSucceed(Effect.gen(function* () {
      const open = yield* deps.intake.open();
      const now = deps.now();
      const code = deps.platform.steps.versionOf(WORKFLOW).version;
      const out = new Map<string, { readonly fingerprint: string }>();
      const writers = deps.writers === undefined ? undefined : yield* Effect.promise(deps.writers.available);
      for (const id of open) {
        const outcomes = yield* outcomesOf(id);
        const newest = outcomes.at(-1);
        const file = path.join(deps.folders.local, 'writer-retries', shaOf(id) + '.json');
        let unlocked = fs.existsSync(file) ? yield* readJson<ReadonlyArray<number>>(file) : [];
        if (newest !== undefined && !unlocked.includes(newest.at) && canRetryWithAlternate(newest, writers)
          && (retryAt(newest) ?? now) > now) {
          unlocked = [...unlocked, newest.at];
          yield* writeJson(file, unlocked);
        }
        const retry = retryInput({ outcomes, now, unlocked });
        // An item no writer could take waits for the reset its failure states while still no writer is free: a skill edit
        // changes its inputs, but no run can make progress before then. On panda, 2026-12-09, each edit reopened all 69
        // usage-limited items, 3,324 Classify failures in a day.
        const held = writers !== undefined && writers.length === 0 && newest !== undefined && writerHeldUntil(newest) > now
          ? (yield* deps.platform.tasks.statusOf({ workflow: WORKFLOW, item: id })).noted.inputs
          : null;
        if (held !== null) {
          out.set(id, { fingerprint: held });
          continue;
        }
        // The workflow's code is one of its inputs: a release that fixes a step gives an item blocked for nothing new a run.
        out.set(id, { fingerprint: shaOf(`${yield* deps.intake.text(id)}\n${deps.configFingerprint()}\ncode ${code}${retry === null ? '' : `\nretry at ${retry}`}`) });
      }
      return out as ReadonlyMap<string, { readonly fingerprint: string }>;
    }), () => new Map()),
    outcomes: (o) => (o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: o.finished }]),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'each run' },
      { from: PICK.name, to: CALIBRATE.name, when: 'an item picked' },
      { from: CALIBRATE.name, to: CLASSIFY.name, when: 'the judge agrees with him at least as often as the Opus judge did' },
      { from: CALIBRATE.name, to: RUN_ENDS, when: 'the judge agrees with him less often: no model call is spent on the item' },
      { from: PICK.name, to: RUN_ENDS, when: 'the run is past its run limit' },
      { from: CLASSIFY.name, to: DRAFT.name, when: 'always' },
      { from: DRAFT.name, to: CHOOSE.name, when: 'a candidate applies, in the first round that has one' },
      { from: DRAFT.name, to: AB.name, when: 'a candidate applies, once the examples are chosen and retired' },
      { from: DRAFT.name, to: DRAFT.name, when: 'no candidate applies, and a round is left: the next reads why' },
      { from: DRAFT.name, to: RUN_ENDS, when: 'no candidate applies in the last round' },
      { from: CHOOSE.name, to: RETIRE.name, when: 'always' },
      { from: RETIRE.name, to: AB.name, when: 'always' },
      { from: AB.name, to: JUDGE.name, when: 'always' },
      { from: JUDGE.name, to: INSTALL.name, when: 'a candidate wins' },
      { from: JUDGE.name, to: DRAFT.name, when: 'no candidate wins, and a round is left: the next reads why each reply failed' },
      { from: JUDGE.name, to: RUN_ENDS, when: 'no candidate wins in the last round' },
      { from: INSTALL.name, to: RUN_ENDS, when: 'always' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })(WORKFLOW, {
    payload: { run: Schema.String },
    idempotencyKey: ({ run }) => run,
    success: Outcome,
    error: Schema.String,
  });

  const layer = workflow.toLayer((payload) => Effect.gen(function* () {
    const { run } = payload as { readonly run: string };
    const picked = yield* PICK.run(pick(run));
    if (Option.isNone(picked)) return { item: null, outcome: 'nothing picked', finished: false };
    const item = picked.value;
    // The judge is checked first: a judge that cannot be trusted would waste every model call after it.
    const calibration = yield* CALIBRATE.run(calibrate());
    if (!calibration.usable) return { item, outcome: `the judge is not calibrated: ${calibrationLine(calibration)}`, finished: false };
    const classified = yield* CLASSIFY.run(classify(item));
    let chosen: Chosen | null = null;
    let previous: { readonly drafted: Drafted; readonly whyNoneWon: string } | null = null;
    // The current text's replies and verdicts, once a round has written them: a later round whose current text reads the same compares against these.
    let currentText: { readonly currentKey: string; readonly replies: string; readonly verdicts: string; readonly writer?: string | undefined } | null = null;
    let outcome = '';
    for (let round = 1; round <= DRAFT_ROUNDS; round++) {
      // The first round's steps keep their plain names, so a run started before rounds existed resumes from its records.
      const call = round === 1 ? undefined : { call: round };
      const drafted: Drafted = yield* DRAFT.run(draft({ item, run, classified, round, previous }), call);
      if (!drafted.candidates.some((c) => c.applies)) {
        const why = drafted.candidates.map((c) => c.why).join('; ');
        outcome = `no candidate applies: ${why}`;
        previous = { drafted, whyNoneWon: `none applied: ${why}` };
        continue;
      }
      // The cases of the item's section and of every section a candidate rewrites, in whichever skill: chosen again when a
      // later round's candidates rewrite a section the earlier choice did not cover, and only the new cases are retired.
      const sections = [...new Set([classified.section, ...drafted.candidates.filter((c) => c.applies).flatMap((c) => c.sections ?? [])])];
      const covered = chosen as Chosen | null;
      const tested: Chosen = covered !== null && sections.every((x) => (covered.sections ?? [classified.section]).includes(x)) ? covered : yield* Effect.gen(function* () {
        const examples: Chosen = yield* CHOOSE.run(chooseExamples({ sections: [...new Set([...(covered?.sections ?? []), ...sections])], casesFolder: evalCasesFolder(deps.folders) }), covered === null ? undefined : call);
        const fresh = { ...examples, cases: examples.cases.filter((c) => !(covered?.cases.includes(c) ?? false)) };
        const kept: typeof Retired.Type = yield* RETIRE.run(retire({ item, chosen: fresh, drafted }), covered === null ? undefined : call);
        return { ...examples, cases: [...(covered?.cases ?? []), ...kept.kept] };
      });
      chosen = tested;
      const abInput: AbInput = { run, drafted, cases: tested.cases, ownCase: itemCase(yield* readJson<DraftReply>(drafted.file), `this item (${item})`), round, previous: currentText };
      const replies: Replies = yield* AB.run(ab(abInput), call);
      const wordsAfter = new Map(drafted.candidates.flatMap((c, i) => (c.words === undefined ? [] : [[i + 1, c.words.after] as const])));
      const ranked: typeof Ranked.Type = yield* JUDGE.run(judge({ run, replies, round, currentTextVerdicts: currentText === null || replies.reused !== true ? null : currentText.verdicts, wordsAfter, abInput }), call);
      if (ranked.winner !== null) {
        const installed = yield* INSTALL.run(install({ item, run, classified, drafted, winner: ranked.winner }));
        return { item, outcome: `installed in ${installedWords(installed)}${round === 1 ? '' : `, from draft ${round}`}`, finished: true };
      }
      outcome = `no candidate wins: ${ranked.why}`;
      previous = { drafted, whyNoneWon: ranked.why };
      currentText = { currentKey: replies.currentKey ?? '', replies: replies.file, verdicts: ranked.file, writer: replies.writer };
    }
    return { item, outcome: `after ${DRAFT_ROUNDS} drafts, ${outcome}`, finished: false };
  }));

  return {
    workflow, layer, retryFallsDue, steps: { PICK, CLASSIFY, DRAFT, CHOOSE, RETIRE, CALIBRATE, AB, JUDGE, INSTALL },
    /** What Skill consolidation runs the same way: the judges' calibration, A/B and Judge (`consolidation.ts`). */
    parts: { calibrate, calibrationLine, ab, judge },
  };
};


/** One reply's verdict, by its case kind's judge, as `judged.json` keeps it. */
type Judged = { readonly caseId: string; readonly version: number; readonly sample: number; readonly pass: boolean; readonly score: number }
  & ({ readonly judge: 'opus'; readonly verdict: ActionVerdict } | { readonly judge: 'jev'; readonly answers: unknown });

/** Why each failing reply failed: the Opus judge's sentence, or the reply criteria Jev failed it on. Pure. */
export const failureReasons = (judged: ReadonlyArray<
  { readonly caseId: string; readonly version: number; readonly sample: number; readonly pass: boolean }
  & ({ readonly judge: 'opus'; readonly verdict: ActionVerdict } | { readonly judge: 'jev'; readonly answers: unknown })
>): ReadonlyArray<string> => judged.filter((j) => !j.pass).map((j) => {
  const failed = j.judge === 'opus'
    ? j.verdict.why
    : `failed ${Object.entries(REPLY_CRITERIA).filter(([k, c]) => { const yes = (j.answers as Record<string, number>)[k] ?? 0; return (c.passesWhen === 'yes' ? yes : 1 - yes) < 0.5; }).map(([k]) => k).join(', ')}`;
  return `${j.caseId} ${j.version === 0 ? 'current' : `candidate ${j.version}`} sample ${j.sample}: ${failed}`;
});

/**
 * How likely it is that a candidate passing `candidate` of its `samples` replies, against the current text's `current` of
 * as many, does at least that much better by chance when both pass equally often: Fisher's exact test, one-sided. 1 for
 * no gain. Pure.
 */
export const chanceOfGain = (input: { readonly candidate: number; readonly current: number; readonly samples: number }): number => {
  const { candidate, current, samples } = input;
  if (candidate <= current) return 1;
  const passes = candidate + current;
  const logChoose = (n: number, k: number) => { let r = 0; for (let i = 1; i <= k; i++) r += Math.log(n - k + i) - Math.log(i); return r; };
  const all = logChoose(2 * samples, passes);
  let p = 0;
  for (let k = candidate; k <= Math.min(samples, passes); k++) p += Math.exp(logChoose(samples, k) + logChoose(samples, passes - k) - all);
  return Math.min(1, p);
};

type JudgedReply = { readonly caseId: string; readonly version: number; readonly pass: boolean; readonly score: number };

/**
 * How a candidate compares with the current text on one case, over the replies both have, each version's in the order
 * written (sample order). Passing two or more fewer of the first `SAMPLES` loses the case. Passing one fewer is undecided
 * until both have more replies; with more, it loses only when chance alone gives the current text's lead less often than
 * `REGRESSION_CHANCE`. Pure.
 */
const compareOnCase = (input: { readonly current: ReadonlyArray<JudgedReply>; readonly candidate: ReadonlyArray<JudgedReply> }): 'loses' | 'undecided' | 'holds' => {
  const both = Math.min(input.current.length, input.candidate.length);
  const passed = (replies: ReadonlyArray<JudgedReply>) => replies.slice(0, both).filter((r) => r.pass).length;
  const current = passed(input.current);
  const candidate = passed(input.candidate);
  if (candidate >= current) return 'holds';
  if (both > SAMPLES) return chanceOfGain({ candidate: current, current: candidate, samples: both }) < REGRESSION_CHANCE ? 'loses' : 'holds';
  return current - candidate >= 2 ? 'loses' : 'undecided';
};

/**
 * The replies to write so every undecided case (`compareOnCase`) can be decided: each such case up to `SAMPLES` +
 * `MORE_SAMPLES` replies, under the current text and under each candidate undecided on it. Pure.
 */
export const moreRepliesNeeded = (judged: ReadonlyArray<JudgedReply>): ReadonlyArray<MoreReplies> => {
  const to = SAMPLES + MORE_SAMPLES;
  const countOf = (version: number, caseId: string) => judged.filter((j) => j.version === version && j.caseId === caseId).length;
  const ranked = rank({ judged });
  const versions = [...new Set(judged.map((j) => j.version))].filter((v) => v !== 0).sort((a, b) => a - b);
  const pairs = versions.flatMap((version) => (ranked.versions.find((r) => r.version === `candidate ${version}`)?.undecided ?? []).map((caseId) => ({ caseId, version })));
  const wanted = [...new Set(pairs.map((p) => p.caseId))].map((caseId) => ({ caseId, version: 0 })).concat(pairs);
  return wanted.flatMap((w) => (countOf(w.version, w.caseId) < to ? [{ caseId: w.caseId, version: w.version, from: countOf(w.version, w.caseId), to }] : []));
};

/**
 * Each version's passes, the cases it loses to the current text, and the winner. A version loses a case when it passes
 * fewer of that case's replies than the current text (`compareOnCase`): counting a case passed only when most of its
 * replies pass let a candidate passing none of a case's two replies install over a current text passing one (senior-swe,
 * 2026-12-08, 6 of 12 replies against 7). A one-reply gap in two replies is undecided, never a win, until more replies
 * decide it: the judge splits the current text's own two replies on 14% of cases. Passes, score and the gain line count
 * each case's first `SAMPLES` replies only, so the replies written to decide a case change nothing else. Pure.
 */
export const rank = (input: {
  readonly judged: ReadonlyArray<JudgedReply>;
  /** Each candidate's synced words after it, by version: of candidates equal on passes and score, the shortest wins. */
  readonly wordsAfter?: ReadonlyMap<number, number>;
}) => {
  const { judged } = input;
  const wordsOf = (version: number) => input.wordsAfter?.get(version) ?? Number.POSITIVE_INFINITY;
  const versions = [...new Set(judged.map((j) => j.version))].sort((a, b) => a - b);
  const caseIds = [...new Set(judged.map((j) => j.caseId))];
  const allOf = (version: number, caseId: string) => judged.filter((j) => j.version === version && j.caseId === caseId);
  const samplesOf = (version: number, caseId: string) => allOf(version, caseId).slice(0, SAMPLES);
  const passedReplies = (version: number, caseId: string) => samplesOf(version, caseId).filter((s) => s.pass).length;
  const passesCase = (version: number, caseId: string) => passedReplies(version, caseId) * 2 > samplesOf(version, caseId).length;
  const allPassed = (version: number) => caseIds.reduce((n, c) => n + passedReplies(version, c), 0);
  const allSamples = (version: number) => caseIds.reduce((n, c) => n + samplesOf(version, c).length, 0);
  const casesWhere = (version: number, outcome: 'loses' | 'undecided') =>
    version === 0 ? [] : caseIds.filter((c) => compareOnCase({ current: allOf(0, c), candidate: allOf(version, c) }) === outcome);
  const rows = versions.map((v) => ({
    version: v === 0 ? 'current' : `candidate ${v}`,
    passes: caseIds.filter((c) => passesCase(v, c)).length,
    of: caseIds.length,
    score: caseIds.reduce((s, c) => s + samplesOf(v, c).reduce((t, j) => t + j.score, 0), 0),
    losesTo: casesWhere(v, 'loses'),
    undecided: casesWhere(v, 'undecided'),
  }));
  const ownCase = caseIds.find((c) => c.startsWith('this item'));
  const eligible = versions.filter((v) => {
    const row = rows[versions.indexOf(v)]!;
    return v !== 0 && row.losesTo.length === 0 && row.undecided.length === 0 && (ownCase === undefined || passesCase(v, ownCase));
  });
  const best = eligible.sort((a, b) => rows[versions.indexOf(b)]!.passes - rows[versions.indexOf(a)]!.passes || rows[versions.indexOf(b)]!.score - rows[versions.indexOf(a)]!.score || wordsOf(a) - wordsOf(b))[0];
  const why = best === undefined
    ? `no candidate passes the item's own case without failing a case the current text passes (${rows.map((r) => `${r.version}: ${r.passes}/${r.of}`).join(', ')})`
    : `candidate ${best} passes ${rows[versions.indexOf(best)]!.passes} of ${caseIds.length} cases, the current text ${rows[0]!.passes}`
      + `; replies ${allPassed(best)} of ${allSamples(best)} against ${allPassed(0)} of ${allSamples(0)}, a gain chance gives ${Math.round(100 * chanceOfGain({ candidate: allPassed(best), current: allPassed(0), samples: allSamples(0) }))}% of the time`;
  return { versions: rows, winner: best ?? null, why };
};
