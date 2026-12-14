/**
 * SKILL REFINEMENT: ONE RUN PER FEEDBACK ITEM, EACH STEP A FRESH, SMALL CALL.
 *
 *   Pick              takes the head of the intake's queue.
 *   Calibrate judge   Jev, the judge of reply cases, grades the original replies Alex objected to (and the one he called
 *                     good) once per judge version; agreeing with him less often than the Opus judge did ends the run here.
 *   Classify          Jev names the skill section the item is about, and whether it is new, a repeat or a correction;
 *                     a section that points to another skill's section for the rule is asked again with those sections.
 *   Draft             the generative model reads only that skill (with its line budget, where it states a cap), its
 *                     example names, its rules for changing skills and the item, and writes candidate edits, the item's
 *                     example and its A/B case. A candidate applies when its edits do, and every sentence it takes out
 *                     that no synced skill holds after it is still required by its new text or explicitly superseded in the item.
 *   Choose examples   each A/B case records the section that owns its failure (Classify's, for a case a run wrote); the
 *                     changed section's cases, and the item's own, are tested. Jev places only a case with no section
 *                     recorded, or whose section is gone, and the answer is written into the case file.
 *   Retire cases      Jev answers, for each chosen case, whether the item's own words contradict what the case expects; a
 *                     case they do is moved to the retired cases with the item, its date and his words, and is not tested.
 *   A/B               for each chosen case, the generative model writes the reply under the current text and under
 *                     each candidate, two samples each.
 *   Judge             each reply goes to its case kind's judge: an action case to the Opus judge, a reply case to Jev;
 *                     candidates are ranked by their passes.
 *   Install           the best candidate that fails no case the current text passes is written to the synced skill,
 *                     rebased on any edit made to it since Draft, then skill-sync's synced list must show the skill
 *                     edited after the install.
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
import { Jev, type YesNoQuestion } from '../jev/interface';
import { jsonIn, Writer, type IWriter, type WriterBackend, type WriterSpend, type Written } from '../writer/interface';
import { spendsOnFailure, unavailable, type WriterSelection } from '../../writer/selection';
import { applyEdits, lineBudgetOf, pointedSections, sentencesRemoved, shaOf, SkillFiles, type SkillSection } from '../skills/skill-text';
import { actionJudgePrompt, actionJudgeRetryPrompt, actionPasses, ActionVerdict, type CaseSection, caseSummary, EvalCase, judgeOf, judgeQuestions, judgeState, judgeVersion, nextCaseFile, readCase, readCaseFiles, readCases, recordCaseSection, REPLY_CRITERIA, retireCase, verdictOf, writerPrompt, writerSystem } from '../evals/cases';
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
/** Candidate edits drafted per item. */
export const CANDIDATES = 2;
/** Draft's tries per run: the first, and one more that reads why the first one's replies failed. */
export const DRAFT_ROUNDS = 2;
/** Writer calls at once. */
const WRITERS_AT_ONCE = 4;
/** Installs per run on the skill's latest text, when an edit lands while one is being written or replaces it afterwards. */
const INSTALL_TRIES = 3;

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
const ReplacementAuthorization = Schema.Struct({ removed: Schema.String, quote: Schema.String });
/**
 * A sentence a candidate deleted without his yes, whole, for Draft's next round: with the quote of his that contradicts
 * it when Jev found one, whose replacement still dropped a requirement the quote does not cover.
 */
