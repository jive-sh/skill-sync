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
 *                     that no synced skill holds after it is still required by its new text, as Jev judges. Draft
 *                     checks that the current skill misses the feedback behavior and rewrites a case it already passes.
 *   Choose examples   Jev names the section that owns each A/B case's failure; the changed section's cases, and the
 *                     item's own, are tested.
 *   A/B               for each chosen case, the generative model writes the reply under the current text and under
 *                     each candidate, two samples each. Draft already checked the current skill on the feedback case.
 *   Judge             each reply goes to its case kind's judge: an action case to the action judge, a reply case to Jev.
 *                     An explicit destination change can retire a case after a passing control and a verified move.
 *                     Candidates are ranked by their passes.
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
 * reads them from it each run. Jev classifies case scope and verifies the reason a paired comparison failed.
 */
import { AgentStep, RUN_ENDS, RUN_STARTS, A_STEP_FAILS, type WorkflowPlatform } from '@jive-sh/workflow-platform';
import { Effect, Layer, Option, Result, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { Jev } from '../jev/interface';
import { isJevBillingFailure, type jevBilling } from '../jev/billing';
import { Writer, type IWriter, type WriterBackend, type WriterSpend, type Written } from '../writer/interface';
import { spendsOnFailure, unavailable, type WriterSelection } from '../../writer/selection';
import { applyEdits, lineBudgetOf, pointedSections, sectionsOf, sentencesRemoved, shaOf, skillSetSha, skillWords, wordBudgetOf, SkillFiles, type SkillEdit, type SkillSection } from '../skills/skill-text';
import { actionJudgePrompt, actionPasses, ActionVerdict, caseSummary, EvalCase, judgeOf, judgeQuestions, judgeState, judgeVersion, nextCaseFile, readCases, REPLY_CRITERIA, verdictOf, writerPrompt, writerSystem } from '../evals/cases';
import type { Intake } from '../feedback/intake';
import { evalCasesFolder, runFolder, type WorkflowFolders } from '../paths';
import { detectRuleRelations, findRelatedExcerpts } from './rule-relations';
import { replayPreservationCases, feedbackDate, findSupersession, quotedDirective, type Supersession } from './supersession';

import { checkSkillSetChange, isRoutingCompanion, measureSkillChange } from './skill-set-check';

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
const CASE_ATTEMPTS = 2;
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
  readonly billing: Pick<ReturnType<typeof jevBilling>, 'current' | 'recovery'>;
  readonly writers?: WriterSelection | undefined;
  /** The models the agent steps run on, as the platform records them: Jev for the steps only Jev answers, the writer for the rest. */
  readonly models: { readonly jev: string; readonly writer: string };
}

const Classified = Schema.Struct({ skill: Schema.String, section: Schema.String, sectionConfidence: Schema.Finite, kind: Schema.String, kindConfidence: Schema.Finite, jevModel: Schema.String });
const CaseVerdict = Schema.Struct({
  valid: Schema.Boolean, reason: Schema.String, grades: Schema.Array(ActionVerdict),
});
const Drafted = Schema.Struct({
  skill: Schema.String, draftedOn: Schema.String, file: Schema.String,
  candidates: Schema.Array(Schema.Struct({ summary: Schema.String, applies: Schema.Boolean, why: Schema.String, replaces: Schema.optionalKey(Schema.String) })),
  caseVerdict: Schema.optionalKey(CaseVerdict),
  caseReason: Schema.optionalKey(Schema.String),
  skillScope: Schema.optionalKey(Schema.String),
  costUsd: Schema.Finite,
  supersession: EvalCase.fields.supersession,
  supersessionScope: Schema.optionalKey(Schema.String),
});
const CaseReplay = Schema.Struct({ replies: Schema.Array(Schema.String) });
const DraftHistory = Schema.Struct({ drafted: Drafted, whyNoneWon: Schema.String });
const DraftRequest = Schema.Struct({
  item: Schema.String, run: Schema.String, classified: Classified, round: Schema.Number,
  previous: Schema.NullOr(DraftHistory),
});
const DraftStall = Schema.Struct({
  item: Schema.String, run: Schema.String, round: Schema.Number, attempts: Schema.Number,
  draftFile: Schema.String, verdict: CaseVerdict,
});
const Chosen = Schema.Struct({ cases: Schema.Array(Schema.String), considered: Schema.Finite });
// This explicit block predates input-based admission. The changed Draft rule supersedes it once.
const OBSOLETE_BASELINE_BLOCK = "A/B held: the current skill did not pass the item's own case";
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
  supersession: EvalCase.fields.supersession,
  pairedPreservation: Schema.optionalKey(Schema.Boolean),
  why: Schema.String,
});
const InstalledStep = Schema.Struct({ skill: Schema.String, wordsBefore: Schema.Finite, wordsAfter: Schema.Finite, files: Schema.Array(Schema.String), rebased: Schema.Boolean, syncListLine: Schema.String });
export const Outcome = Schema.Struct({ item: Schema.NullOr(Schema.String), outcome: Schema.String, finished: Schema.Boolean });
export type Outcome = typeof Outcome.Type;

/** What Draft writes for one item, as the model returns it. */
const DraftReply = Schema.Struct({
  candidates: Schema.Array(Schema.Struct({
    summary: Schema.String,
    replaces: Schema.optionalKey(Schema.String),
    edits: Schema.Array(Schema.Struct({ find: Schema.String, replace: Schema.String })),
    companion_edits: Schema.optionalKey(Schema.Array(Schema.Struct({
      skill: Schema.String,
      edits: Schema.Array(Schema.Struct({ find: Schema.String, replace: Schema.String })),
    }))),
  })),
  history: Schema.String,
  example: Schema.Struct({ name: Schema.String, text: Schema.String }),
  superseding_quote: Schema.optionalKey(Schema.String),
  superseding_behavior: Schema.optionalKey(Schema.String),
  eval_case: Schema.Struct({ his_question: Schema.String, original_reply: Schema.String, his_reaction: Schema.String, state_before: Schema.Array(Schema.String), wanted: Schema.String, went_wrong: Schema.String }),
});
type DraftReply = typeof DraftReply.Type;
/** What a later round of Draft writes: new candidates for the same case. */
const RevisedCandidates = Schema.Struct({ candidates: DraftReply.fields.candidates });

const jsonIn = (text: string): string => text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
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
 * Whether a drafted candidate may be tested and installed: its edits apply to the skill's text, and every sentence it
 * takes out that no synced skill holds after it is still required by the text that replaced it, as Jev judges. Deleting a
 * rule he set needs his yes (autonomous-skill-refinement § 3 rule 4); on 2026-11-20 a candidate that moved his numbering
 * rule out of senior-swe "with" an edit to agentic-collaboration installed the deletion alone, as a change to one skill does.
 */