const RejectedRule = Schema.Struct({ removed: Schema.String, contradictedBy: Schema.optionalKey(Schema.String) });
const Drafted = Schema.Struct({
  skill: Schema.String, draftedOn: Schema.String, file: Schema.String,
  candidates: Schema.Array(Schema.Struct({ summary: Schema.String, applies: Schema.Boolean, why: Schema.String, authorizations: Schema.optionalKey(Schema.Array(ReplacementAuthorization)), rejected: Schema.optionalKey(Schema.Array(RejectedRule)) })),
  costUsd: Schema.Finite,
});
/** The cases chosen, of how many, and how many of those Jev placed in this run (none recorded before 0.20.0). */
const Chosen = Schema.Struct({ cases: Schema.Array(Schema.String), considered: Schema.Finite, placed: Schema.optionalKey(Schema.Finite) });
const Retired = Schema.Struct({
  retired: Schema.Array(Schema.Struct({ case: Schema.String, file: Schema.String, contradicts: Schema.Finite })),
  kept: Schema.Array(Schema.String),
  quote: Schema.String,
});
const Calibration = Schema.Struct({
  fingerprint: Schema.String, agreed: Schema.Finite, graded: Schema.Finite, opusAgreed: Schema.Finite, opusGraded: Schema.Finite,
  actionAgreed: Schema.Finite, actionGraded: Schema.Finite, actionBaselineAgreed: Schema.Finite, actionBaselineGraded: Schema.Finite,
  usable: Schema.Boolean, file: Schema.String,
});
const Replies = Schema.Struct({ file: Schema.String, replies: Schema.Finite, costUsd: Schema.Finite, writer: Schema.optionalKey(Schema.String), reused: Schema.optionalKey(Schema.Boolean) });
const Ranked = Schema.Struct({
  file: Schema.String,
  versions: Schema.Array(Schema.Struct({ version: Schema.String, passes: Schema.Finite, of: Schema.Finite, score: Schema.Finite, losesTo: Schema.Array(Schema.String) })),
  winner: Schema.NullOr(Schema.Finite),
  why: Schema.String,
});
/**
 * The outcome 0.10.4 to 0.14.0 noted, blocking the item's task, when the current skill failed the item's own case. Every
 * feedback item is one the current skill fails, so from 2026-12-02 to 2026-12-05 it held nearly all of them and none
 * installed. No run notes it now; a task still blocked on it is requeued at once (`retryFallsDue`).
 */
const HELD_BASELINE = "A/B held: the current skill did not pass the item's own case";
const InstalledStep = Schema.Struct({ skill: Schema.String, wordsBefore: Schema.Finite, wordsAfter: Schema.Finite, files: Schema.Array(Schema.String), rebased: Schema.Boolean, syncListLine: Schema.String });
export const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean });
export type Outcome = typeof Outcome.Type;

/** What Draft writes for one item, as the model returns it. */
const DraftReply = Schema.Struct({
  candidates: Schema.Array(Schema.Struct({ summary: Schema.String, edits: Schema.Array(Schema.Struct({ find: Schema.String, replace: Schema.String })), authorization_quotes: Schema.optionalKey(Schema.Array(Schema.String)) })),
  history: Schema.String,
  example: Schema.Struct({ name: Schema.String, text: Schema.String }),
  eval_case: Schema.Struct({ his_question: Schema.String, original_reply: Schema.String, his_reaction: Schema.String, state_before: Schema.Array(Schema.String), wanted: Schema.String, went_wrong: Schema.String }),
});
type DraftReply = typeof DraftReply.Type;
/** What a later round of Draft writes: new candidates for the same case. */
const RevisedCandidates = Schema.Struct({ candidates: DraftReply.fields.candidates });

const writeJson = (file: string, value: unknown) => Effect.sync(() => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 1)); });
const readJson = <A>(file: string) => Effect.sync(() => JSON.parse(fs.readFileSync(file, 'utf8')) as A);

const stepModels = new WeakMap<object, Set<string>>();
const namesOnStep = (step: object, model: string) => {
  const names = stepModels.get(step) ?? new Set<string>();
  names.add(model);
  stepModels.set(step, names);
  return [...names].join(', ');
};

/** Puts one model call's spend on the step's record as it lands. */
const recordWriterSpend = (id: string, spend: WriterSpend) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => {
  step.usage(spend.tool === undefined ? id : id + ' [' + spend.tool + ']', namesOnStep(step, spend.tool === undefined ? spend.model : spend.tool + ' (' + spend.model + ')'), { input_tokens: spend.inputTokens, cache_read_input_tokens: spend.cacheReadTokens, cache_creation_input_tokens: spend.cacheWriteTokens, output_tokens: spend.outputTokens });
}));
const writeWithSpend = (writer: IWriter, id: string, input: Parameters<IWriter['write']>[0]) => Effect.gen(function* () {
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

const recordJevSpend = (id: string, model: string, inputTokens: number, outputTokens: number) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => {
  step.usage(id, namesOnStep(step, model), { input_tokens: inputTokens, output_tokens: outputTokens });
}));

/** How likely Jev must find it that a removed sentence's requirement is still stated, for the change to keep it. */
const KEPT_REQUIREMENT_CUT = 0.5;
/**
 * How likely Jev must find it that the item's own words contradict what a case expects, for the case to be retired: the
 * bar Draft holds a quote to before it may replace a rule (`DIRECT_CONFLICT_CUT`), since retiring a case lets a change
 * through that the case would have stopped.
 */