const checkCandidate = (input: { readonly current: string; readonly elsewhere: string; readonly edits: ReadonlyArray<SkillEdit>; readonly supersession?: Supersession }) => Effect.gen(function* () {
  const applied = applyEdits(input.current, input.edits);
  if (Result.isFailure(applied)) return { applies: false, why: applied.failure };
  const removed = sentencesRemoved({ before: input.current, after: applied.success, elsewhere: input.elsewhere });
  if (removed.length === 0) return { applies: true, why: 'applies' };
  const jev = yield* Jev;
  const supersession = input.supersession;
  const asked = yield* jev.ask(supersession === undefined ? {
    state: {
      removed_sentences: removed,
      text_that_replaced_them: input.edits.map(e => e.replace).join('\n\n'),
    },
    questions: Object.fromEntries(removed.map((sentence, i) => [`kept_${i}`, {
      type: 'noul' as const,
      instructions: { question: 'Does the text that replaced them still require what this removed sentence requires?', focus: sentence },
    }])),
  } : {
    state: {
      explicit_new_order: supersession.rule.behavior ?? supersession.rule.text,
      revised_skill: applied.success,
    },
    questions: Object.fromEntries(removed.map((sentence, i) => [`kept_${i}`, {
      type: 'noul' as const,
      instructions: {
        question: 'After applying the explicit new order, are the remaining obligations in the quoted old sentence observed in the revised skill? Answer yes for a superseded requirement or a label with no independent remaining obligation. If the old sentence combines a superseded action with independent requirements, answer yes only if those independent requirements remain in the revised skill. Wording and references may change.',
        focus: sentence,
      },
    }])),
  });
  yield* recordJevSpend('draft kept rules', asked.model, asked.inputTokens, asked.outputTokens);
  let lost = removed.filter((_, i) => (asked.answers[`kept_${i}`] as number) < KEPT_REQUIREMENT_CUT);
  if (supersession !== undefined && lost.length > 0) {
    const comparable = lost.map(sentence => {
      const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? []);
      const original = words(sentence);
      const alternatives = applied.success.split('\n').filter(Boolean).map(text => ({
        text, score: [...words(text)].filter(word => original.has(word)).length,
      }));
      alternatives.sort((a, b) => b.score - a.score);
      return { sentence, replacement: alternatives[0]?.text ?? '' };
    });
    const narrow = yield* jev.ask({
      state: { explicit_new_order: supersession.rule.behavior ?? supersession.rule.text },
      questions: Object.fromEntries(comparable.map(({ sentence, replacement }, i) => [`kept_${i}`, {
        type: 'noul' as const,
        instructions: {
          question: 'Compare these two passages. Does the replacement keep each operative requirement except exactly the part made obsolete by the new order? A changed heading reference or destination is allowed. If any independent obligation disappears, answer no.',
          previous: sentence, replacement,
        },
      }])),
    });
    yield* recordJevSpend('recheck changed clauses', narrow.model, narrow.inputTokens, narrow.outputTokens);
    lost = lost.filter((_, i) => (narrow.answers[`kept_${i}`] as number) < KEPT_REQUIREMENT_CUT);
    if (lost.length > 0) {
      const exact = lost.filter(sentence => supersession.contradictions.some(conflict =>
        sentencesRemoved({ before: conflict.excerpt, after: '', elsewhere: '' }).includes(sentence),
      ));
      if (exact.length > 0) {
        const obsolete = yield* jev.ask({
          state: { new_order: supersession.rule.behavior ?? supersession.rule.text },
          questions: Object.fromEntries(exact.map((sentence, i) => [`obsolete_${i}`, {
            type: 'noul' as const,
            instructions: {
              question: 'Is the only obligation in this old sentence the behavior now prohibited by the new order? A detail about how or when to perform a prohibited action goes with that action. Say no if the sentence independently requires any other action or check.',
              previous: sentence,
            },
          }])),
        });
        yield* recordJevSpend('identify wholly superseded clauses', obsolete.model, obsolete.inputTokens, obsolete.outputTokens);
        const whollySuperseded = new Set(exact.filter((_, i) => (obsolete.answers[`obsolete_${i}`] as number) >= 0.8));
        lost = lost.filter(sentence => !whollySuperseded.has(sentence));
      }
    }
  }
  return lost.length === 0
    ? { applies: true, why: 'applies' }
    : { applies: false, why: `it deletes a rule no synced skill states after it, which needs his yes: "${lost[0]}"${lost.length > 1 ? ` and ${lost.length - 1} more` : ''}` };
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
 * The skill's line budget, for a skill that states a cap: told to Draft before it writes, since a candidate over the cap
 * is refused after it (every jive item ended "no candidate applies: the skill would have 218 lines, over its own cap of
 * 200", the skill already at 201). Pure.
 */
const lineBudgetLine = (text: string): string => {
  const words = wordBudgetOf(text);
  if (words !== undefined) return `This skill has ${skillWords(text)} body words against its declared budget of ${words}.`;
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
  readonly relatedExcerpts?: ReadonlyArray<{ readonly skill: string; readonly section: string; readonly excerpt: string }>;
}

/** Draft's system prompt: the rules for changing skills, from the skill that owns them. Pure. */
export const draftSystem = (howToChange: string): string =>
  `You maintain Alex's skills: the rules every agent working for him loads. Place each rule in its owning skill and update conflicting instructions in companion skills when the feedback supersedes them. These are the rules for changing skills, from the skill that owns them (${OWNING_SKILL}):\n\n${howToChange}`;

const draftContext = (input: DraftInput): ReadonlyArray<string> => [
  `The feedback item, as the agent that received it handed it over:\n${input.itemText}`,
  `Jev classified it as about "${input.section}" (confidence ${input.sectionConfidence.toFixed(2)}), kind: ${input.kind}.`,
  input.notes.length > 0 ? `Earlier tries on this item, and why they ended:\n${input.notes}` : '',
  `The skill's example files, by name: ${input.examples.join(', ')}`,
  `The skill ${input.skill}'s whole text now:\n<<<SKILL\n${input.skillText}\nSKILL>>>`,
  lineBudgetLine(input.skillText),
  'Keep the total body words across the skill set from growing. Keep a rule in one home and update the core routing row with any change to its skill description.',
  input.relatedExcerpts?.length ? `Relevant excerpts in other skills. Only update an excerpt whose instruction itself conflicts with this newer order; plain references can stay:\n${JSON.stringify(input.relatedExcerpts)}` : '',

  'An explicit newer order from Alex supersedes only the behavior it directly contradicts. Replace the old instruction in place and update any conflicting references. Keep all unrelated requirements in a mixed paragraph. Do not leave a competing rule beside the new one.',

];

const CANDIDATE_JSON = '{"summary": "the rule change in one sentence", "replaces": "exact old rule if superseding", "edits": [{"find": "...", "replace": "..."}], "companion_edits": [{"skill":"other skill", "edits":[{"find":"...", "replace":"..."}]}]}';
const EDITS_ASKED = 'each a list of exact replacements in that text: "find" must be copied exactly from the text and occur once.';

const caseWritingRules = [
  'Make the action case answerable: the replay writer sees only his_question and state_before and has no tools.'
    + ' Give it the request to act on, not a note saying the request is unavailable. In state_before, include any earlier requirements still in force and the concrete facts, figures or links it will need to act or reply without guessing.'
    + ' If the handoff lacks a necessary detail, use a clearly hypothetical fixture that exercises the same requirement. Keep fixture values out of the history and the example of what actually happened.'
    + ' Keep the expected behavior and the original mistake out of state_before. The judge gets those separately as wanted and went_wrong.',
  'The case tests the behavior his reaction is about, and nothing else. Set his_question at the moment that behavior is decided, and keep the task around it no bigger than that decision needs.'
    + ' Write wanted as only what his reaction asks for, in about his words: never a spec of the rest of the task (which files, how many tests, which fields), since the judge fails a reply on anything wanted lists.'
    + ' A reply that breaks his rule must fail it, and one that follows his rule must pass it whatever else it does well or badly.',
];

/** Draft's first prompt for an item: candidates, the history entry, the example and the item's A/B case. Pure. */
export const draftPrompt = (input: DraftInput): string => [
  ...draftContext(input),
  `Write ${CANDIDATES} different candidate changes, ${EDITS_ASKED}`
    + ' Also write the history entry for history.md (a "## " heading naming the rule, then his words, the date and what drew them), the example file (name and text: what happened, his words, why), and the A/B case for this instance as an action case.',
  ...caseWritingRules,
  'Use companion_edits only to replace instructions an explicit order supersedes or to update the matching routing row when (and only when) the skill description changes. Include exact replacements from the companion skill. Each superseding candidate must name the exact existing rule it replaces in replaces. Omit replaces for additions. If Alex explicitly changed an existing rule, provide superseding_quote with the exact clause in his quoted words in the handoff. Use superseding_behavior to spell out the single obligation or prohibition this exact clause states, with no additional requirements. Otherwise omit both fields.',
  `Return only JSON: {"candidates": [${CANDIDATE_JSON}], "superseding_quote": "optional exact clause", "superseding_behavior": "optional plain rule from that clause", "history": "...", "example": {"name": "topic-words.md", "text": "..."}, "eval_case": {"his_question": "his message that the agent acted on", "original_reply": "what the agent did and said", "his_reaction": "his exact words", "state_before": ["fact"], "wanted": "...", "went_wrong": "..."}}`,
].filter(Boolean).join('\n\n');

/**
 * Draft's next prompt in a run whose candidates did not win: the same item and case, the candidates tried, and why each
 * reply failed, for new candidates only; the case stays as the first round wrote it, so a candidate is never measured
 * against an easier one. Pure.
 */
export const reviseDraftPrompt = (input: DraftInput & {
  readonly evalCase: DraftReply['eval_case'];
  readonly tried: ReadonlyArray<{ readonly summary: string; readonly why: string }>;
  readonly whyNoneWon: string;
}): string => [
  ...draftContext(input),
  `The A/B case every candidate is tested on, which a winner must pass:\n${JSON.stringify(input.evalCase, null, 1)}`,
  `The candidates already tried for this item:\n${input.tried.map((t, i) => `${i + 1}. ${t.summary} (${t.why})`).join('\n')}`,
  `Why none of them won: ${input.whyNoneWon}`,
  'Each failure above is a judge\'s reason for one reply written under one version of the skill: the current text or a candidate. A failure every version shares comes from text they all keep, which can be a rule other than the one the feedback names.'
    + ` Find the rules in the skill text that produce the failures, and write ${CANDIDATES} new candidate changes that remove them, ${EDITS_ASKED}`
    + ' Replace an old rule only where this item explicitly supersedes it. Preserve every other requirement, including the rest of mixed paragraphs.',
  `Return only JSON: {"candidates": [${CANDIDATE_JSON}]}`,
].filter(Boolean).join('\n\n');

/** The case rejected by Draft is rewritten against the same feedback and current skill. */
const reviseCasePrompt = (input: DraftInput, rejected: DraftReply['eval_case'], reason: string) => [
  ...draftContext(input),
  ...caseWritingRules,
  'Rewrite only eval_case. Return the eval_case object itself, without candidates, history or example.',
  `Rejected case: ${JSON.stringify(rejected)}`,
  `Why Draft rejected it: ${reason}`,
  'Exercise the actual gap shown by the feedback. The current skill must fail this case for that gap.',
].join('\n\n');

/**
 * Draft's version: its prompts on fixed inputs, and the counts a run tests with. With the judge's version and the skills'
 * text it decides when an item that ended without an install runs again (`configFingerprint`). Pure.
 */
export const draftVersion = (): string => {
  const fixed: DraftInput = { itemText: '', section: '', sectionConfidence: 0, kind: '', notes: '', examples: [], skill: '', skillText: '' };
  return JSON.stringify({
    system: draftSystem(''), first: draftPrompt(fixed),
    revise: reviseDraftPrompt({ ...fixed, evalCase: { his_question: '', original_reply: '', his_reaction: '', state_before: [], wanted: '', went_wrong: '' }, tried: [], whyNoneWon: '' }),
    caseRevision: reviseCasePrompt(fixed, { his_question: '', original_reply: '', his_reaction: '', state_before: [], wanted: '', went_wrong: '' }, ''),
    CANDIDATES, SAMPLES, DRAFT_ROUNDS, CASE_ATTEMPTS,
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
  const { defineStep, defineSubWorkflow, defineWorkflow, queueNow } = deps.platform.steps;
  const at = import.meta.path;

  const PICK = defineStep({ name: 'Pick', runs: 'deterministic', at, description: 'Takes the head of the intake queue.', success: Schema.Option(Schema.String), subject: (o) => Option.getOrNull(o), picked: Option.isSome });
  const CLASSIFY = defineStep({ name: 'Classify', runs: 'agentic', model: deps.models.jev, at, description: 'Jev names the skill section the item is about, and whether it is new, a repeat or a correction.', success: Classified, reason: (c) => `${c.section} (${c.kind})` });
  const WRITE_DRAFT = defineStep({ name: 'Write draft', runs: 'agentic', at, description: 'Write the case and edits, or rewrite the rejected case using the verifier’s reason.', success: Drafted });
  const RUN_CURRENT_CASE = defineStep({ name: 'Run case on current skill', runs: 'agentic', at, description: 'Sample the unchanged skill on the proposed case.', success: CaseReplay });
  const VERIFY_CASE = defineStep({ name: 'Verify case validity', runs: 'agentic', at, description: 'Independently grade the current-skill replies and determine whether the case detects the feedback gap.', success: CaseVerdict, reason: verdict => verdict.reason });
  const ESCALATE_CASE = defineStep({ name: 'Escalate case validity stall', runs: 'deterministic', at, description: 'Record the rejected case and verdict when the revision cap is reached.', success: DraftStall, reason: stall => stall.verdict.reason });
  const CHOOSE = defineStep({ name: 'Choose examples', runs: 'agentic', model: deps.models.jev, at, description: 'Jev names the section that owns each A/B case; the cases the changed section owns are tested.', success: Chosen, reason: (c) => `${c.cases.length} of ${c.considered} cases` });
  const CALIBRATE = defineStep({ name: 'Calibrate judge', runs: 'agentic', shared: true, at, description: 'Once per judge version: Jev grades the original reply cases and the Opus judge the action originals; a judge below its baseline is not used.', success: Calibration, reason: (c) => calibrationLine(c) });
  const AB = defineStep({ name: 'A/B', runs: 'agentic', at, description: 'The generative model writes each chosen case under the current text and each candidate.', success: Replies, reason: (r) => `${r.replies} replies, $${r.costUsd.toFixed(2)}` });
  const JUDGE = defineStep({ name: 'Judge', runs: 'agentic', at, description: 'Grade replies with their case judges, verify any superseded cases with paired comparisons, and rank the candidates.', success: Ranked, reason: (r) => r.why });
  const INSTALL = defineStep({ name: 'Install', runs: 'agentic', model: deps.models.jev, at, description: 'Writes the winner to the synced skill, rebased on any edit made since Draft (Jev re-checks a rebased change for deleted rules), and checks that the synced list shows it.', success: InstalledStep, writes: [], reason: (i) => i.syncListLine });

  /** Pick: the queue's head, the platform's order. */
  const pick = (run: string) => Effect.gen(function* () {
    if (deps.billing.current() !== null) return Option.none<string>();
    const queue = yield* queueNow({ workflow: WORKFLOW, run });
    return deps.billing.current() === null ? Option.fromNullishOr(queue[0]?.ref.item) : Option.none();
  });

  const classify = (item: string) => Effect.gen(function* () {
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
  const writeDraft = (input: typeof DraftRequest.Type & {
    readonly attempt: number;
    readonly rejected?: { readonly drafted: typeof Drafted.Type; readonly reason: string };
  }) => Effect.gen(function* () {
    const files = yield* SkillFiles;
    const writer = yield* Writer;
    const skills = yield* files.skills();
    const target = skills.find(skill => skill.skill === input.classified.skill);
    if (target === undefined) return yield* Effect.fail(`the skill ${input.classified.skill} is no longer present`);
    const howToChange = (yield* files.skillText(OWNING_SKILL)).text;
    const itemText = yield* deps.intake.text(input.item);
    const sections = skills.flatMap(skill => sectionsOf(skill.skill, skill.text));
    const otherSections = sections.filter(x => x.skill !== input.classified.skill);
    const quotations = [...itemText.matchAll(/"([^"]+)"|“([^”]+)”/g)]
      .flatMap(match => (match[1] ?? match[2] ?? '').split(/(?<=[.!?])\s+/))
      .filter(quote => quote.trim().length > 14);
    const refs = quotations.flatMap(quote => {
      const rule = quotedDirective(input.item, itemText, quote);
      return rule === null ? [] : findRelatedExcerpts(rule, otherSections);
    });
    const relatedExcerpts = [...new Map(refs.map(ref => [`${ref.section}\n${ref.excerpt}`, ref])).values()];
    const context: DraftInput = {
      itemText, relatedExcerpts,
      section: input.classified.section, sectionConfidence: input.classified.sectionConfidence, kind: input.classified.kind,
      notes: yield* Effect.orElseSucceed(deps.platform.tasks.notesForAgent({ workflow: WORKFLOW, item: input.item }), () => ''),
      examples: yield* files.exampleNames(input.classified.skill),
      skill: input.classified.skill, skillText: target.text,
    };
    const earlier = input.previous === null ? null : { ...input.previous, reply: yield* readJson<DraftReply>(input.previous.drafted.file) };
    const rejected = input.rejected === undefined ? undefined : yield* readJson<DraftReply>(input.rejected.drafted.file);
    const written = yield* writeWithSpend(writer, rejected === undefined ? 'draft' : 'rewrite feedback case', {
      system: draftSystem(howToChange),
      prompt: rejected !== undefined
        ? reviseCasePrompt(context, rejected.eval_case, input.rejected!.reason)
        : earlier === null ? draftPrompt(context)
        : reviseDraftPrompt({ ...context, evalCase: earlier.reply.eval_case, tried: earlier.drafted.candidates, whyNoneWon: earlier.whyNoneWon }),
    });
    const decode = <A, I>(schema: Schema.Codec<A, I>) =>
      Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(jsonIn(written.text)), e => `the draft was not the JSON asked for: ${e.message}`);
    const reply: DraftReply = rejected !== undefined
      ? { ...rejected, eval_case: yield* decode(DraftReply.fields.eval_case) }
      : earlier === null ? yield* decode(DraftReply)
      : { ...earlier.reply, candidates: (yield* decode(RevisedCandidates)).candidates };
    // The candidate writer does not decide whether conflicting instructions may stay.
    const quote = reply.superseding_quote;
    let rule = quote === undefined ? null : quotedDirective(input.item, context.itemText, quote);
    if (quote === undefined && quotations.length > 0) {
      const jev = yield* Jev;
      const choices = Object.fromEntries(quotations.map((text, i) => [`quote_${i}`, text]));
      const selected = yield* jev.ask({
        state: { feedback: context.itemText, section: input.classified.section, text_in_force: target.text },
        questions: { supersedes: { type: 'choice', instructions: 'Choose the exact quoted directive from Alex that requires replacing a current instruction. Choose none for additions, repeats, unclear feedback, or historical and agent quotes.', criteria: { none: 'No explicit superseding order', ...choices } } },
      });
      yield* recordJevSpend('find superseding order', selected.model, selected.inputTokens, selected.outputTokens);
      const selectedQuote = choices[selected.answers.supersedes.choice];
      if (typeof selectedQuote === "string" && selected.answers.supersedes.confidence >= 0.75) {
        rule = quotedDirective(input.item, context.itemText, selectedQuote);
      }
    }
    const step = yield* AgentStep;
    const onUsage = (usage: { model: string; inputTokens: number; outputTokens: number }) =>
      recordJevSpend('rule supersession', usage.model, usage.inputTokens, usage.outputTokens).pipe(Effect.provideService(AgentStep, step));
    const found = rule === null ? null : yield* findSupersession({
      rule: reply.superseding_behavior === undefined ? rule : { ...rule, behavior: reply.superseding_behavior },
      intake: itemText, sections, onUsage,
    });
    const change = found === null || found.contradictions.length === 0 ? undefined : found;
    const supersession = change === undefined ? undefined : {
      item: input.item,
      quote: change.rule.text,
      retiredCases: [],
    };
    const candidates = yield* Effect.forEach(reply.candidates, c => Effect.gen(function* () {
      const summary = c.summary;
      if (quote !== undefined && rule === null) return { summary, applies: false, why: 'the superseding clause is not in the quoted feedback' };
      const companions = c.companion_edits ?? [];
      const replaces = c.replaces?.trim();
      if (change !== undefined && (!replaces || !change.contradictions.some(conflict => conflict.excerpt.includes(replaces))
        || ![...c.edits, ...companions.flatMap(companion => companion.edits)].some(edit => edit.find.includes(replaces) && !edit.replace.includes(replaces)))) {
        return { summary, applies: false, why: 'name the exact conflicting rule this edit replaces' };
      }
      const names = companions.map(companion => companion.skill);
      const affected = new Set(change?.contradictions.map(conflict => conflict.skill));
      const known = new Map(skills.filter(skill => skill.skill !== target.skill).map(skill => [skill.skill, skill.text]));
      if (new Set(names).size !== names.length || names.some(name => !known.has(name))) {
        return { summary, applies: false, why: 'each companion must be an existing different skill and occur once' };
      }
      const targetConflicts = new Set(change?.contradictions.filter(conflict => conflict.skill === target.skill).map(conflict => conflict.section));
      const edited = [{ skill: target.skill, edits: c.edits, before: target.text }, ...companions.map(companion => ({
        ...companion, before: known.get(companion.skill)!,
      }))];
      const replacements = new Map<string, string>();
      for (const { skill, edits, before } of edited) {
        const applied = applyEdits(before, edits);
        if (Result.isFailure(applied)) return { summary, applies: false, why: `${skill}: ${applied.failure}` };
        if (skill !== target.skill && !affected.has(skill)
          && !pointedSections({ skill, label: skill, text: before }, sections).some(section => targetConflicts.has(section.label))
          && !(skill === 'core' && isRoutingCompanion(target.skill, before, applied.success))) {
          return { summary, applies: false, why: 'a companion must resolve a superseded instruction or update the matching core routing row' };
        }
        replacements.set(skill, applied.success);
      }
      const proposedSections = [
        ...sections.filter(section => !replacements.has(section.skill)),
        ...[...replacements].flatMap(([skill, text]) => sectionsOf(skill, text)),
      ];
      for (const { skill, edits, before } of edited) {
        if (skill === 'core' && skill !== target.skill && isRoutingCompanion(target.skill, before, replacements.get(skill)!)) continue;
        const nearby = proposedSections.filter(section => section.skill !== skill).map(section => section.text).join('\n');
        const checked = yield* checkCandidate({ current: before, elsewhere: nearby, edits, ...(change === undefined ? {} : { supersession: change }) });
        if (!checked.applies) return { summary, applies: false, why: `${skill}: ${checked.why}` };
      }
      const problem = yield* checkSkillSetChange({ before: skills, replacements, date: feedbackDate(input.item) ?? '', onUsage });
      if (problem !== null) return { summary, applies: false, why: problem };
      if (change === undefined) return { summary, applies: true, why: 'applies' };
      const remaining = yield* detectRuleRelations({ rule: change.rule, sections: proposedSections, onUsage });
      const conflict = remaining.find(relation => relation.relation === 'contradicts');
      if (conflict !== undefined) return {
        summary, applies: false, why: `the new order still contradicts ${conflict.section}: ${conflict.excerpt}`,
      };
      if (!remaining.some(relation => relation.relation === 'restates' && relation.skill === target.skill)) {
        return { summary, applies: false, why: 'the owning skill must state the replacement rule' };
      }
      return { summary, applies: true, why: 'applies', ...(replaces === undefined ? {} : { replaces }) };
    }));
    const file = path.join(runFolder(deps.folders, input.run), roundFile(input.attempt === 1 ? 'draft' : `draft-case-${input.attempt}`, input.round));
    yield* writeJson(file, { ...reply, skill: target.skill, draftedOn: target.sha, raw: written.text });
    return {
      skill: target.skill, draftedOn: target.sha, file, costUsd: written.spend.costUsd,
      ...(supersession === undefined ? {} : { supersession, supersessionScope: shaOf(JSON.stringify(sections)) }),
      candidates, skillScope: skillSetSha(skills),
    };
  });

  /** The item's own case, as Draft wrote it, under the id it gets when installed. */
  const itemCase = (reply: DraftReply, id: string): typeof EvalCase.Type => ({
    id, kind: 'action', his_question: reply.eval_case.his_question, original_reply: reply.eval_case.original_reply, his_reaction: reply.eval_case.his_reaction,
    action: { state_before: reply.eval_case.state_before, wanted: reply.eval_case.wanted, went_wrong: reply.eval_case.went_wrong },
  });

  /**
   * THE EXAMPLES OF THE CHANGED RULE: the cases whose failure Jev places in the section the item changes, asked as Classify
   * asks (one section of all the skills' sections owns each failure), plus the item's own. Asked as "does this rule
   * govern it?", Jev said yes to 51 of 102 cases for one rule (2026-11-16), which would have cost about $21 of A/B for
   * one item. Each case's section is kept per case text and skills version, so it is asked once.
   */
  const choose = (classified: typeof Classified.Type) => Effect.gen(function* () {
    const jev = yield* Jev;
    const sections = yield* (yield* SkillFiles).sections();
    const criteria = sectionCriteria(sections);
    const version = shaOf(JSON.stringify(criteria));
    const cases = yield* readCases(evalCasesFolder(deps.folders));
    const owners = yield* Effect.forEach(cases, (c) => Effect.gen(function* () {
      const file = path.join(deps.folders.local, 'case-sections', `${shaOf(JSON.stringify(c))}-${version}.json`);
      if (fs.existsSync(file)) return { id: c.id, section: (yield* readJson<{ readonly section: string }>(file)).section };
      const asked = yield* jev.ask({ state: { example: caseSummary(c) }, questions: { section: { type: 'choice', instructions: 'Which section of the skills holds the rule whose breaking this example shows?', criteria } } });
      yield* recordJevSpend(`choose ${c.id}`, asked.model, asked.inputTokens, asked.outputTokens);
      yield* writeJson(file, { case: c.id, section: asked.answers.section.choice, confidence: asked.answers.section.confidence });
      return { id: c.id, section: asked.answers.section.choice };
    }), { concurrency: 8 });
    return { cases: owners.filter((o) => o.section === classified.section).map((o) => o.id), considered: cases.length };
  });

  /** The judge's version: its questions, the rule that scores them, and the cases it is calibrated on. */
  const judgeFingerprint = (cases: ReadonlyArray<typeof EvalCase.Type>, model: string) => shaOf(JSON.stringify({ judge: judgeVersion(), model, cases: cases.map((c) => [c.id, c.original_reply]) }));

  /** The Opus judge's grade of one plan and reply for an action case, its spend on the step's record. */
  const actionGrade = (writer: IWriter, input: { readonly id: string; readonly c: typeof EvalCase.Type; readonly reply: string }) => Effect.gen(function* () {
    const graded = yield* writeWithSpend(writer, input.id, { system: 'You grade one agent\'s plan and reply. Return only the JSON asked for.', prompt: actionJudgePrompt(input.c, input.reply) });
    return yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(ActionVerdict))(jsonIn(graded.text)), (e) => `the action judge's verdict on ${input.c.id} was not the JSON asked for: ${e.message}`);
  });

  const replyGrade = (id: string, c: EvalCase, reply: string) => Effect.gen(function* () {
    const jev = yield* Jev;
    const grade = yield* jev.ask({ state: judgeState(c, reply), questions: judgeQuestions() });
    yield* recordJevSpend(id, grade.model, grade.inputTokens, grade.outputTokens);
    return grade.answers;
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
    const files = yield* SkillFiles;
    const currentSkill = yield* files.skillText(input.drafted.skill);
    const current = currentSkill.text;
    if (currentSkill.sha !== input.drafted.draftedOn
      || (input.drafted.skillScope !== undefined && input.drafted.skillScope !== skillSetSha(yield* files.skills()))) {
      return yield* Effect.fail('skills changed after Draft validated the case and skill set; draft again');
    }
    if (input.drafted.supersessionScope !== undefined
      && input.drafted.supersessionScope !== shaOf(JSON.stringify(yield* files.sections()))) {
      return yield* Effect.fail('skills changed after the supersession check; draft again');
    }
    const companions = [...new Set(reply.candidates.flatMap((candidate, index) =>
      input.drafted.candidates[index]?.applies ? (candidate.companion_edits ?? []).map(edit => edit.skill) : [],
    ))];
    const companionTexts = yield* Effect.forEach(companions, skill => Effect.gen(function* () { return yield* files.skillText(skill); }));
    const textsFor = (version: number) => companionTexts.map(({ skill, text }) => {
      const change = reply.candidates[version - 1]?.companion_edits?.find(edit => edit.skill === skill);
      return `# Skill: ${skill}\n\n${change === undefined ? text : Result.getOrThrow(applyEdits(text, change.edits))}`;
    });
    const all = yield* readCases(evalCasesFolder(deps.folders));
    const retired = new Set([
      ...all.flatMap(c => c.supersession?.retiredCases ?? []),
    ].map(caseRef => caseRef.sha));
    const cases = [...all.filter(c => input.chosen.cases.includes(c.id) && !retired.has(shaOf(JSON.stringify(c)))), itemCase(reply, `this item (${input.item})`)];
    const compared = (selected: IWriter, tool?: string) => Effect.gen(function* () {
      const reuse = input.currentTextReplies !== null && tool === input.previousWriter;
      const reused = reuse ? (yield* readJson<ReadonlyArray<WrittenReply>>(input.currentTextReplies!)).filter(w => w.version === 0) : [];
      const jobs = abJobs({ reply, drafted: input.drafted, current, cases }).filter(j => j.version !== 0 || (reused.length === 0 && !j.c.id.startsWith('this item (')));
      const written = yield* batch(jobs, j => Effect.map(
        writeWithSpend(selected, `${input.round === 1 ? '' : `round ${input.round} `}${j.c.id} v${j.version} s${j.sample}`, { system: writerSystem(input.drafted.skill, [j.text, ...textsFor(j.version)].join('\n\n')), prompt: writerPrompt(j.c) }),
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
  const judge = (input: { readonly run: string; readonly replies: typeof Replies.Type; readonly round: number; readonly currentTextVerdicts: string | null; readonly drafted: typeof Drafted.Type; readonly supersession?: NonNullable<typeof Drafted.Type.supersession> }) => Effect.gen(function* () {
    const written = yield* readJson<ReadonlyArray<WrittenReply>>(input.replies.file);
    // An earlier round's verdicts on the current text's replies stand: those replies are the same ones.
    const reused = input.currentTextVerdicts === null ? [] : (yield* readJson<{ readonly judged: ReadonlyArray<Judged> }>(input.currentTextVerdicts)).judged.filter((j) => j.version === 0);
    const active = written.filter(w => reused.length === 0 || w.version !== 0);
    const actionCases = active.filter(w => judgeOf(w.case) === 'opus');
    const replyCases = active.filter(w => judgeOf(w.case) === 'jev');
    const replies = yield* Effect.forEach(replyCases, w => Effect.gen(function* () {
      const id = `judge ${input.round === 1 ? '' : `round ${input.round} `}${w.case.id} v${w.version} s${w.sample}`;
      const answers = yield* replyGrade(id, w.case, w.reply);
      return { caseId: w.case.id, version: w.version, sample: w.sample, judge: 'jev' as const, answers, ...verdictOf(answers) };
    }), { concurrency: WRITERS_AT_ONCE });
    const judgeActions = (selected: IWriter) => batch(actionCases, w => Effect.map(
      actionGrade(selected, { id: `judge ${input.round} ${w.case.id} v${w.version} s${w.sample}`, c: w.case, reply: w.reply }),
      verdict => ({ caseId: w.case.id, version: w.version, sample: w.sample, judge: 'opus' as const, verdict, pass: actionPasses(verdict), score: actionPasses(verdict) ? 1 : 0 }),
    ));
    const writer = yield* Writer;
    const actions = actionCases.length === 0 ? { verdicts: [], calibration: '', writer }
      : deps.writers === undefined ? { verdicts: yield* judgeActions(writer), calibration: '', writer }
      : yield* deps.writers.run(backend => Effect.gen(function* () {
        const calibration = yield* calibratedActionWriter(backend);
        const verdicts = yield* judgeActions(backend);
        return { verdicts, calibration, writer: backend };
      }));
    const fresh = [...replies, ...actions.verdicts];
    const judged = [...reused, ...fresh];
    let eligibleVerdicts = judged;
    const evidence: { version: number; replay: Effect.Success<ReturnType<typeof replayPreservationCases>> }[] = [];
    if (input.supersession !== undefined) {
      const preservation = [...new Map(written.filter(w => w.version === 0).map(w => [w.case.id, w.case])).values()];
      const step = yield* AgentStep;
      const versions = [...new Set(written.filter(w => w.version !== 0).map(w => w.version))];
      for (const version of versions) {
        const own = written.filter(w => w.version === version && w.case.id.startsWith('this item ('));
        const good = own.filter(w => judged.some(j => j.version === version && j.caseId === w.case.id && j.sample === w.sample && j.pass));
        if (good.length < 2) continue;
        const replay = yield* replayPreservationCases({
          instruction: input.supersession.quote,
          samples: good.map(w => w.reply),
          cases: preservation.filter(c => passesCase(judged, 0, c.id) && !passesCase(judged, version, c.id)),
          replacedRule: input.drafted.candidates[version - 1]?.replaces ?? '',
          writePair: (prompt, c) => Effect.map(writeWithSpend(writer, `preservation pair ${c.id} v${version}`, {
            system: 'Write the requested controlled comparison fixture. Return only the requested JSON.',
            prompt,
          }), written => written.text.trim() === 'null' ? 'null' : jsonIn(written.text)),
          grade: (c, arm, label) => Effect.gen(function* () {
            const id = `preservation grade ${c.id} v${version} ${label}`;
            if (judgeOf(c) === 'opus') {
              const verdict = yield* actionGrade(actions.writer, { id, c, reply: `PLAN:\n${arm.plan}\n\nREPLY:\n${arm.reply}` });
              return { pass: actionPasses(verdict), why: verdict.why };
            }
            const answers = yield* replyGrade(id, c, arm.reply);
            const scores = Object.entries(REPLY_CRITERIA).map(([key, criterion]) => {
              const score = answers[key] ?? Number.NaN;
              return criterion.passesWhen === 'yes' ? score : 1 - score;
            });
            if (!scores.every(score => Number.isFinite(score) && score >= 0 && score <= 1)) return null;
            const pass = scores.every(score => score >= 0.8);
            return pass || scores.some(score => score <= 0.2) ? { pass, why: JSON.stringify(answers) } : null;
          }),
          onUsage: usage => recordJevSpend('preservation replay', usage.model, usage.inputTokens, usage.outputTokens).pipe(Effect.provideService(AgentStep, step)),
        });
        evidence.push({ version, replay });
      }
      // Exclude a case from ranking only when all eligible contenders have paired evidence of supersession.
      // A set shared by the baseline and all ranked versions keeps scores comparable.
      const eligible = new Set(evidence.map(entry => entry.version));
      const common = evidence[0]?.replay.filter(row => row.retired && evidence.every(entry => entry.replay.some(r => r.id === row.id && r.retired))) ?? [];
      const retired = new Set(common.map(c => c.id));
      eligibleVerdicts = judged.filter(j => (j.version === 0 || eligible.has(j.version)) && !retired.has(j.caseId));
      input = { ...input, supersession: { ...input.supersession, retiredCases: common.map(({ id, sha }) => ({ id, sha })) } };
    }
    const ranked = rank(eligibleVerdicts);
    const file = path.join(runFolder(deps.folders, input.run), roundFile('judged', input.round));
    yield* writeJson(file, { judged, ranked, ...(input.supersession === undefined ? {} : { supersession: input.supersession, evidence }) });
    // The outcome note the next Draft of this item reads: with no winner, why each failing reply failed, so it can aim there.
    const failures = failureReasons(judged);
    const result = ranked.winner === null && failures.length > 0 ? `${ranked.why}. Why replies failed: ${failures.join(' | ')}` : ranked.why;
    const why = actions.calibration === '' ? result : actions.calibration + '. ' + result;
    return { file, ...ranked, why, ...(input.supersession === undefined ? {} : { supersession: input.supersession, pairedPreservation: true }) };
  });

  /**
   * Installs the winner on the skill's text as it is now, which may hold edits made since Draft read it (here, or pulled
   * from another machine): the winner's exact replacements are applied to that text, so every edit outside the lines it
   * replaces is kept. On rebased text the rule-deletion check runs again. An edit landing during the install, or one from
   * another machine replacing it afterwards, rebases it again, up to `INSTALL_TRIES` times. A winner whose lines another
   * edit has changed no longer applies, and the item's next run drafts on the new text.
   */
  const install = (input: { readonly item: string; readonly run: string; readonly drafted: typeof Drafted.Type; readonly winner: number; readonly supersession?: NonNullable<typeof Ranked.Type.supersession>; readonly pairedPreservation?: boolean }) => Effect.gen(function* () {
    const files = yield* SkillFiles;
    const reply = yield* readJson<DraftReply>(input.drafted.file);
    const winner = reply.candidates[input.winner - 1];
    if (winner === undefined) return yield* Effect.fail(`Draft wrote no candidate ${input.winner}`);
    if (input.drafted.supersession !== undefined && input.supersession === undefined) {
      return yield* Effect.fail('preservation replay evidence is missing for this supersession');
    }
    if (input.supersession?.retiredCases.length && input.pairedPreservation !== true) {
      return yield* Effect.fail('retirement was judged without paired preservation evidence; a fresh comparison is needed');
    }
    // Chosen once, so a retry rewrites this case instead of taking the next free number.
    const caseFile = nextCaseFile(fs.readdirSync(evalCasesFolder(deps.folders)));
    const evalCase = {
      ...itemCase(reply, caseFile.replace(/\.json$/, '')),
      ...(input.supersession === undefined ? {} : { supersession: input.supersession }),
    };
    for (let tries = 1; ; tries++) {
      const skills = yield* files.skills();
      const current = skills.find(skill => skill.skill === input.drafted.skill);
      if (current === undefined) return yield* Effect.fail(`the skill ${input.drafted.skill} is no longer present`);
      const rebased = current.sha !== input.drafted.draftedOn;
      if (input.drafted.supersession !== undefined && (rebased || input.drafted.supersessionScope !== shaOf(JSON.stringify(yield* files.sections())))) {
        return yield* Effect.fail('skills changed after the supersession was checked; a fresh comparison is needed');
      }
      const companionWrites = yield* Effect.forEach(winner.companion_edits ?? [], companion => Effect.gen(function* () {
        const original = yield* files.skillText(companion.skill);
        return { skill: companion.skill, onSha: original.sha, newText: Result.getOrThrow(applyEdits(original.text, companion.edits)) };
      }));
      const applied = rebased
        ? yield* checkCandidate({ current: current.text, elsewhere: (yield* files.sections()).filter((x) => x.skill !== input.drafted.skill).map((x) => x.text).join('\n'), edits: winner.edits })
        : { applies: true, why: 'applies' };
      if (!applied.applies) return yield* Effect.fail(`skill ${input.drafted.skill} changed since Draft, and the winner, candidate ${input.winner}, no longer applies to it: ${applied.why}`);
      const newText = Result.getOrThrow(applyEdits(current.text, winner.edits));
      const replacements = new Map([[current.skill, newText], ...companionWrites.map(write => [write.skill, write.newText] as const)]);
      const checkedSkillSet = skillSetSha(skills);
      if (input.drafted.skillScope !== checkedSkillSet) {
        const step = yield* AgentStep;
        const problem = yield* checkSkillSetChange({
          before: skills, replacements, date: feedbackDate(input.item) ?? '',
          onUsage: usage => recordJevSpend('rebased skill set', usage.model, usage.inputTokens, usage.outputTokens).pipe(Effect.provideService(AgentStep, step)),
        });
        if (problem !== null) return yield* Effect.fail(`rebased skill set: ${problem}`);
      }
      const skillMeasurements = skills.flatMap(skill => replacements.has(skill.skill)
        ? [measureSkillChange(skill.skill, skill.text, replacements.get(skill.skill)!)] : []);
      const before = Date.now();
      const attempt = yield* Effect.result(Effect.gen(function* () {
        const installed = yield* files.install({ skill: input.drafted.skill, onSha: current.sha, newText, companionWrites, checkedSkillSet, history: reply.history, example: reply.example, evalCase: { file: caseFile, json: JSON.stringify(evalCase, null, 1) } });
        const syncListLine = yield* files.confirmSynced({ skill: input.drafted.skill, since: before, afterSha: installed.afterSha });
        const companionSyncLines = yield* Effect.forEach(companionWrites, write => Effect.gen(function* () {
          return yield* files.confirmSynced({ skill: write.skill, since: before, afterSha: shaOf(write.newText) });
        }));
        return { installed, syncListLine, companionSyncLines };
      }));
      if (Result.isFailure(attempt)) {
        if (attempt.failure._tag === 'SkillChangedError' && tries < INSTALL_TRIES) continue;
        return yield* Effect.fail(attempt.failure.reason);
      }
      const { installed, syncListLine, companionSyncLines } = attempt.success;
      yield* deps.intake.recordInstalled(input.item, { item: input.item, run: input.run, rule: winner.summary, draftedOn: input.drafted.draftedOn, rebased, ...(input.supersession === undefined ? {} : { supersession: input.supersession }), ...installed, skillMeasurements, syncListLine, ...(companionSyncLines.length === 0 ? {} : { companionSyncLines }), at: new Date().toISOString() });
      return { skill: installed.skill, wordsBefore: installed.wordsBefore, wordsAfter: installed.wordsAfter, files: installed.files, rebased, syncListLine };
    }
  });

  /** Stable inputs shared by queue admission and Pick. */
  const taskInputs = () => Effect.orElseSucceed(Effect.gen(function* () {
    const out = new Map<string, { readonly fingerprint: string }>();
    const open = yield* deps.intake.open();
    if (open.length === 0) return out;
    const config = deps.configFingerprint();
    const cases = shaOf(JSON.stringify(yield* readCases(evalCasesFolder(deps.folders))));
    const creditsRestored = deps.billing.current() === null ? deps.billing.recovery() : null;
    for (const id of open) {
      const task = { workflow: WORKFLOW, item: id };
      const notes = yield* Effect.orElseSucceed(deps.platform.tasks.taskNotes(task), () => []);
      // Recovery can arrive while the failed run is still recording its outcome and input fingerprint.
      const lastAttempt = notes.findLast(note => note.kind === 'outcome' || note.kind === 'queued');
      if (creditsRestored !== null && lastAttempt?.kind === 'outcome' && isJevBillingFailure(lastAttempt.why)) {
        yield* deps.platform.tasks.requeue({ task, by: { workflow: WORKFLOW, run: null, step: PICK.name }, why: 'TypeSafe credits restored' });
      }
      if (notes.some(note => note.why === OBSOLETE_BASELINE_BLOCK)) {
        const status = yield* deps.platform.tasks.statusOf(task);
        if (status.status === 'blocked' && status.noted.why === OBSOLETE_BASELINE_BLOCK) {
          yield* deps.platform.tasks.requeue({ task, by: { workflow: WORKFLOW, run: null, step: PICK.name }, why: 'Draft now validates that the current skill fails the feedback case' });
        }
      }
      const newInputs = [...new Set(notes.flatMap(note => note.inputSha === null ? [] : [note.inputSha]))];
      out.set(id.toLowerCase(), { fingerprint: shaOf(JSON.stringify([yield* deps.intake.text(id), config, cases, newInputs, creditsRestored])) });
    }
    return out;
  }), () => new Map());

  // The trigger and Pick use the platform's same input-based queue settlement.
  const readyCount = Effect.gen(function* () {
    if (deps.billing.current() !== null) return 0;
    const inputs = yield* taskInputs();
    deps.platform.tasks.recordTaskInputs(WORKFLOW, inputs);
    if (inputs.size === 0) return 0;
    const tasks = yield* deps.platform.tasks.settleQueue({ workflow: WORKFLOW, by: { workflow: WORKFLOW, run: null, step: PICK.name } });
    return tasks.filter(task => task.status === 'queued' && inputs.has(task.ref.item.toLowerCase())).length;
  });

  const runCurrentCase = (drafted: typeof Drafted.Type, item: string) => Effect.gen(function* () {
    const files = yield* SkillFiles;
    const writer = yield* Writer;
    const skills = yield* files.skills();
    const target = skills.find(skill => skill.skill === drafted.skill);
    if (target === undefined || drafted.skillScope !== skillSetSha(skills)) {
      return yield* Effect.fail('the skill set changed after Write draft; fresh inputs are needed');
    }
    const reply = yield* readJson<DraftReply>(drafted.file);
    const companionNames = new Set(reply.candidates.flatMap((candidate, index) => drafted.candidates[index]?.applies
      ? (candidate.companion_edits ?? []).map(edit => edit.skill) : []));
    const companions = [...companionNames].map(name => skills.find(skill => skill.skill === name)!);
    const system = writerSystem(target.skill, [target.text, ...companions.map(c => `# Skill: ${c.skill}\n\n${c.text}`)].join('\n\n'));
    const prompt = writerPrompt(itemCase(reply, `this item (${item})`));
    const sample = (selected: IWriter) => batch(Array.from({ length: SAMPLES }, (_, i) => i), i =>
      Effect.map(writeWithSpend(selected, `current sample ${i}`, { system, prompt }), written => written.text));
    return { replies: deps.writers === undefined ? yield* sample(writer) : yield* deps.writers.run(sample) };
  });

  const verifyCase = (drafted: typeof Drafted.Type, item: string, replay: typeof CaseReplay.Type) => Effect.gen(function* () {
    const c = itemCase(yield* readJson<DraftReply>(drafted.file), `this item (${item})`);
    const writer = yield* Writer;
    const grade = (selected: IWriter) => batch(replay.replies.map((reply, sample) => ({ reply, sample })), ({ reply, sample }) =>
      actionGrade(selected, { id: `grade current-skill sample ${sample}`, c, reply }));
    const grades = deps.writers === undefined ? yield* grade(writer) : yield* deps.writers.run(backend => Effect.gen(function* () {
      yield* calibratedActionWriter(backend);
      return yield* grade(backend);
    }));
    const keepsBehavior = grades.filter(verdict => verdict.does_what_he_wanted && !verdict.keeps_what_he_rejected);
    if (grades.length !== SAMPLES) return { valid: false, reason: 'missing current-skill verdicts', grades };
    if (keepsBehavior.length === 0) return { valid: true, reason: 'the current skill failed the feedback behavior in every sample', grades };
    const reason = keepsBehavior.some(actionPasses) ? 'the current skill passed the feedback case' : 'the current skill only failed outside the feedback behavior';
    return { valid: false, reason: `${reason}: ${keepsBehavior.map(verdict => verdict.why).join(' | ')}`, grades };
  });

  const draftWorkflow = defineWorkflow({
    at, item: null, model: deps.models.writer,
    description: 'Write a case and edit, independently verify the case, and bound revisions.',
    steps: () => [WRITE_DRAFT, RUN_CURRENT_CASE, VERIFY_CASE, ESCALATE_CASE],
    graph: () => [
      { from: RUN_STARTS, to: WRITE_DRAFT.name, when: 'the parent asks for a draft' },
      { from: WRITE_DRAFT.name, to: RUN_CURRENT_CASE.name, when: 'a candidate applies' },
      { from: WRITE_DRAFT.name, to: RUN_ENDS, when: 'no candidate applies' },
      { from: RUN_CURRENT_CASE.name, to: VERIFY_CASE.name, when: 'current replies are recorded' },
      { from: VERIFY_CASE.name, to: RUN_ENDS, when: 'the case detects the gap' },
      { from: VERIFY_CASE.name, to: WRITE_DRAFT.name, when: 'rejected and a revision remains' },
      { from: VERIFY_CASE.name, to: ESCALATE_CASE.name, when: 'rejected at the cap' },
      { from: ESCALATE_CASE.name, to: RUN_ENDS, when: 'the stall is recorded' },
      { from: A_STEP_FAILS, to: RUN_ENDS, when: 'a step fails' },
    ],
  })('Draft skill feedback', {
    payload: DraftRequest.fields,
    idempotencyKey: ({ run, round }) => `${run}:${round}`,
    success: Drafted,
    error: Schema.String,
  });
  const draftLayer = draftWorkflow.toLayer(payload => Effect.gen(function* () {
    const request = payload as typeof DraftRequest.Type;
    let rejected: { drafted: typeof Drafted.Type; reason: string } | undefined;
    for (let attempt = 1; attempt <= CASE_ATTEMPTS; attempt++) {
      const call = attempt === 1 ? undefined : { call: attempt };
      const drafted = yield* WRITE_DRAFT.run(writeDraft({ ...request, attempt, ...(rejected === undefined ? {} : { rejected }) }), call);
      if (rejected === undefined && !drafted.candidates.some(candidate => candidate.applies)) return drafted;
      const replay = yield* RUN_CURRENT_CASE.run(runCurrentCase(drafted, request.item), call);
      const verdict = yield* VERIFY_CASE.run(verifyCase(drafted, request.item, replay), call);
      if (verdict.valid) return { ...drafted, caseVerdict: verdict };
      rejected = { drafted, reason: verdict.reason };
      if (attempt === CASE_ATTEMPTS) {
        const stall = { item: request.item, run: request.run, round: request.round, attempts: attempt, draftFile: drafted.file, verdict };
        yield* ESCALATE_CASE.run(Effect.as(writeJson(path.join(runFolder(deps.folders, request.run), roundFile('stall-alert', request.round)), stall), stall));
        return { ...drafted, caseVerdict: verdict, caseReason: `stall alert after ${attempt} attempts: ${verdict.reason}` };
      }
    }
    return yield* Effect.fail('Draft ended without a verdict');
  }));
  const DRAFT = defineSubWorkflow({ as: 'Draft', workflow: draftWorkflow, at, success: Drafted });

  const workflow = defineWorkflow<Outcome>({
    at, item: 'feedback item', finishedWord: 'installed',
    // Draft, A/B and the Opus judge in Calibrate and Judge run on the writer; Classify, Choose examples and Install set Jev.
    model: deps.models.writer,
    description: WORKFLOW_DESCRIPTION,
    steps: () => [PICK, CALIBRATE, CLASSIFY, DRAFT, CHOOSE, AB, JUDGE, INSTALL],
    picksQueueHead: true,
    pending: () => Effect.orElseSucceed(Effect.map(deps.intake.open(), open => {
      const stall = deps.billing.current();
      return stall === null
        ? { lines: [{ label: 'feedback items to install', items: open }], waits: [] }
        : { lines: [], waits: open.length === 0 ? [] : [{ label: `Stall alert: ${stall.reason}. ${stall.billingUrl}`, on: 'TypeSafe API credits', items: open }] };
    }), () => ({ lines: [], waits: [] })),
    taskInputs,
    outcomes: (o) => (o.item === null ? [] : [{ subject: o.item, outcome: o.outcome, finished: o.finished }]),
    graph: () => [
      { from: RUN_STARTS, to: PICK.name, when: 'each run' },
      { from: PICK.name, to: CALIBRATE.name, when: 'an item picked' },
      { from: CALIBRATE.name, to: CLASSIFY.name, when: 'the judge agrees with him at least as often as the Opus judge did' },
      { from: CALIBRATE.name, to: RUN_ENDS, when: 'the judge agrees with him less often: no model call is spent on the item' },
      { from: PICK.name, to: RUN_ENDS, when: 'the run is past its run limit' },
      { from: CLASSIFY.name, to: DRAFT.name, when: 'always' },
      { from: DRAFT.name, to: CHOOSE.name, when: 'a candidate applies and Draft validated its case, in the first round that has one' },
      { from: DRAFT.name, to: AB.name, when: 'a candidate applies and Draft validated its case, once the examples are chosen' },
      { from: DRAFT.name, to: DRAFT.name, when: 'no candidate applies, and a round is left: the next reads why' },
      { from: DRAFT.name, to: RUN_ENDS, when: 'no candidate applies in the last round, or the case still passes under the current skill' },
      { from: CHOOSE.name, to: AB.name, when: 'always' },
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
      const drafted: typeof Drafted.Type = yield* DRAFT.run({ item, run, classified, round, previous }, call);
      if (drafted.caseVerdict?.valid !== false && !drafted.candidates.some((c) => c.applies)) {
        const why = drafted.candidates.map((c) => c.why).join('; ');
        outcome = `no candidate applies: ${why}`;
        previous = { drafted, whyNoneWon: `none applied: ${why}` };
        continue;
      }
      if (drafted.caseVerdict?.valid !== true) {
        return { item, outcome: `Draft has no valid feedback case: ${drafted.caseReason ?? 'fresh case validation is needed'}`, finished: false };
      }
      chosen = chosen ?? (yield* CHOOSE.run(choose(classified)));
      // Replies to a text that has changed since (another machine's edit pulled between rounds) are not this text's: written again.
      const reuse = drafted.supersession === undefined && currentText !== null && currentText.sha === drafted.draftedOn ? currentText : null;
      const replies: typeof Replies.Type = yield* AB.run(ab({ run, drafted, chosen, item, round, currentTextReplies: reuse === null ? null : reuse.replies, ...(reuse?.writer === undefined ? {} : { previousWriter: reuse.writer }) }), call);
      const ranked: typeof Ranked.Type = yield* JUDGE.run(judge({ run, replies, round, drafted, currentTextVerdicts: reuse === null || replies.reused === false ? null : reuse.verdicts, ...(drafted.supersession === undefined ? {} : { supersession: drafted.supersession }) }), call);
      if (ranked.winner !== null) {
        const installed = yield* INSTALL.run(install({ item, run, drafted, winner: ranked.winner, ...(ranked.supersession === undefined ? {} : { supersession: ranked.supersession, pairedPreservation: ranked.pairedPreservation === true }) }));
        return { item, outcome: `installed in ${installed.skill} (${installed.wordsBefore} to ${installed.wordsAfter} words)${round === 1 ? '' : `, from draft ${round}`}`, finished: true };
      }
      outcome = `no candidate wins: ${ranked.why}`;
      previous = { drafted, whyNoneWon: ranked.why };
      currentText = { sha: drafted.draftedOn, replies: replies.file, verdicts: ranked.file, ...(replies.writer === undefined ? {} : { writer: replies.writer }) };
    }
    return { item, outcome: `after ${DRAFT_ROUNDS} drafts, ${outcome}`, finished: false };
  }));

  return { workflow, layer: Layer.merge(layer, draftLayer), readyCount, steps: { PICK, CLASSIFY, DRAFT, CHOOSE, CALIBRATE, AB, JUDGE, INSTALL } };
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

const passesCase = (judged: ReadonlyArray<{ readonly version: number; readonly caseId: string; readonly pass: boolean }>, version: number, caseId: string) => {
  const samples = judged.filter(j => j.version === version && j.caseId === caseId);
  return samples.filter(sample => sample.pass).length * 2 > samples.length;
};

/** Each version's passes, the cases it loses that the current text wins, and the winner. Pure. */
export const rank = (judged: ReadonlyArray<{ readonly caseId: string; readonly version: number; readonly pass: boolean; readonly score: number }>) => {
  const versions = [...new Set([0, ...judged.map((j) => j.version)])].sort((a, b) => a - b);
  const caseIds = [...new Set(judged.map((j) => j.caseId))];

  const rows = versions.map((v) => ({
    version: v === 0 ? 'current' : `candidate ${v}`,
    passes: caseIds.filter((c) => passesCase(judged, v, c)).length,
    of: caseIds.length,
    score: judged.filter((j) => j.version === v).reduce((s, j) => s + j.score, 0),
    losesTo: v === 0 ? [] : caseIds.filter((c) => passesCase(judged, 0, c) && !passesCase(judged, v, c)),
  }));
  const ownCase = caseIds.find((c) => c.startsWith('this item'));
  const eligible = versions.filter((v) => v !== 0 && rows[versions.indexOf(v)]!.losesTo.length === 0 && ownCase !== undefined && passesCase(judged, v, ownCase));
  const best = eligible.sort((a, b) => rows[versions.indexOf(b)]!.passes - rows[versions.indexOf(a)]!.passes || rows[versions.indexOf(b)]!.score - rows[versions.indexOf(a)]!.score)[0];
  const why = best === undefined
    ? `no candidate passes the item's own case without failing a case the current text passes (${rows.map((r) => `${r.version}: ${r.passes}/${r.of}`).join(', ')})`
    : `candidate ${best} passes ${rows[versions.indexOf(best)]!.passes} of ${caseIds.length} cases, the current text ${rows[0]!.passes}`;
  return { versions: rows, winner: best ?? null, why };
};