const RETIRE_CUT = 0.8;

// Task 277's live controls: the quote stated a direct conflict in both. Jev scored the scoped
// replacement 0.82 for retaining unrelated requirements, and the overbroad replacement 0.23.
const DIRECT_CONFLICT_CUT = 0.8;
const SCOPED_REPLACEMENT_CUT = 0.7;

const checkCandidate = (input: {
  readonly current: string;
  readonly elsewhere: string;
  readonly itemText: string;
  readonly candidate: DraftReply['candidates'][number];
}) => Effect.gen(function* () {
  const { edits, authorization_quotes } = input.candidate;
  const applied = applyEdits(input.current, edits);
  if (Result.isFailure(applied)) return { applies: false, why: applied.failure };
  const removed = sentencesRemoved({ before: input.current, after: applied.success, elsewhere: input.elsewhere });
  if (removed.length === 0) return { applies: true, why: 'applies' };

  const quotes = [...new Set(authorization_quotes ?? [])].filter((quote) => quote.trim() !== '' && input.itemText.includes(quote));
  const questions: Record<string, YesNoQuestion> = {};
  for (const [j, quote] of quotes.entries()) {
    questions[`attributed_${j}`] = { type: 'noul', instructions: {
      question: 'Does the feedback directly attribute these exact words to Alex, rather than offering an agent’s paraphrase or inference?',
      quote,
    } };
  }
  for (const [i, sentence] of removed.entries()) {
    questions[`kept_${i}`] = { type: 'noul', instructions: { question: 'Does the text that replaced them still require what this removed sentence requires?', focus: sentence } };
    for (const [j, quote] of quotes.entries()) {
      questions[`conflicts_${i}_${j}`] = { type: 'noul', instructions: {
        question: 'Does this quote state a behavioral instruction from Alex that directly contradicts a requirement in the removed sentence? A question, vague complaint, or general approval alone is insufficient.',
        quote, removed_sentence: sentence,
      } };
      questions[`scoped_${i}_${j}`] = { type: 'noul', instructions: {
        question: 'Does the replacement implement the conflicting instruction in the quote and still require every other behavior required by the removed sentence? The quote authorizes only what it directly contradicts.',
        quote, removed_sentence: sentence,
      } };
    }
  }
  const jev = yield* Jev;
  const asked = yield* jev.ask({
    state: {
      removed_sentences: removed,
      text_that_replaced_them: edits.map((e) => e.replace).join('\n\n'),
      ...(quotes.length === 0 ? {} : { feedback_item: input.itemText }),
    },
    questions,
  });
  yield* recordJevSpend('draft kept rules', asked.model, asked.inputTokens, asked.outputTokens);
  const lost: string[] = [];
  const rejected: Array<typeof RejectedRule.Type> = [];
  const authorizations: Array<typeof ReplacementAuthorization.Type> = [];
  for (const [i, sentence] of removed.entries()) {
    if ((asked.answers[`kept_${i}`] ?? 0) >= KEPT_REQUIREMENT_CUT) continue;
    const quote = quotes.find((_, j) =>
      (asked.answers[`attributed_${j}`] ?? 0) > 0.5
      && (asked.answers[`conflicts_${i}_${j}`] ?? 0) >= DIRECT_CONFLICT_CUT
      && (asked.answers[`scoped_${i}_${j}`] ?? 0) >= SCOPED_REPLACEMENT_CUT,
    );
    if (quote !== undefined) {
      authorizations.push({ removed: sentence, quote });
      continue;
    }
    lost.push(sentence);
    const contradictedBy = quotes.find((_, j) => (asked.answers[`attributed_${j}`] ?? 0) > 0.5 && (asked.answers[`conflicts_${i}_${j}`] ?? 0) >= DIRECT_CONFLICT_CUT);
    rejected.push(contradictedBy === undefined ? { removed: sentence } : { removed: sentence, contradictedBy });
  }
  if (lost.length > 0) return { applies: false, why: `it deletes a rule no synced skill states after it, which needs his yes: "${lost[0]}"${lost.length > 1 ? ` and ${lost.length - 1} more` : ''}`, authorizations, rejected };
  return { applies: true, why: 'applies', authorizations };
});

/**
 * The candidates A/B tests: those Draft found may be tested, as edits of the skill's text now, each under the number Draft
 * gave it (`version`), which Judge ranks it by and Install takes the winner by, whichever others stop applying. Pure.
 */
const testedVersions = (input: { readonly reply: DraftReply; readonly drafted: typeof Drafted.Type; readonly current: string }) =>
  input.reply.candidates.flatMap((c, i) => {
    if (input.drafted.candidates[i]?.applies !== true) return [];
    const applied = applyEdits(input.current, c.edits);
    return Result.isSuccess(applied) ? [{ candidate: c, version: i + 1, text: applied.success }] : [];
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
 * THE EXAMPLES OF THE CHANGED RULE: the cases whose recorded section is the one the item changes (the item's own case is
 * added by A/B). Asked as "does this rule govern it?", Jev said yes to 51 of 102 cases for one rule (2026-11-16), which
 * would have cost about $21 of A/B for one item. A case records its section in its own file, which syncs: Install writes
 * Classify's, and a case with none, or whose section is no longer in the skills (an edit removed or renamed it), is placed
 * once by Jev (`placeCase`) and its answer written back, so every machine reads it and none asks again. A case whose
 * section still exists keeps it, however the section's text changes. Before 0.20.0 each machine kept its own answers,
 * keyed by every section's opening, so any install that touched one asked every case again.
 */
export const chooseExamples = (input: { readonly section: string; readonly casesFolder: string }) => Effect.gen(function* () {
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
  return { cases: owners.filter((o) => o.section === input.section).map((o) => o.id), considered: cases.length, placed: owners.filter((o) => o.placed).length };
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
}

/** Draft's system prompt: the rules for changing skills, from the skill that owns them. Pure. */
export const draftSystem = (howToChange: string): string =>
  `You maintain Alex's skills: the rules every agent working for him loads. You change one skill's text for one piece of his feedback. These are the rules for changing skills, from the skill that owns them (${OWNING_SKILL}):\n\n${howToChange}`;

const draftContext = (input: DraftInput): ReadonlyArray<string> => [
  `The feedback item, as the agent that received it handed it over:\n${input.itemText}`,
  `Jev classified it as about "${input.section}" (confidence ${input.sectionConfidence.toFixed(2)}), kind: ${input.kind}.`,
  input.notes.length > 0 ? `Earlier tries on this item, and why they ended:\n${input.notes}` : '',
  `The skill's example files, by name: ${input.examples.join(', ')}`,
  `The skill ${input.skill}'s whole text now:\n<<<SKILL\n${input.skillText}\nSKILL>>>`,
  lineBudgetLine(input.skillText),
];

const CANDIDATE_JSON = '{"summary": "the rule change in one sentence", "edits": [{"find": "...", "replace": "..."}], "authorization_quotes": []}';
const EDITS_ASKED = 'each a list of exact replacements in that text: "find" must be copied exactly from the text and occur once.';

const AUTHORIZATION_ASKED = 'Keep every requirement except what Alex’s own words in this item directly contradict. Those words are his yes to replace the conflicting requirement. Replace it everywhere the target skill requires it, preserve the other clauses, and copy the exact authorizing words into authorization_quotes. Use an empty list if the change preserves every requirement. An agent’s paraphrase or general complaint is insufficient.';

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
 * Every rule a candidate was refused for deleting, whole, each with what lets the next candidate keep it: with no quote of
 * his against it, the sentence stays as it is; with one, only what the quote contradicts may change. Pure.
 */
const rejectedRules = (rejected: ReadonlyArray<typeof RejectedRule.Type>): string => rejected.length === 0 ? '' : `
   It was refused for deleting these ${rejected.length} rules, which no synced skill states after it:${rejected.map((r, k) => r.contradictedBy === undefined
    ? `\n   ${k + 1}. "${r.removed}" No words of his in the item contradict it: keep this sentence as it is.`
    : `\n   ${k + 1}. "${r.removed}" His words "${r.contradictedBy}" contradict part of it: change only that part, and keep every other requirement of the sentence in the text that replaces it.`).join('')}`;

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
    + ` Find the rules in the skill text that produce the failures, and write ${CANDIDATES} new candidate changes that remove them, ${EDITS_ASKED}`,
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
  const DRAFT = defineStep({ name: 'Draft', runs: 'agentic', at, description: 'The generative model drafts candidate edits from the target skill, its example names and the item.', success: Drafted, reason: (d) => `${d.candidates.filter((c) => c.applies).length} of ${d.candidates.length} candidates apply` });
  const CHOOSE = defineStep({ name: 'Choose examples', runs: 'agentic', model: deps.models.jev, at, description: 'Reads the section each A/B case records as its owner (Jev places a case with none, or whose section is gone, and writes it back); the cases the changed section owns are tested.', success: Chosen, reason: (c) => `${c.cases.length} of ${c.considered} cases${(c.placed ?? 0) === 0 ? '' : `, ${c.placed} placed by Jev`}` });
  const RETIRE = defineStep({ name: 'Retire cases', runs: 'agentic', model: deps.models.jev, at, description: 'Jev answers, for each chosen case, whether the item\'s own words contradict what it expects; each one they do is moved to the retired cases and not tested.', success: Retired, reason: (r) => `${r.retired.length} of ${r.retired.length + r.kept.length} cases retired` });
  const CALIBRATE = defineStep({ name: 'Calibrate judge', runs: 'agentic', shared: true, at, description: 'Once per judge version: Jev grades the original reply cases and the Opus judge the action originals; a judge below its baseline is not used.', success: Calibration, reason: (c) => calibrationLine(c) });
  const AB = defineStep({ name: 'A/B', runs: 'agentic', at, description: 'The generative model writes each chosen case under the current text and each candidate.', success: Replies, reason: (r) => `${r.replies} replies, $${r.costUsd.toFixed(2)}` });
  const JUDGE = defineStep({ name: 'Judge', runs: 'agentic', at, description: 'Each reply is judged by its case kind\'s judge (an action case by the Opus judge, a reply case by Jev), and the candidates are ranked.', success: Ranked, reason: (r) => r.why });
  const INSTALL = defineStep({ name: 'Install', runs: 'agentic', model: deps.models.jev, at, description: 'Writes the winner to the synced skill, rebased on any edit made since Draft (Jev re-checks a rebased change for deleted rules), and checks that the synced list shows it.', success: InstalledStep, writes: [], reason: (i) => i.syncListLine });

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
    const target = yield* files.skillText(input.classified.skill);
    const howToChange = (yield* files.skillText(OWNING_SKILL)).text;
    const context: DraftInput = {
      itemText: yield* deps.intake.text(input.item),
      section: input.classified.section, sectionConfidence: input.classified.sectionConfidence, kind: input.classified.kind,
      notes: yield* Effect.orElseSucceed(deps.platform.tasks.notesForAgent({ workflow: WORKFLOW, item: input.item }), () => ''),
      examples: yield* files.exampleNames(input.classified.skill),
      skill: input.classified.skill, skillText: target.text,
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
    const elsewhere = (yield* files.sections()).filter((x) => x.skill !== input.classified.skill).map((x) => x.text).join('\n');
    const file = path.join(runFolder(deps.folders, input.run), roundFile('draft', input.round));
    const draftRecord = { ...reply, skill: input.classified.skill, draftedOn: target.sha, raw: written.text };
    const candidates = yield* Effect.forEach(reply.candidates, (candidate) => Effect.map(
      checkCandidate({ current: target.text, elsewhere, itemText: context.itemText, candidate }),
      (checked) => ({ summary: candidate.summary, ...checked }),
    )).pipe(Effect.tapError(() => writeJson(file, draftRecord)));
    yield* writeJson(file, { ...draftRecord, checks: candidates });
    return { skill: input.classified.skill, draftedOn: target.sha, file, costUsd: written.spend.costUsd, candidates };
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

  /** Every (case, version, sample) to write: version 0 is the current text, then each candidate that applies under its number from Draft. */
  const abJobs = (input: { readonly reply: DraftReply; readonly drafted: typeof Drafted.Type; readonly current: string; readonly cases: ReadonlyArray<typeof EvalCase.Type> }) => {
    const versions = [{ version: 0, text: input.current }, ...testedVersions(input)];
    return input.cases.flatMap((c) => versions.flatMap(({ version, text }) => Array.from({ length: SAMPLES }, (_, sample) => ({ c, version, text, sample }))));
  };

  type WrittenReply = { readonly case: typeof EvalCase.Type; readonly version: number; readonly sample: number; readonly reply: string; readonly costUsd: number };

  /** A/B for one round; given an earlier round's replies, the current text's are taken from them, not written again. */
  const ab = (input: { readonly run: string; readonly drafted: typeof Drafted.Type; readonly chosen: typeof Chosen.Type; readonly item: string; readonly round: number; readonly currentTextReplies: string | null; readonly previousWriter?: string }) => Effect.gen(function* () {
    const writer = yield* Writer;
    const reply = yield* readJson<DraftReply>(input.drafted.file);
    const current = (yield* (yield* SkillFiles).skillText(input.drafted.skill)).text;
    const all = yield* readCases(evalCasesFolder(deps.folders));
    const cases = [...all.filter((c) => input.chosen.cases.includes(c.id)), itemCase(reply, `this item (${input.item})`)];
    const compared = (selected: IWriter, tool?: string) => Effect.gen(function* () {
      const reuse = input.currentTextReplies !== null && tool === input.previousWriter;
      const reused = reuse ? (yield* readJson<ReadonlyArray<WrittenReply>>(input.currentTextReplies!)).filter(w => w.version === 0) : [];
      const jobs = abJobs({ reply, drafted: input.drafted, current, cases }).filter(j => reused.length === 0 || j.version !== 0);
      const written = yield* batch(jobs, j => Effect.map(
        writeWithSpend(selected, `${input.round === 1 ? '' : `round ${input.round} `}${j.c.id} v${j.version} s${j.sample}`, { system: writerSystem(input.drafted.skill, j.text), prompt: writerPrompt(j.c) }),
        (w: Written) => ({ case: j.c, version: j.version, sample: j.sample, reply: w.text, costUsd: w.spend.costUsd }),
      ));
      return { reused, written, ...(tool === undefined ? {} : { writer: tool }) };
    });
    const { reused, written, writer: comparedOn } = deps.writers === undefined
      ? yield* compared(writer)
      : yield* deps.writers.run(backend => compared(backend, backend.tool));

    const file = path.join(runFolder(deps.folders, input.run), roundFile('replies', input.round));
    yield* writeJson(file, [...reused, ...written]);
    return { file, replies: written.length, ...(comparedOn === undefined ? {} : { writer: comparedOn }), reused: reused.length > 0, costUsd: written.reduce((s, w) => s + w.costUsd, 0) };
  });

  /**
   * Ranks the versions by passes. A candidate wins only if it fails no case the current text passes (a case passes for a
   * version when most of its samples pass) and passes the item's own case; of those, the most passes wins.
   */
  const judge = (input: { readonly run: string; readonly replies: typeof Replies.Type; readonly round: number; readonly currentTextVerdicts: string | null }) => Effect.gen(function* () {
    const jev = yield* Jev;
    const written = yield* readJson<ReadonlyArray<WrittenReply>>(input.replies.file);
    // An earlier round's verdicts on the current text's replies stand: those replies are the same ones.
    const reused = input.currentTextVerdicts === null ? [] : (yield* readJson<{ readonly judged: ReadonlyArray<Judged> }>(input.currentTextVerdicts)).judged.filter((j) => j.version === 0);
    const active = written.filter(w => reused.length === 0 || w.version !== 0);
    const actionCases = active.filter(w => judgeOf(w.case) === 'opus');
    const replyCases = active.filter(w => judgeOf(w.case) === 'jev');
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
    const fresh = [...replies, ...actions.verdicts];
    const judged = [...reused, ...fresh];
    const ranked = rank(judged);
    const file = path.join(runFolder(deps.folders, input.run), roundFile('judged', input.round));
    yield* writeJson(file, { judged, ranked });
    // The outcome note the next Draft of this item reads: with no winner, why each failing reply failed, so it can aim there.
    const failures = failureReasons(judged);
    const result = ranked.winner === null && failures.length > 0 ? `${ranked.why}. Why replies failed: ${failures.join(' | ')}` : ranked.why;
    const why = actions.calibration === '' ? result : actions.calibration + '. ' + result;
    return { file, ...ranked, why };
  });

  /**
   * Installs the winner on the skill's text as it is now, which may hold edits made since Draft read it (here, or pulled
   * from another machine): the winner's exact replacements are applied to that text, so every edit outside the lines it
   * replaces is kept. On rebased text the rule-deletion check runs again. An edit landing during the install, or one from
   * another machine replacing it afterwards, rebases it again, up to `INSTALL_TRIES` times. A winner whose lines another
   * edit has changed no longer applies, and the item's next run drafts on the new text.
   */
  const install = (input: { readonly item: string; readonly run: string; readonly classified: typeof Classified.Type; readonly drafted: typeof Drafted.Type; readonly winner: number }) => Effect.gen(function* () {
    const files = yield* SkillFiles;
    const reply = yield* readJson<DraftReply>(input.drafted.file);
    const winner = reply.candidates[input.winner - 1];
    if (winner === undefined) return yield* Effect.fail(`Draft wrote no candidate ${input.winner}`);
    // Chosen once, so a retry rewrites this case instead of taking the next free number.
    const retiredFolder = retiredCasesFolder(deps.folders);
    const caseFile = nextCaseFile([...fs.readdirSync(evalCasesFolder(deps.folders)), ...(fs.existsSync(retiredFolder) ? fs.readdirSync(retiredFolder) : [])]);
    // The case records where Classify placed its item, so Choose examples reads its owner on every machine without asking Jev.
    const section: CaseSection = { skill: input.classified.skill, label: input.classified.section, by: 'Classify', confidence: input.classified.sectionConfidence };
    const evalCase = { ...itemCase(reply, caseFile.replace(/\.json$/, '')), section };
    for (let tries = 1; ; tries++) {
      const current = yield* files.skillText(input.drafted.skill);
      const rebased = current.sha !== input.drafted.draftedOn;
      const applied = rebased
        ? yield* checkCandidate({ current: current.text, elsewhere: (yield* files.sections()).filter((x) => x.skill !== input.drafted.skill).map((x) => x.text).join('\n'), itemText: yield* deps.intake.text(input.item), candidate: winner })
        : { applies: true, why: 'applies', authorizations: input.drafted.candidates[input.winner - 1]?.authorizations };
      if (!applied.applies) return yield* Effect.fail(`skill ${input.drafted.skill} changed since Draft, and the winner, candidate ${input.winner}, no longer applies to it: ${applied.why}`);
      const newText = Result.getOrThrow(applyEdits(current.text, winner.edits));
      const before = Date.now();
      const attempt = yield* Effect.result(Effect.gen(function* () {
        const installed = yield* files.install({ skill: input.drafted.skill, onSha: current.sha, newText, history: reply.history, example: reply.example, evalCase: { file: caseFile, json: JSON.stringify(evalCase, null, 1) } });
        const syncListLine = yield* files.confirmSynced({ skill: input.drafted.skill, since: before, afterSha: installed.afterSha });
        return { installed, syncListLine };
      }));
      if (Result.isFailure(attempt)) {
        if (attempt.failure._tag === 'SkillChangedError' && tries < INSTALL_TRIES) continue;
        return yield* Effect.fail(attempt.failure.reason);
      }
      const { installed, syncListLine } = attempt.success;
      yield* deps.intake.recordInstalled(input.item, { item: input.item, run: input.run, rule: winner.summary, authorizations: applied.authorizations ?? [], draftedOn: input.drafted.draftedOn, rebased, ...installed, syncListLine, at: new Date().toISOString() });
      return { skill: installed.skill, wordsBefore: installed.wordsBefore, wordsAfter: installed.wordsAfter, files: installed.files, rebased, syncListLine };
    }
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
    let chosen: typeof Chosen.Type | null = null;
    let previous: { readonly drafted: typeof Drafted.Type; readonly whyNoneWon: string } | null = null;
    // The current text's replies and verdicts, once a round has written them: a later round drafted on the same text compares against these.
    let currentText: { readonly sha: string; readonly replies: string; readonly verdicts: string; readonly writer?: string } | null = null;
    let outcome = '';
    for (let round = 1; round <= DRAFT_ROUNDS; round++) {
      // The first round's steps keep their plain names, so a run started before rounds existed resumes from its records.
      const call = round === 1 ? undefined : { call: round };
      const drafted: typeof Drafted.Type = yield* DRAFT.run(draft({ item, run, classified, round, previous }), call);
      if (!drafted.candidates.some((c) => c.applies)) {
        const why = drafted.candidates.map((c) => c.why).join('; ');
        outcome = `no candidate applies: ${why}`;
        previous = { drafted, whyNoneWon: `none applied: ${why}` };
        continue;
      }
      if (chosen === null) {
        const examples = yield* CHOOSE.run(chooseExamples({ section: classified.section, casesFolder: evalCasesFolder(deps.folders) }));
        const kept = yield* RETIRE.run(retire({ item, chosen: examples, drafted }));
        chosen = { ...examples, cases: kept.kept };
      }
      // Replies to a text that has changed since (another machine's edit pulled between rounds) are not this text's: written again.
      const reuse = currentText !== null && currentText.sha === drafted.draftedOn ? currentText : null;
      const replies: typeof Replies.Type = yield* AB.run(ab({ run, drafted, chosen, item, round, currentTextReplies: reuse === null ? null : reuse.replies, ...(reuse?.writer === undefined ? {} : { previousWriter: reuse.writer }) }), call);
      const ranked: typeof Ranked.Type = yield* JUDGE.run(judge({ run, replies, round, currentTextVerdicts: reuse === null || replies.reused === false ? null : reuse.verdicts }), call);
      if (ranked.winner !== null) {
        const installed = yield* INSTALL.run(install({ item, run, classified, drafted, winner: ranked.winner }));
        return { item, outcome: `installed in ${installed.skill} (${installed.wordsBefore} to ${installed.wordsAfter} words)${round === 1 ? '' : `, from draft ${round}`}`, finished: true };
      }
      outcome = `no candidate wins: ${ranked.why}`;
      previous = { drafted, whyNoneWon: ranked.why };
      currentText = { sha: drafted.draftedOn, replies: replies.file, verdicts: ranked.file, ...(replies.writer === undefined ? {} : { writer: replies.writer }) };
    }
    return { item, outcome: `after ${DRAFT_ROUNDS} drafts, ${outcome}`, finished: false };
  }));

  return { workflow, layer, retryFallsDue, steps: { PICK, CLASSIFY, DRAFT, CHOOSE, RETIRE, CALIBRATE, AB, JUDGE, INSTALL } };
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

/**
 * Each version's passes, the cases it loses to the current text, and the winner. A version loses a case when it passes
 * fewer of that case's replies than the current text: counting a case passed only when most of its replies pass let
 * a candidate passing none of a case's two replies install over a current text passing one (senior-swe, 2026-12-08,
 * 6 of 12 replies against 7). Pure.
 */
export const rank = (judged: ReadonlyArray<{ readonly caseId: string; readonly version: number; readonly pass: boolean; readonly score: number }>) => {
  const versions = [...new Set(judged.map((j) => j.version))].sort((a, b) => a - b);
  const caseIds = [...new Set(judged.map((j) => j.caseId))];
  const samplesOf = (version: number, caseId: string) => judged.filter((j) => j.version === version && j.caseId === caseId);
  const passedReplies = (version: number, caseId: string) => samplesOf(version, caseId).filter((s) => s.pass).length;
  const passesCase = (version: number, caseId: string) => passedReplies(version, caseId) * 2 > samplesOf(version, caseId).length;
  const allPassed = (version: number) => caseIds.reduce((n, c) => n + passedReplies(version, c), 0);
  const allSamples = (version: number) => caseIds.reduce((n, c) => n + samplesOf(version, c).length, 0);
  const rows = versions.map((v) => ({
    version: v === 0 ? 'current' : `candidate ${v}`,
    passes: caseIds.filter((c) => passesCase(v, c)).length,
    of: caseIds.length,
    score: judged.filter((j) => j.version === v).reduce((s, j) => s + j.score, 0),
    losesTo: v === 0 ? [] : caseIds.filter((c) => passedReplies(v, c) < passedReplies(0, c)),
  }));
  const ownCase = caseIds.find((c) => c.startsWith('this item'));
  const eligible = versions.filter((v) => v !== 0 && rows[versions.indexOf(v)]!.losesTo.length === 0 && (ownCase === undefined || passesCase(v, ownCase)));
  const best = eligible.sort((a, b) => rows[versions.indexOf(b)]!.passes - rows[versions.indexOf(a)]!.passes || rows[versions.indexOf(b)]!.score - rows[versions.indexOf(a)]!.score)[0];
  const why = best === undefined
    ? `no candidate passes the item's own case without failing a case the current text passes (${rows.map((r) => `${r.version}: ${r.passes}/${r.of}`).join(', ')})`
    : `candidate ${best} passes ${rows[versions.indexOf(best)]!.passes} of ${caseIds.length} cases, the current text ${rows[0]!.passes}`
      + `; replies ${allPassed(best)} of ${allSamples(best)} against ${allPassed(0)} of ${allSamples(0)}, a gain chance gives ${Math.round(100 * chanceOfGain({ candidate: allPassed(best), current: allPassed(0), samples: allSamples(0) }))}% of the time`;
  return { versions: rows, winner: best ?? null, why };
};
