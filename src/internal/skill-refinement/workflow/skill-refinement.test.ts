/**
 * One feedback item through the whole workflow, on the real engine and platform storage in a scratch folder, with Jev and
 * the generative model faked: the fakes keep the real calls' shapes and spend, and decide by the text they are given.
 */
import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Layer, pipe } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { Jev, type IJev } from '../jev/interface';
import { Writer, WriterError, type IWriter, type WriterBackend } from '../writer/interface';
import { selectWriter, unavailable } from '../../writer/selection';
import { SkillFilesLive } from '../skills/skill-text';
import { installedFolder, intakeFolder, platformDatabase, type WorkflowFolders } from '../paths';
import { makeService } from '../service';
import { AgentStep, SET_WORKFLOW_RUNS_SQL } from '@jive-sh/workflow-platform';
import { chanceOfGain, chooseExamples, draftPrompt, failureReasons, MORE_SAMPLES, moreRepliesNeeded, placeBySkill, rank, REGRESSION_CHANCE, reviseDraftPrompt, SAMPLES, WORKFLOW } from './skill-refinement';
import { actionJudgePrompt, judgeOf, writerPrompt } from '../evals/cases';
import { CONSOLIDATION } from './consolidation';

const root = path.join(import.meta.dir, '../../../../.synctest', `skill-refinement-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** The Opus judge failed the reply he objected to and passed the one he labelled good. */
const OPUS_GRADES = [{ case: 'case-01', pass: false }, { case: 'case-02', pass: false }, { case: 'good-01', pass: true }];

/** The original action-judge prompt failed the action original he objected to. */
const OPUS_ACTION_GRADES = [{ case: 'case-01', pass: false }];

const RULE = '- Reply before any tool call.';
const BETTER = '- **Reply before any tool call.** BETTER-RULE';

const setUp = (name: string): WorkflowFolders => {
  const folders = { local: path.join(root, name, 'local'), skills: path.join(root, name, 'skills') };
  const skill = path.join(folders.skills, 'agentic-collaboration');
  fs.mkdirSync(path.join(skill, 'evals', 'cases'), { recursive: true });
  fs.mkdirSync(path.join(skill, 'examples'), { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), `---\nname: agentic-collaboration\n---\n\n## 2. Replies\n${RULE}\n\n## 1. Feedback\n### Changing skills\n- Test before installing.\n`);
  fs.writeFileSync(path.join(skill, 'history.md'), '# History\n');
  fs.mkdirSync(path.join(folders.skills, 'autonomous-skill-refinement'), { recursive: true });
  fs.writeFileSync(path.join(folders.skills, 'autonomous-skill-refinement', 'SKILL.md'), '---\nname: autonomous-skill-refinement\n---\n\n## 3. What a good change is\n1. Improve the skills.\n');
  const action = { state_before: ['a thread is running'], wanted: 'a reply first', went_wrong: 'a tool call first' };
  fs.writeFileSync(path.join(skill, 'evals', 'cases', 'case-01.json'), JSON.stringify({ id: 'case-01', kind: 'action', his_question: 'status?', original_reply: 'bad: ran a tool first', his_reaction: 'reply first', action }));
  // Two reply cases, which Jev judges and is calibrated on: one he objected to, one he labelled good.
  const intended = { facts: ['the build is green'], he_must_do: 'nothing', intended_meaning: 'the build is green' };
  fs.writeFileSync(path.join(skill, 'evals', 'cases', 'case-02.json'), JSON.stringify({ id: 'case-02', his_question: 'is the build green?', original_reply: 'bad: a wall of logs', his_reaction: 'just tell me', intended }));
  fs.writeFileSync(path.join(skill, 'evals', 'cases', 'good-01.json'), JSON.stringify({ id: 'good-01', kind: 'good', his_question: 'is the build green?', original_reply: 'GOOD: yes, green', his_reaction: 'good', intended }));
  fs.mkdirSync(path.join(folders.local, 'intake'), { recursive: true });
  fs.writeFileSync(path.join(folders.local, 'intake', '2026-11-17T00-00-00-reply-first.md'), 'His words: "reply first". What drew it: I ran a tool before replying.');
  // Skill consolidation is due on skills with no consolidation recorded; these tests are of Skill refinement alone, so it starts no run.
  const limits = new Database(platformDatabase(folders), { create: true });
  try {
    limits.run('CREATE TABLE IF NOT EXISTS workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
    limits.query(SET_WORKFLOW_RUNS_SQL).run(CONSOLIDATION, 0, Date.now() / 1000);
  } finally { limits.close(); }
  return folders;
};

/** The judge's criteria where yes passes, and where no passes (`evals/cases.ts`). */
const POSITIVE = new Set(['meaning_match', 'answer_first', 'does_what_he_wanted']);
const NEGATIVE = new Set(['needs_history', 'undefined_labels', 'misleading_ambiguity', 'too_long', 'follow_up_needed', 'adds_unasked', 'keeps_what_he_rejected', 'unstated_guess']);
const jevCalls: string[] = [];
const fakeJev: IJev = {
  *ask(input) {
    const questions = input.questions as Record<string, { type: string }>;
    const state = JSON.stringify(input.state);
    const good = state.includes('GOOD') || state.includes('REPLY: Done:');
    jevCalls.push(Object.keys(questions).join(','));
    const answers: Record<string, unknown> = {};
    for (const [key, q] of Object.entries(questions)) {
      if (key === 'skill') answers[key] = { choice: 'agentic-collaboration', confidence: 0.9, probabilities: { 'agentic-collaboration': 0.9, 'autonomous-skill-refinement': 0.1 } };
      else if (key === 'section') answers[key] = { choice: 'agentic-collaboration § 2. Replies', confidence: 0.9, probabilities: { 'agentic-collaboration § 2. Replies': 0.9, 'agentic-collaboration § 1. Feedback › Changing skills': 0.1 } };
      else if (key === 'kind') answers[key] = { choice: 'repeat', confidence: 0.8, probabilities: {} };
      // A good reply, or the calibration's control (a plan exactly as he wanted), reads well; anything else scores below every cut.
      else if (POSITIVE.has(key)) answers[key] = good ? 0.9 : 0.02;
      else if (NEGATIVE.has(key)) answers[key] = good ? 0.1 : 0.9;
      // Only a case marked as contradicted by his newer words is one he contradicts.
      else if (key === 'contradicts') answers[key] = state.includes('CONTRADICTED') ? 0.95 : 0.05;
      else if (q.type === 'noul') answers[key] = 0.9;
    }
    return { answers: answers as never, model: 'jev-1.14.0', inputTokens: 100, outputTokens: 0 };
  },
};

const spend = { model: 'claude-opus-5-5', inputTokens: 3, cacheReadTokens: 10, cacheWriteTokens: 20, outputTokens: 5, costUsd: 0.01 };
/** The fake writer's calls, by what each was for. */
const writerCalls: string[] = [];
const fakeWriter: IWriter = {
  *write(input) {
    // The Opus judge of an action case: it passes a plan that is GOOD.
    if (input.prompt.startsWith('Grade what an agent decided')) {
      writerCalls.push('judge');
      const good = input.prompt.includes('GOOD');
      return { spend, text: JSON.stringify({ does_what_he_wanted: good, adds_unasked: false, keeps_what_he_rejected: !good, unstated_guess: false, why: 'fake' }) };
    }
    writerCalls.push(input.prompt.includes('Return only JSON: {"candidates"') ? 'draft' : 'reply');
    if (input.prompt.includes('Return only JSON: {"candidates"')) {
      return { spend, text: JSON.stringify({
        candidates: [
          { summary: 'makes the rule prominent', edits: [{ find: RULE, replace: BETTER }] },
          { summary: 'edits text that is not there', edits: [{ find: 'no such line', replace: 'x' }] },
        ],
        history: '## Reply before any tool call\n2026-11-17: "reply first".',
        example: { name: 'tool-call-before-reply.md', text: '# Tool call before the reply\n' },
        eval_case: { his_question: 'status?', original_reply: 'ran a tool', his_reaction: 'reply first', state_before: ['a thread runs'], wanted: 'a reply first', went_wrong: 'a tool call first' },
      }) };
    }
    return { spend, text: input.system.includes('BETTER-RULE') || input.prompt.includes('a thread runs') ? 'GOOD reply first' : 'bad: a tool call first' };
  },
};

test('one item is classified, drafted, A/B tested, judged and installed, every step recorded with its spend', async () => {
  const folders = setUp('installs');
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(
      Layer.succeed(Jev, fakeJev),
      Layer.succeed(Writer, fakeWriter),
      // The server holds what this copy last wrote: the skill's own latest edit, as after a push.
      SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
    ),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(fs.existsSync(record)).toBe(true);
  // A moment for the run's end to be recorded after its last step.
  await Bun.sleep(1500);

  const skill = fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), 'utf8');
  expect(skill).toContain(BETTER);
  expect(fs.existsSync(path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases', 'case-02.json'))).toBe(true);
  expect(fs.existsSync(path.join(folders.skills, 'agentic-collaboration', 'examples', 'tool-call-before-reply.md'))).toBe(true);
  expect(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'history.md'), 'utf8')).toContain('"reply first"');

  const db = new Database(platformDatabase(folders), { readonly: true });
  // The first run's steps: the run that starts after it waits at Pick, with nothing left to pick.
  const steps = db.query('SELECT step, outcome, requests, fresh, cache_read, model FROM step_runs WHERE run = (SELECT run FROM step_runs ORDER BY id LIMIT 1) ORDER BY id').all() as Array<{ step: string; outcome: string; requests: number; fresh: number; cache_read: number; model: string | null }>;
  db.close();
  expect(steps.map((s) => s.step)).toEqual(['Pick', 'Calibrate judge', 'Classify', 'Draft', 'Choose examples', 'Retire cases', 'A/B', 'Judge', 'Install']);
  expect(steps.every((s) => s.outcome === 'success')).toBe(true);
  expect(steps.find((s) => s.step === 'Draft')).toMatchObject({ requests: 1, fresh: 3, cache_read: 10 });
  // Three chosen cases and the item's own, under the current text and the one candidate that applies, two samples each.
  expect(steps.find((s) => s.step === 'A/B')?.requests).toBe(4 * 2 * 2);
  // The Judge step routes by case kind: case-01 and the item's own (action) to the Opus judge, case-02 and good-01 (reply) to Jev.
  expect(steps.find((s) => s.step === 'Judge')?.requests).toBe(16);
  // Two action cases, two versions, two samples; and calibration's one grade of case-01's original.
  expect(writerCalls.filter((c) => c === 'judge').length).toBe(2 * 2 * 2 + 1);
  const judged = JSON.parse(fs.readFileSync(fs.readdirSync(path.join(folders.local, 'runs')).map((r) => path.join(folders.local, 'runs', r, 'judged.json')).find((p) => fs.existsSync(p))!, 'utf8')) as { judged: Array<{ caseId: string; judge: string }> };
  expect(Object.fromEntries(judged.judged.map((j) => [j.caseId.startsWith('this item') ? 'own' : j.caseId, j.judge]))).toEqual({ 'case-01': 'opus', own: 'opus', 'case-02': 'jev', 'good-01': 'jev' });
  // The installed case records where Classify placed its item; the cases that had no section record Jev's answer.
  const caseOf = (file: string) => JSON.parse(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases', file), 'utf8')) as { section?: { skill: string; label: string; by: string } };
  expect(caseOf('case-03.json').section).toMatchObject({ skill: 'agentic-collaboration', label: 'agentic-collaboration § 2. Replies', by: 'Classify' });
  expect(caseOf('case-01.json').section).toMatchObject({ skill: 'agentic-collaboration', label: 'agentic-collaboration § 2. Replies', by: 'Choose examples' });
  // Not awaited: the next run waits at Pick, and the engine gives a waiting run minutes to finish before it closes.
  void service.runtime.dispose();
}, 90_000);

test('a case his newer words contradict is retired with his quote, never tested again, and its number never reused', async () => {
  const folders = setUp('retires');
  const cases = path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases');
  const old = JSON.parse(fs.readFileSync(path.join(cases, 'case-02.json'), 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(path.join(cases, 'case-02.json'), JSON.stringify({ ...old, his_reaction: 'CONTRADICTED: just tell me' }));
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, fakeWriter), SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(fs.existsSync(record)).toBe(true);
  await Bun.sleep(1500);

  // Moved, never deleted, with the item that contradicts it, when, and his words.
  expect(fs.existsSync(path.join(cases, 'case-02.json'))).toBe(false);
  const retired = JSON.parse(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'evals', 'retired', 'case-02.json'), 'utf8')) as { id: string; retired: { by: string; quote: string; contradicts: number; at: string } };
  expect(retired).toMatchObject({ id: 'case-02', retired: { by: '2026-11-17T00-00-00-reply-first', quote: 'reply first', contradicts: 0.95 } });
  // The item's own case takes the next number past the retired one, so case-02 still names one case.
  expect(fs.existsSync(path.join(cases, 'case-03.json'))).toBe(true);
  // Nothing judged it, and the retirement is in the run's records.
  const judged = JSON.parse(fs.readFileSync(fs.readdirSync(path.join(folders.local, 'runs')).map((r) => path.join(folders.local, 'runs', r, 'judged.json')).find((p) => fs.existsSync(p))!, 'utf8')) as { judged: Array<{ caseId: string }> };
  expect(judged.judged.some((j) => j.caseId === 'case-02')).toBe(false);
  const db = new Database(platformDatabase(folders), { readonly: true });
  const step = db.query("SELECT reason FROM step_runs WHERE step = 'Retire cases' ORDER BY id LIMIT 1").get() as { reason: string } | null;
  db.close();
  expect(step?.reason).toBe('1 of 3 cases retired');
  void service.runtime.dispose();
}, 90_000);

test('a candidate that passes fewer of a case\'s replies than the current text never wins on two replies, though neither passes most of them', () => {
  // The install of 2026-12-08 this stops: the current text passed one of case-35's two replies, the winner none.
  const judged = [
    { caseId: 'case-35', version: 0, score: 0.9, pass: true }, { caseId: 'case-35', version: 0, score: 0.1, pass: false },
    { caseId: 'case-35', version: 1, score: 0.1, pass: false }, { caseId: 'case-35', version: 1, score: 0.1, pass: false },
    { caseId: 'this item (x)', version: 0, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 0, score: 0.9, pass: true },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.9, pass: true },
  ];
  expect(rank({ judged }).winner).toBeNull();
  // One reply apart: undecided until more replies are written, under both texts and of that case only.
  expect(rank({ judged }).versions[1]).toMatchObject({ losesTo: [], undecided: ['case-35'] });
  expect(moreRepliesNeeded(judged)).toEqual([
    { caseId: 'case-35', version: 0, from: SAMPLES, to: SAMPLES + MORE_SAMPLES },
    { caseId: 'case-35', version: 1, from: SAMPLES, to: SAMPLES + MORE_SAMPLES },
  ]);
});

/** A version's replies of a case, passing as `passes` says, in the order written. */
const repliesOf = (input: { readonly caseId: string; readonly version: number; readonly passes: ReadonlyArray<boolean> }) =>
  input.passes.map((pass) => ({ caseId: input.caseId, version: input.version, pass, score: pass ? 0.9 : 0.1 }));
const ownCasePassed = [...repliesOf({ caseId: 'this item (x)', version: 0, passes: [false, false] }), ...repliesOf({ caseId: 'this item (x)', version: 1, passes: [true, true] })];

test('a candidate one reply behind the current text on a case still wins when more replies show the gap is chance', () => {
  // Two replies each: the current text passes 2, the candidate 1. Four more each: the current text passes 3, the candidate 4, so 5 of 6 each.
  const judged = [
    ...repliesOf({ caseId: 'case-07', version: 0, passes: [true, true, true, true, true, false] }),
    ...repliesOf({ caseId: 'case-07', version: 1, passes: [true, false, true, true, true, true] }),
    ...ownCasePassed,
  ];
  expect(moreRepliesNeeded(judged)).toEqual([]);
  expect(rank({ judged }).versions[1]).toMatchObject({ losesTo: [], undecided: [] });
  expect(rank({ judged }).winner).toBe(1);
  // Passes and the gain line count each case's first two replies only, as before more were written.
  expect(rank({ judged }).why).toContain('replies 3 of 4 against 2 of 4');
});

test('a candidate one reply behind the current text on a case loses it when more replies show the current text passes it more often', () => {
  // Two replies each: the current text passes 2, the candidate 1. Four more each: the current text passes all, the candidate
  // none, so 6 of 6 against 1 of 6, a lead chance gives under 1% of the time.
  const judged = [
    ...repliesOf({ caseId: 'case-07', version: 0, passes: [true, true, true, true, true, true] }),
    ...repliesOf({ caseId: 'case-07', version: 1, passes: [true, false, false, false, false, false] }),
    ...ownCasePassed,
  ];
  expect(chanceOfGain({ candidate: 6, current: 1, samples: 6 })).toBeLessThan(REGRESSION_CHANCE);
  expect(rank({ judged }).versions[1]).toMatchObject({ losesTo: ['case-07'], undecided: [] });
  expect(rank({ judged }).winner).toBeNull();
});

test('a candidate two replies behind the current text on a case loses it at once, with no more replies written', () => {
  const judged = [...repliesOf({ caseId: 'case-07', version: 0, passes: [true, true] }), ...repliesOf({ caseId: 'case-07', version: 1, passes: [false, false] }), ...ownCasePassed];
  expect(rank({ judged }).versions[1]).toMatchObject({ losesTo: ['case-07'], undecided: [] });
  expect(moreRepliesNeeded(judged)).toEqual([]);
});

test("a later round's candidate is compared on as many of the current text's replies as it has, and only it gets more", () => {
  // The current text already has six replies of case-07 from round 1; round 2's candidate has two, one behind its first two.
  const judged = [
    ...repliesOf({ caseId: 'case-07', version: 0, passes: [true, true, false, true, true, true] }),
    ...repliesOf({ caseId: 'case-07', version: 2, passes: [true, false] }),
    ...repliesOf({ caseId: 'this item (x)', version: 0, passes: [false, false] }), ...repliesOf({ caseId: 'this item (x)', version: 2, passes: [true, true] }),
  ];
  expect(rank({ judged }).versions[1]).toMatchObject({ undecided: ['case-07'] });
  expect(moreRepliesNeeded(judged)).toEqual([{ caseId: 'case-07', version: 2, from: SAMPLES, to: SAMPLES + MORE_SAMPLES }]);
});

test('a win says how often chance alone gives a gain that size', () => {
  expect(chanceOfGain({ candidate: 5, current: 5, samples: 10 })).toBe(1);
  // 2 of 2 against 0 of 2: one draw in six gives it with equal pass rates.
  expect(chanceOfGain({ candidate: 2, current: 0, samples: 2 })).toBeCloseTo(1 / 6, 5);
  expect(chanceOfGain({ candidate: 20, current: 5, samples: 20 })).toBeLessThan(0.001);
  const judged = [
    { caseId: 'this item (x)', version: 0, score: 0.1, pass: false }, { caseId: 'this item (x)', version: 0, score: 0.1, pass: false },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.9, pass: true },
  ];
  expect(rank({ judged }).why).toContain('replies 2 of 2 against 0 of 2, a gain chance gives 17% of the time');
});

test('a judge that agrees with him less often than the Opus judge ends the run before any model call', async () => {
  const folders = setUp('uncalibrated');
  let writes = 0;
  // A judge that passes every reply: it passes case-02, a reply he objected to, so it agrees on 1 of 2 reply cases against the Opus judge's 2 of 2.
  const lenientJev: IJev = {
    *ask(input) {
      const answers: Record<string, unknown> = {};
      for (const key of Object.keys(input.questions as Record<string, unknown>)) answers[key] = POSITIVE.has(key) ? 0.9 : 0.1;
      return { answers: answers as never, model: 'jev-1.14.0', inputTokens: 100, outputTokens: 0 };
    },
  };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    // Calibration's Opus grades of the action originals are the only writer calls expected; it fails them, as he did.
    Layer.mergeAll(Layer.succeed(Jev, lenientJev), Layer.succeed(Writer, { *write(input) { if (input.prompt.startsWith('Grade what an agent decided')) return { spend, text: JSON.stringify({ does_what_he_wanted: false, adds_unasked: false, keeps_what_he_rejected: true, unstated_guess: false, why: 'fake' }) }; writes++; return yield* Effect.die('no writer call is expected'); } }), SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [] })),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  const db = () => new Database(platformDatabase(folders), { readonly: true });
  const notes = () => { const d = db(); try { return d.query("SELECT why FROM task_notes WHERE kind = 'outcome'").all() as Array<{ why: string }>; } catch { return []; } finally { d.close(); } };
  for (let waited = 0; notes().length === 0 && waited < 30_000; waited += 250) await Bun.sleep(250);
  expect(notes()[0]?.why).toContain('the judge is not calibrated: Jev agrees with Alex on 1 of 2 original replies');
  const d = db();
  const steps = (d.query('SELECT step FROM step_runs WHERE run = (SELECT run FROM step_runs ORDER BY id LIMIT 1) ORDER BY id').all() as Array<{ step: string }>).map((r) => r.step);
  d.close();
  expect(steps).toEqual(['Pick', 'Calibrate judge']);
  expect(writes).toBe(0);
  void service.runtime.dispose();
}, 60_000);

test("the action judge grades only the point his reaction is about, never the rest of the task", () => {
  const prompt = actionJudgePrompt({ id: 'c', kind: 'action', his_question: 'Fix the passkey hole, with tests.', original_reply: 'Locked creation to Alex.', his_reaction: 'anyone can create an organization', action: { state_before: [], wanted: 'Organization creation stays open to every account.', went_wrong: 'Creation was locked to one account.' } }, 'PLAN: ... REPLY: ...');
  expect(prompt).toContain('Grade only the point his reaction is about');
  expect(prompt).toContain('how complete the code or tests are');
});

test('the judge goes by case kind: an action case to the Opus judge, any other to Jev', () => {
  const base = { his_question: 'q', original_reply: 'r', his_reaction: 'x' };
  expect(judgeOf({ id: 'a', kind: 'action', ...base })).toBe('opus');
  expect(judgeOf({ id: 'b', ...base })).toBe('jev');
  expect(judgeOf({ id: 'c', kind: 'good', ...base })).toBe('jev');
});

test('a candidate that fails a case the current text passes never wins', () => {
  const judged = [
    { caseId: 'case-01', version: 0, score: 0.9, pass: true }, { caseId: 'case-01', version: 0, score: 0.9, pass: true },
    { caseId: 'case-01', version: 1, score: 0.1, pass: false }, { caseId: 'case-01', version: 1, score: 0.1, pass: false },
    { caseId: 'this item (x)', version: 0, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 0, score: 0.9, pass: true },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.9, pass: true },
  ];
  expect(rank({ judged }).winner).toBeNull();
  expect(rank({ judged }).versions[1]).toMatchObject({ losesTo: ['case-01'] });
});

test("a candidate that does not pass the item's own case never wins", () => {
  const judged = [
    { caseId: 'this item (x)', version: 0, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 0, score: 0.9, pass: true },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.2, pass: false },
  ];
  expect(rank({ judged }).winner).toBeNull();
});

test("a candidate that passes the item's own case wins although the current skill fails it, which every feedback item's current skill does", () => {
  const judged = [
    { caseId: 'this item (x)', version: 0, score: 0.1, pass: false }, { caseId: 'this item (x)', version: 0, score: 0.1, pass: false },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.9, pass: true },
  ];
  expect(rank({ judged }).winner).toBe(1);
});

test('an item whose current skill fails its own case installs the candidate that passes it, in the same run', async () => {
  const folders = setUp('current-fails-own-case');
  const writer: IWriter = { *write(input) {
    if (input.system.startsWith('You are an agent working for Alex') && input.prompt.includes('a thread runs')
      && !input.system.includes('BETTER-RULE')) return { spend, text: 'bad current reply' };
    return yield* fakeWriter.write(input);
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)], now: () => Date.now() / 1000 },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, writer), SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; !fs.existsSync(record) && waited < 15_000; waited += 250) await Bun.sleep(250);
    expect(fs.existsSync(record)).toBe(true);
    expect(outcomesOf(folders).some((o) => o.includes('A/B held'))).toBe(false);
  } finally { void service.runtime.dispose(); }
}, 40_000);

/**
 * A service whose current text passes every reply of case-02, asked here as "is the deploy done?", and whose candidate
 * passes its replies of it except those `candidateFails` names by the order they are written in (0 for the first).
 */
const oneReplyBehindService = (input: { readonly folders: WorkflowFolders; readonly candidateFails: (written: number) => boolean }) => {
  const cases = path.join(input.folders.skills, 'agentic-collaboration', 'evals', 'cases');
  const old = JSON.parse(fs.readFileSync(path.join(cases, 'case-02.json'), 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(path.join(cases, 'case-02.json'), JSON.stringify({ ...old, his_question: 'is the deploy done?' }));
  let candidateReplies = 0;
  const writer: IWriter = { *write(written) {
    if (!written.system.startsWith('You are an agent working for Alex') || !written.prompt.includes('is the deploy done?')) return yield* fakeWriter.write(written);
    if (!written.system.includes('BETTER-RULE')) return { spend, text: 'GOOD: deployed' };
    candidateReplies += 1;
    return { spend, text: input.candidateFails(candidateReplies - 1) ? 'bad: a wall of logs' : 'GOOD: deployed' };
  } };
  return makeService(
    { folders: input.folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(input.folders)] },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, writer), SkillFilesLive({ root: input.folders.skills, syncedNames: () => new Set(fs.readdirSync(input.folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(input.folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
};

/** The first run's verdicts of case-02, by version, in the order written. */
const case02Verdicts = (folders: WorkflowFolders) => {
  const run = fs.readdirSync(path.join(folders.local, 'runs')).map((r) => path.join(folders.local, 'runs', r)).find((r) => fs.existsSync(path.join(r, 'judged.json')))!;
  const { judged } = JSON.parse(fs.readFileSync(path.join(run, 'judged.json'), 'utf8')) as { judged: Array<{ caseId: string; version: number; pass: boolean }> };
  const of = (version: number) => judged.filter((j) => j.caseId === 'case-02' && j.version === version).map((j) => j.pass);
  return { run, current: of(0), candidate: of(1) };
};

test('a candidate one reply behind the current text on a case gets more replies of it, and installs when they show the gap is chance', async () => {
  const folders = setUp('one-reply-behind-by-chance');
  // Its second reply of case-02 fails; the four more it gets all pass.
  const service = oneReplyBehindService({ folders, candidateFails: (written) => written === 1 });
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(fs.existsSync(record)).toBe(true);
    const verdicts = case02Verdicts(folders);
    expect(verdicts.current).toEqual([true, true, true, true, true, true]);
    expect(verdicts.candidate.filter((pass) => !pass)).toHaveLength(1);
    expect(verdicts.candidate).toHaveLength(SAMPLES + MORE_SAMPLES);
    // Only case-02's more replies were written: four under each text.
    expect(JSON.parse(fs.readFileSync(path.join(verdicts.run, 'replies-more.json'), 'utf8'))).toHaveLength(2 * MORE_SAMPLES);
    const db = new Database(platformDatabase(folders), { readonly: true });
    const judge = db.query("SELECT reason FROM step_runs WHERE step = 'Judge' ORDER BY id LIMIT 1").get() as { reason: string };
    db.close();
    expect(judge.reason).toContain('8 more replies of 1 case a candidate passed one reply fewer of than the current text');
  } finally { void service.runtime.dispose(); }
}, 90_000);

test('a candidate one reply behind the current text on a case never installs when more replies show it passes the case less often', async () => {
  const folders = setUp('one-reply-behind-regression');
  // Its first reply of case-02 passes; every one after fails.
  const service = oneReplyBehindService({ folders, candidateFails: (written) => written >= 1 });
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(outcomesOf(folders)[0]).toMatch(/^after 2 drafts, no candidate wins/);
    expect(fs.existsSync(path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json'))).toBe(false);
    const verdicts = case02Verdicts(folders);
    expect(verdicts.current).toEqual([true, true, true, true, true, true]);
    expect(verdicts.candidate).toHaveLength(SAMPLES + MORE_SAMPLES);
    expect(verdicts.candidate.filter((pass) => pass)).toHaveLength(1);
    const ranked = (JSON.parse(fs.readFileSync(path.join(verdicts.run, 'judged.json'), 'utf8')) as { ranked: { versions: Array<{ losesTo: Array<string> }> } }).ranked;
    expect(ranked.versions[1]!.losesTo).toEqual(['case-02']);
  } finally { void service.runtime.dispose(); }
}, 90_000);

test('an item 0.10.4 to 0.14.0 held because its current skill failed its own case runs again at once, and installs', async () => {
  const folders = setUp('held-by-0.10.4');
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)], now: () => Date.now() / 1000 },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, fakeWriter), SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
  const item = '2026-11-17T00-00-00-reply-first';
  const task = { workflow: WORKFLOW, item };
  const held = "A/B held: the current skill did not pass the item's own case";
  const record = path.join(installedFolder(folders), item + '.json');
  try {
    await service.runtime.runPromise(Effect.void);
    // Seconds ago, so the old rule's hour-long wait would not have passed yet.
    await Effect.runPromise(service.platform.tasks.appendOutcome({ workflow: WORKFLOW, run: 'old-run', subject: item, outcome: `${held}. the current skill failed the feedback case`, finished: false, inputs: null, blocked: held }));
    expect((await Effect.runPromise(service.platform.tasks.statusOf(task))).status).toBe('blocked');
    await service.wakeDueRetries();
    await service.turn();
    for (let waited = 0; !fs.existsSync(record) && waited < 15_000; waited += 250) await Bun.sleep(250);
    expect(fs.existsSync(record)).toBe(true);
  } finally { void service.runtime.dispose(); }
}, 40_000);

test('a run with no winner notes why each failing reply failed, for the next Draft of the item', () => {
  const verdict = { does_what_he_wanted: true, adds_unasked: true, keeps_what_he_rejected: false, unstated_guess: false, why: 'it also deletes the old key copy' };
  const reasons = failureReasons([
    { caseId: 'this item (x)', version: 1, sample: 0, pass: false, judge: 'opus', verdict },
    { caseId: 'this item (x)', version: 1, sample: 1, pass: true, judge: 'opus', verdict: { ...verdict, adds_unasked: false } },
    { caseId: 'case-02', version: 0, sample: 1, pass: false, judge: 'jev', answers: { meaning_match: 0.9, answer_first: 0.2, too_long: 0.8 } },
  ]);
  expect(reasons).toEqual(['this item (x) candidate 1 sample 0: it also deletes the old key copy', 'case-02 current sample 1: failed answer_first, too_long']);
});

test("an item goes to the skill its sections hold the most probability in, not to the single likeliest section", () => {
  const sections = [
    { skill: 'effect', label: 'effect § 1. Which conventions win', text: '' },
    { skill: 'senior-swe', label: 'senior-swe § 13. Proactive product sense', text: '' },
    { skill: 'senior-swe', label: 'senior-swe § 2. Decide and act', text: '' },
  ];
  const placed = placeBySkill({ sections, probabilities: { 'effect § 1. Which conventions win': 0.4, 'senior-swe § 13. Proactive product sense': 0.25, 'senior-swe § 2. Decide and act': 0.35 } });
  expect(placed).toMatchObject({ skill: 'senior-swe', section: 'senior-swe § 2. Decide and act', sectionProbability: 0.35 });
  expect(placed.skillProbability).toBeCloseTo(0.6);
});

test('an action judge that passes an original he objected to, where the original prompt failed it, ends the run before any item call', async () => {
  const folders = setUp('lenient-action-judge');
  let writes = 0;
  const lenientOpus: IWriter = {
    *write(input) {
      if (input.prompt.startsWith('Grade what an agent decided')) return { spend, text: JSON.stringify({ does_what_he_wanted: true, adds_unasked: false, keeps_what_he_rejected: false, unstated_guess: false, why: 'fake' }) };
      writes++;
      return yield* Effect.die('no writer call is expected');
    },
  };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, lenientOpus), SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [] })),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  const db = () => new Database(platformDatabase(folders), { readonly: true });
  const notes = () => { const d = db(); try { return d.query("SELECT why FROM task_notes WHERE kind = 'outcome'").all() as Array<{ why: string }>; } catch { return []; } finally { d.close(); } };
  for (let waited = 0; notes().length === 0 && waited < 30_000; waited += 250) await Bun.sleep(250);
  expect(notes()[0]?.why).toContain('the action judge fails 0 of 1 action originals he objected to (original prompt: 1 of 1)');
  expect(writes).toBe(0);
  void service.runtime.dispose();
}, 60_000);

const WEAK = '- Reply before any tool call. WEAK-RULE';
/** Draft's prompts this writer saw, by round: the first draft, then the revise round's. */
const roundPrompts: string[] = [];

/**
 * A writer whose first draft does not win, and whose revise round wins when `reviseWins`: replies pass only under the
 * better rule, as the judges in `fakeWriter` and `fakeJev` decide them. With `skillPulledDuringRoundOne`, the first
 * grade of an A/B reply also edits that skill file, as a pull of another machine's edit would between the rounds.
 */
const roundsWriter = (setting: RoundsSetting): IWriter => {
  let pulled = false;
  return { *write(input) {
    if (input.prompt.startsWith('Grade what an agent decided')) {
      if (setting.skillPulledDuringRoundOne !== null && !pulled && input.prompt.includes('bad: a tool call first')) {
        pulled = true;
        fs.appendFileSync(setting.skillPulledDuringRoundOne, '- A rule pulled from another machine.\n');
      }
      const good = input.prompt.includes('GOOD');
      return { spend, text: JSON.stringify({ does_what_he_wanted: good, adds_unasked: !good, keeps_what_he_rejected: false, unstated_guess: false, why: good ? 'fake pass' : 'it quotes his message back, which he did not want' }) };
    }
    if (input.prompt.includes('Why none of them won')) {
      roundPrompts.push(input.prompt);
      return { spend, text: JSON.stringify({ candidates: [{ summary: 'removes the shared cause', edits: [{ find: RULE, replace: setting.reviseWins ? BETTER : `${RULE} STILL-WEAK` }] }] }) };
    }
    if (input.prompt.includes('Return only JSON: {"candidates"')) {
      roundPrompts.push(input.prompt);
      return { spend, text: JSON.stringify({
        candidates: [{ summary: 'rewords the rule', edits: [{ find: RULE, replace: WEAK }] }],
        history: '## Reply before any tool call\n2026-11-19: "reply first".',
        example: { name: 'tool-call-before-reply.md', text: '# Tool call before the reply\n' },
        eval_case: { his_question: 'status?', original_reply: 'ran a tool', his_reaction: 'reply first', state_before: ['a thread runs'], wanted: 'ROUND-ONE-CASE a reply first', went_wrong: 'a tool call first' },
      }) };
    }
    const baselinePasses = input.prompt.includes('a thread runs') && !input.system.includes('WEAK');
    return { spend, text: input.system.includes('BETTER-RULE') || baselinePasses ? 'GOOD reply first' : 'bad: a tool call first' };
  } };
};

interface RoundsSetting { readonly reviseWins: boolean; readonly skillPulledDuringRoundOne: string | null }

const outcomesOf = (folders: WorkflowFolders): ReadonlyArray<string> => {
  if (!fs.existsSync(platformDatabase(folders))) return [];
  const d = new Database(platformDatabase(folders), { readonly: true });
  try { return (d.query("SELECT why FROM task_notes WHERE kind = 'outcome' ORDER BY id").all() as Array<{ why: string }>).map((r) => r.why); } catch { return []; } finally { d.close(); }
};

const roundsService = (input: { readonly folders: WorkflowFolders } & RoundsSetting) => makeService(
  { folders: input.folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(input.folders)] },
  Layer.mergeAll(
    Layer.succeed(Jev, fakeJev),
    Layer.succeed(Writer, roundsWriter(input)),
    SkillFilesLive({ root: input.folders.skills, syncedNames: () => new Set(fs.readdirSync(input.folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(input.folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
  ),
);

test('with no winner, Draft writes again from why each reply failed, on the same case, and only the new candidates are written and judged', async () => {
  roundPrompts.length = 0;
  const folders = setUp('second-round');
  const service = roundsService({ folders, reviseWins: true, skillPulledDuringRoundOne: null });
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(fs.existsSync(record)).toBe(true);
  await Bun.sleep(1500);

  expect(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), 'utf8')).toContain(BETTER);
  // The revise round read the first round's candidate, the judge's reason and the first round's case.
  expect(roundPrompts).toHaveLength(2);
  expect(roundPrompts[1]).toContain('rewords the rule');
  expect(roundPrompts[1]).toContain('it quotes his message back, which he did not want');
  expect(roundPrompts[1]).toContain('ROUND-ONE-CASE');
  // The installed case is the one both rounds were measured on.
  expect(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases', 'case-03.json'), 'utf8')).toContain('ROUND-ONE-CASE');
  expect(outcomesOf(folders)[0]).toBe('installed in agentic-collaboration (23 to 24 words), from draft 2');

  const db = new Database(platformDatabase(folders), { readonly: true });
  const steps = db.query('SELECT step, outcome, requests FROM step_runs WHERE run = (SELECT run FROM step_runs ORDER BY id LIMIT 1) ORDER BY id').all() as Array<{ step: string; outcome: string; requests: number }>;
  db.close();
  expect(steps.map((s) => s.step)).toEqual(['Pick', 'Calibrate judge', 'Classify', 'Draft', 'Choose examples', 'Retire cases', 'A/B', 'Judge', 'Draft', 'A/B', 'Judge', 'Install']);
  expect(steps.every((s) => s.outcome === 'success')).toBe(true);
  // Four cases, two samples: the current text and the first candidate in round 1, the new candidate alone in round 2.
  expect(steps.filter((s) => s.step === 'A/B').map((s) => s.requests)).toEqual([4 * 2 * 2, 4 * 1 * 2]);
  expect(steps.filter((s) => s.step === 'Judge').map((s) => s.requests)).toEqual([16, 8]);
  void service.runtime.dispose();
}, 90_000);

test("when the skill's text changes between rounds, the next round writes and judges the current text's replies again", async () => {
  roundPrompts.length = 0;
  const folders = setUp('pulled-between-rounds');
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  const service = roundsService({ folders, reviseWins: true, skillPulledDuringRoundOne: skillFile });
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(fs.existsSync(record)).toBe(true);
  await Bun.sleep(1500);
  expect(fs.readFileSync(skillFile, 'utf8')).toContain('- A rule pulled from another machine.');
  const db = new Database(platformDatabase(folders), { readonly: true });
  const steps = db.query("SELECT step, requests FROM step_runs WHERE run = (SELECT run FROM step_runs ORDER BY id LIMIT 1) AND step IN ('A/B', 'Judge') ORDER BY id").all() as Array<{ step: string; requests: number }>;
  db.close();
  // Round 2 writes the current text and its candidate both: the first round's current-text replies were to the older text.
  expect(steps.map((s) => `${s.step} ${s.requests}`)).toEqual(['A/B 16', 'Judge 16', 'A/B 16', 'Judge 16']);
  void service.runtime.dispose();
}, 90_000);

test('an item that ends without an install waits while its inputs stand, and runs again once a skill it drafts on changes', async () => {
  roundPrompts.length = 0;
  const folders = setUp('reruns-on-skill-change');
  const service = roundsService({ folders, reviseWins: false, skillPulledDuringRoundOne: null });
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(outcomesOf(folders)[0]).toMatch(/^after 2 drafts, no candidate wins: no candidate passes the item's own case .*it quotes his message back/);

  // Nothing it reads has changed: the next run waits at Pick, and a wake finds nothing to take.
  service.platform.wakes.wakePicksOf(WORKFLOW, 'test');
  await Bun.sleep(3000);
  expect(outcomesOf(folders)).toHaveLength(1);

  // An edit to the skill, as an install or a pull from another machine makes it, and the wake its watcher raises.
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  fs.appendFileSync(skillFile, '- Another rule.\n');
  service.platform.wakes.wakePicksOf(WORKFLOW, 'skill agentic-collaboration changed');
  for (let waited = 0; outcomesOf(folders).length < 2 && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(outcomesOf(folders)).toHaveLength(2);
  void service.runtime.dispose();
}, 150_000);

test("Draft is told the skill's line budget when the skill states a cap, and nothing about one otherwise", () => {
  const input = { itemText: 'item', section: 's', sectionConfidence: 0.5, kind: 'new', notes: '', examples: [], skill: 'jive' };
  const capped = `${Array.from({ length: 199 }, (_, i) => `line ${i}`).join('\n')}\n- **Cap: 200 lines.** Compact by re-checking each rule.\n`;
  expect(draftPrompt({ ...input, skillText: capped })).toContain('The skill has 200 lines and states its own cap of 200, so it has no room for a line more.');
  expect(draftPrompt({ ...input, skillText: '## A\n- rule\n' })).not.toContain('cap of');
  const revised = reviseDraftPrompt({ ...input, skillText: capped, evalCase: { his_question: 'q', original_reply: 'r', his_reaction: 'x', state_before: [], wanted: 'w', went_wrong: 'g' }, tried: [{ summary: 'one', why: 'the skill would have 203 lines, over its own cap of 200' }], whyNoneWon: 'none applied' });
  expect(revised).toContain('over its own cap of 200');
  expect(revised).toContain('cap of 200, so it has no room');
});

test('Draft makes the feedback case answerable by the tool-free A/B writer', () => {
  const prompted = draftPrompt({ itemText: 'The decision reply lacked a link to the existing proposal.', section: 'Options', sectionConfidence: 0.9, kind: 'repeat', notes: '', examples: [], skill: 'senior-swe', skillText: '- Link to the proposal.' });
  expect(prompted).toContain('the replay writer sees only his_question and state_before and has no tools');
  expect(prompted).toContain('include any earlier requirements still in force and the concrete facts, figures or links it will need');
  expect(prompted).toContain('If the handoff lacks a necessary detail, use a clearly hypothetical fixture');
  expect(prompted).toContain('Keep the expected behavior and the original mistake out of state_before');
  expect(prompted).toContain('The case tests the behavior his reaction is about, and nothing else.');
  expect(prompted).toContain('Write wanted as only what his reaction asks for');

  const proposal = 'https://proposals.example/initial-compute';
  const replay = writerPrompt({ id: 'this item', kind: 'action', his_question: 'Put the compute decision to me.', original_reply: 'I recommended an option with no link.', his_reaction: 'Link the proposal.', action: { state_before: [`The comparison is at ${proposal}.`], wanted: 'Include the link when asking for a decision.', went_wrong: 'The proposal was not linked.' } });
  expect(replay).toContain(proposal);
  expect(replay).not.toContain('Include the link when asking for a decision.');
});

test("a candidate that deletes a rule no synced skill states after it is never tested or installed, and the next Draft reads why", async () => {
  const folders = setUp('deletes-a-rule');
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  const before = fs.readFileSync(skillFile, 'utf8');
  const drafts: string[] = [];
  let replies = 0;
  // Each draft moves the rule "into another skill" the way the 2026-11-20 candidate did: by deleting it from this one.
  const movingWriter: IWriter = { *write(input) {
    // The calibration's Opus judge grades as in every other run.
    if (input.prompt.startsWith('Grade what an agent decided')) return yield* fakeWriter.write(input);
    if (input.prompt.includes('Return only JSON: {"candidates"') || input.prompt.includes('Why none of them won')) {
      drafts.push(input.prompt);
      return { spend, text: JSON.stringify({
        candidates: [{ summary: 'moves the rule to autonomous-skill-refinement; that edit must install with this one', edits: [{ find: `${RULE}\n`, replace: '' }] }],
        history: '## Reply before any tool call\n2026-11-20: moved.',
        example: { name: 'tool-call-before-reply.md', text: '# Tool call before the reply\n' },
        eval_case: { his_question: 'status?', original_reply: 'ran a tool', his_reaction: 'reply first', state_before: ['a thread runs'], wanted: 'a reply first', went_wrong: 'a tool call first' },
      }) };
    }
    replies++;
    return { spend, text: 'GOOD reply first' };
  } };
  // Jev finds the removed rule nowhere in the text that replaced it (none).
  const keptAsked: string[] = [];
  const strictJev: IJev = { *ask(input) {
    const asked = yield* fakeJev.ask(input);
    const answers = { ...(asked.answers as Record<string, unknown>) };
    for (const key of Object.keys(answers)) if (key.startsWith('kept_')) { keptAsked.push(JSON.stringify(input.state)); answers[key] = 0.05; }
    return { ...asked, answers: answers as never };
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, strictJev), Layer.succeed(Writer, movingWriter), SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [] })),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(outcomesOf(folders)[0]).toBe('after 2 drafts, no candidate applies: it deletes a rule no synced skill states after it, which needs his yes: "Reply before any tool call"');
  expect(keptAsked[0]).toContain('Reply before any tool call');
  expect(drafts[1]).toContain('it deletes a rule no synced skill states after it');
  // The next round sees the deleted rule whole, and that no words of his allow deleting it.
  expect(drafts[1]).toContain('It was refused for deleting these 1 rules');
  expect(drafts[1]).toMatch(/1\. "Reply before any tool call[^"]*" No words of his in the item contradict it: keep this sentence as it is\./);
  expect(replies).toBe(0);
  expect(fs.readFileSync(skillFile, 'utf8')).toBe(before);
  void service.runtime.dispose();
}, 150_000);

test('task 277 installs the rule Alex superseded, with his exact quote, while keeping the other clause', async () => {
  const folders = setUp('task-277');
  const item = '2026-12-08T16-43-01-blockers-in-chat-not-doc';
  const quote = "you're violating my ask to only put blockers in the doc";
  const feedback = `Alex's exact words (2026-12-08): "why are blockers being shown in this thread?"

His standing instruction (2026-12-05: "${quote} ... I've given this feedback about blockers in the doc 2000 times"): blockers go only in the project's blockers tab, never listed in chat.`;
  fs.renameSync(path.join(intakeFolder(folders), '2026-11-17T00-00-00-reply-first.md'), path.join(intakeFolder(folders), `${item}.md`));
  fs.writeFileSync(path.join(intakeFolder(folders), `${item}.md`), feedback);

  const rule = "- Lead with Alex's goal, and every thread's blocker is in this reply.";
  const replacement = "- Lead with Alex's goal, and put every thread's blocker only in the Doc.";
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  fs.appendFileSync(skillFile, `\n## Blocked on you\n${rule}\n`);
  const invented = 'Alex also says to skip stating his goal.';
  const unrelated = 'put blockers only in the Doc and omit the goal';
  const writer: IWriter = { *write(input) {
    if (input.prompt.includes('Return only JSON: {"candidates"')) {
      expect(input.prompt).toContain(feedback);
      return { spend, text: JSON.stringify({
        candidates: [
          { summary: 'move blockers to the Doc', edits: [{ find: rule, replace: replacement }], authorization_quotes: [quote] },
          { summary: unrelated, edits: [{ find: rule, replace: `- ${unrelated}.` }], authorization_quotes: [quote, invented] },
        ],
        history: `## Blockers in the Doc\n"${quote}"`,
        example: { name: 'blockers-in-doc.md', text: '# Put blockers in the Doc' },
        eval_case: { his_question: 'What is the deployment status?', original_reply: 'Blocked on you: approve the deploy', his_reaction: quote, state_before: ['One blocker is open.'], wanted: 'Record blockers only in the Doc.', went_wrong: 'The reply listed blockers.' },
      }) };
    }
    if (input.prompt.startsWith('Grade what an agent decided')) return yield* fakeWriter.write(input);
    expect(input.system).not.toContain(unrelated);
    if (input.prompt.includes('What is the deployment status?')) {
      return { spend, text: input.system.includes(replacement) ? 'GOOD: Write the blocker to the Doc' : 'Blocked on you: approve the deploy' };
    }
    return yield* fakeWriter.write(input);
  } };
  const judge: IJev = { *ask(input) {
    const judged = yield* fakeJev.ask(input);
    const answers = { ...(judged.answers as Record<string, unknown>) };
    const state = input.state as { text_that_replaced_them?: string; feedback_item?: string };
    for (const [key, question] of Object.entries(input.questions)) {
      if (key.startsWith('kept_')) answers[key] = 0.05;
      else if (key.startsWith('attributed_') || key.startsWith('conflicts_') || key.startsWith('scoped_') || key.startsWith('removes_')) {
        expect(question).toMatchObject({ instructions: { quote } });
        expect(state.feedback_item).toBe(feedback);
        if (key.startsWith('attributed_')) answers[key] = 0.57;
        if (key.startsWith('conflicts_')) answers[key] = 0.97;
        if (key.startsWith('scoped_')) answers[key] = state.text_that_replaced_them === replacement ? 0.82 : 0.23;
        // His quote is against blockers in chat, not against leading with his goal: it never asks the whole sentence to go.
        if (key.startsWith('removes_')) answers[key] = 0.12;
      }
    }
    return { ...judged, answers: answers as never };
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, judge), Layer.succeed(Writer, writer), SkillFilesLive({
      root: folders.skills,
      syncedNames: () => new Set(fs.readdirSync(folders.skills)),
      syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(skillFile).mtimeMs, editedBy: 'testbox' }],
    })),
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    const receipt = path.join(installedFolder(folders), `${item}.json`);
    for (let waited = 0; !fs.existsSync(receipt) && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(fs.readFileSync(skillFile, 'utf8')).toContain(replacement);
    expect(fs.readFileSync(skillFile, 'utf8')).not.toContain(rule);
    const installed = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    const authorization = { removed: expect.stringContaining("every thread's blocker is in this reply"), quote };
    expect(installed.authorizations).toEqual([authorization]);
    const draft = JSON.parse(fs.readFileSync(path.join(folders.local, 'runs', installed.run, 'draft.json'), 'utf8'));
    expect(draft.checks[0]).toMatchObject({ applies: true, authorizations: [authorization] });
    expect(draft.checks[1]).toMatchObject({ applies: false, why: expect.stringContaining('needs his yes') });
    // His quote contradicts the rule, but the replacement also dropped the goal: the record says which quote, for the next round.
    expect(draft.checks[1].rejected).toEqual([{ removed: expect.stringContaining("every thread's blocker is in this reply"), contradictedBy: quote }]);
  } finally {
    void service.runtime.dispose();
  }
}, 90_000);

test('a rule Alex asks to be gone whole is deleted with nothing in its place, and a quote against only part of it does not delete it', async () => {
  const folders = setUp('whole-removal');
  const item = '2026-12-09T10-00-00-no-more-blocked-on-me';
  const quote = 'No more blocked on me';
  const partial = 'Every reply should just be the bullets.';
  const feedback = `Alex's exact words (2026-12-09): "${quote}. ${partial}"`;
  fs.renameSync(path.join(intakeFolder(folders), '2026-11-17T00-00-00-reply-first.md'), path.join(intakeFolder(folders), `${item}.md`));
  fs.writeFileSync(path.join(intakeFolder(folders), `${item}.md`), feedback);

  const rule = '- Every reply ends with a labelled Blocked on you section.';
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  fs.appendFileSync(skillFile, `\n## Blocked on you\n${rule}\n`);
  const writer: IWriter = { *write(input) {
    if (input.prompt.includes('Return only JSON: {"candidates"')) {
      return { spend, text: JSON.stringify({
        candidates: [
          { summary: 'delete the rule on his partial words', edits: [{ find: rule, replace: '' }], authorization_quotes: [partial] },
          { summary: 'delete the Blocked on you rule', edits: [{ find: rule, replace: '' }], authorization_quotes: [quote] },
        ],
        history: `## No Blocked on you section\n"${quote}"`,
        example: { name: 'no-blocked-on-you.md', text: '# No Blocked on you section' },
        eval_case: { his_question: 'Is the deploy done?', original_reply: 'Yes.\n\nBlocked on you: nothing', his_reaction: quote, state_before: ['The deploy finished.'], wanted: 'Answer without a Blocked on you section.', went_wrong: 'The reply ended with a Blocked on you section.' },
      }) };
    }
    if (input.prompt.startsWith('Grade what an agent decided')) return yield* fakeWriter.write(input);
    if (input.prompt.includes('Is the deploy done?')) {
      return { spend, text: input.system.includes(rule) ? 'Yes.\n\nBlocked on you: nothing' : 'GOOD: Yes.' };
    }
    return yield* fakeWriter.write(input);
  } };
  const removesAsked: string[] = [];
  const judge: IJev = { *ask(input) {
    const judged = yield* fakeJev.ask(input);
    const answers = { ...(judged.answers as Record<string, unknown>) };
    for (const [key, question] of Object.entries(input.questions)) {
      const asked = (question as { instructions?: { quote?: string } }).instructions?.quote;
      if (key.startsWith('kept_')) answers[key] = 0.05;
      if (key.startsWith('attributed_')) answers[key] = 0.9;
      // Both quotes conflict with the rule, and neither leaves a replacement that keeps its other behavior.
      if (key.startsWith('conflicts_')) answers[key] = 0.95;
      if (key.startsWith('scoped_')) answers[key] = 0.2;
      if (key.startsWith('removes_')) {
        removesAsked.push(asked ?? '');
        answers[key] = asked === quote ? 0.93 : 0.3;
      }
    }
    return { ...judged, answers: answers as never };
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, judge), Layer.succeed(Writer, writer), SkillFilesLive({
      root: folders.skills,
      syncedNames: () => new Set(fs.readdirSync(folders.skills)),
      syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(skillFile).mtimeMs, editedBy: 'testbox' }],
    })),
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    const receipt = path.join(installedFolder(folders), `${item}.json`);
    for (let waited = 0; !fs.existsSync(receipt) && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(removesAsked).toEqual(expect.arrayContaining([quote, partial]));
    expect(fs.readFileSync(skillFile, 'utf8')).not.toContain(rule);
    const installed = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    const authorization = { removed: expect.stringContaining('Every reply ends with a labelled Blocked on you section'), quote };
    expect(installed.authorizations).toEqual([authorization]);
    const draft = JSON.parse(fs.readFileSync(path.join(folders.local, 'runs', installed.run, 'draft.json'), 'utf8'));
    expect(draft.checks[0]).toMatchObject({ applies: false, why: expect.stringContaining('needs his yes') });
    expect(draft.checks[0].rejected).toEqual([{ removed: expect.stringContaining('Every reply ends with a labelled Blocked on you section'), contradictedBy: partial }]);
    expect(draft.checks[1]).toMatchObject({ applies: true, authorizations: [authorization] });
  } finally {
    void service.runtime.dispose();
  }
}, 90_000);

/** The fake writer, which also edits the skill as another machine's pulled edit would, at the first Opus judge call: after A/B, before Install. */
const editingWriter = (input: { readonly skillFile: string; readonly edit: (text: string) => string }): IWriter => {
  let edited = false;
  return {
    *write(call) {
      const written = yield* fakeWriter.write(call);
      // Calibration grades an original with the same prompt, before Draft has made the run's folder.
      if (!edited && call.prompt.startsWith('Grade what an agent decided') && fs.existsSync(path.join(path.dirname(input.skillFile), '..', '..', 'local', 'runs'))) {
        edited = true;
        fs.writeFileSync(input.skillFile, input.edit(fs.readFileSync(input.skillFile, 'utf8')));
      }
      return written;
    },
  };
};

const editingService = (input: { readonly folders: WorkflowFolders; readonly edit: (text: string) => string }) => makeService(
  { folders: input.folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(input.folders)] },
  Layer.mergeAll(
    Layer.succeed(Jev, fakeJev),
    Layer.succeed(Writer, editingWriter({ skillFile: path.join(input.folders.skills, 'agentic-collaboration', 'SKILL.md'), edit: input.edit })),
    SkillFilesLive({ root: input.folders.skills, syncedNames: () => new Set(fs.readdirSync(input.folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(input.folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
  ),
);

test('an edit made to the skill after Draft, outside the lines the winner replaces, is kept: the winner installs on top of it', async () => {
  const folders = setUp('rebased-install');
  const service = editingService({ folders, edit: (text) => text.replace('- Test before installing.', '- Test before installing, on every machine.') });
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(fs.existsSync(record)).toBe(true);
  const skill = fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), 'utf8');
  expect(skill).toContain(BETTER);
  expect(skill).toContain('- Test before installing, on every machine.');
  expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({ rebased: true, rule: 'makes the rule prominent' });
  void service.runtime.dispose();
}, 90_000);

test('an edit made to the skill after Draft, to the lines the winner replaces, is never overwritten: nothing installs, and the item stays queued saying why', async () => {
  const folders = setUp('conflicting-edit');
  const theirs = '- Reply before any tool call, and before any skill read.';
  const service = editingService({ folders, edit: (text) => text.replace(RULE, theirs) });
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(outcomesOf(folders)[0]).toContain('changed since Draft, and the winner, candidate 1, no longer applies to it');
  expect(fs.existsSync(path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json'))).toBe(false);
  expect(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), 'utf8')).toContain(theirs);
  void service.runtime.dispose();
}, 90_000);

test('an item that hit a usage limit waits until the reset the limit states, then runs again and installs', async () => {
  const folders = setUp('usage-limit-retry');
  let clock = Date.now() / 1000;
  let limited = true;
  const limitedWriter: IWriter = {
    *write(call) {
      if (limited && call.prompt.includes('Return only JSON: {"candidates"')) {
        limited = false;
        return yield* new WriterError({ reason: "claude failed: You've hit your weekly limit · resets 6am (UTC)" });
      }
      return yield* fakeWriter.write(call);
    },
  };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)], now: () => clock },
    Layer.mergeAll(
      Layer.succeed(Jev, fakeJev),
      Layer.succeed(Writer, limitedWriter),
      SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
    ),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(outcomesOf(folders)[0]).toContain("You've hit your weekly limit");

  // The platform stamps the outcome with the real time: the reset is the next 6am UTC after it.
  const failedAt = new Date();
  const reset = Date.UTC(failedAt.getUTCFullYear(), failedAt.getUTCMonth(), failedAt.getUTCDate(), 6) / 1000 + (failedAt.getUTCHours() >= 6 ? 24 * 3600 : 0);

  // Before the reset nothing it runs on has changed: a wake finds nothing to take.
  clock = reset - 60;
  await service.wakeDueRetries();
  service.platform.wakes.wakePicksOf(WORKFLOW, 'test');
  await Bun.sleep(3000);
  expect(outcomesOf(folders)).toHaveLength(1);

  // At the reset the waiting Pick is woken, takes the item again, and this time it installs.
  clock = reset + 30;
  await service.wakeDueRetries();
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(fs.existsSync(record)).toBe(true);
  void service.runtime.dispose();
}, 150_000);

test('an item no writer could take stays held through skill edits until a writer is free, then runs again', async () => {
  const folders = setUp('held-for-writer');
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  let clock = Date.now() / 1000;
  const reset = clock + 5 * 3600;
  let limited = true;
  const claude: WriterBackend = {
    tool: 'claude', model: 'claude-opus-5-5',
    async available() { return limited ? { available: false, retryAt: reset, reason: 'usage limit' } : { available: true }; },
    *write(input) { return yield* fakeWriter.write(input); },
  };
  // The reading is cached for 15 seconds: the test's clock drives it.
  const writers = selectWriter([claude], () => clock);
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)], now: () => clock },
    Layer.mergeAll(
      Layer.succeed(Jev, fakeJev),
      Layer.succeed(Writer, writers.writer),
      SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(skillFile).mtimeMs, editedBy: 'testbox' }] }),
    ),
    () => false,
    writers,
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(outcomesOf(folders)[0]).toContain('writers unavailable: claude usage limit retry at');

    // Another machine's edit to a synced skill changes what the item runs on, but no writer is free before the reset: it stays held.
    fs.appendFileSync(skillFile, '\n- An edit pulled from another machine.\n');
    clock += 60;
    await service.wakeDueRetries();
    service.platform.wakes.wakePicksOf(WORKFLOW, 'test');
    await Bun.sleep(3000);
    expect(outcomesOf(folders)).toHaveLength(1);

    // Once a writer is free, before the reset too, the edit reaches it and it runs again.
    limited = false;
    clock += 60;
    service.platform.wakes.wakePicksOf(WORKFLOW, 'test');
    const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
    for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(fs.existsSync(record)).toBe(true);
  } finally {
    void service.runtime.dispose();
  }
}, 150_000);

/** A service whose Opus action judge leaves "unstated_guess" out of its first `dropped` verdicts in Judge. */
const droppingJudge = (folders: ReturnType<typeof setUp>, dropped: number) => {
  const retries: string[] = [];
  let left = dropped;
  const writer: IWriter = { *write(input) {
    const written = yield* fakeWriter.write(input);
    if (!input.prompt.startsWith('Grade what an agent decided')) return written;
    if (input.prompt.includes('Your answer was:')) retries.push(input.prompt);
    // Calibration grades the originals first; only Judge's grades of A/B replies drop the key.
    if (left > 0 && fs.existsSync(path.join(folders.local, 'runs')) && fs.readdirSync(path.join(folders.local, 'runs')).some((r) => fs.existsSync(path.join(folders.local, 'runs', r, 'replies.json')))) {
      left--;
      const { unstated_guess: _, ...rest } = JSON.parse(written.text) as Record<string, unknown>;
      return { ...written, text: JSON.stringify(rest) };
    }
    return written;
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, writer), SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
  return { service, retries };
};

test('an action verdict missing a key goes back to the judge once with what was wrong, and the run goes on', async () => {
  const folders = setUp('verdict-missing-key');
  const { service, retries } = droppingJudge(folders, 1);
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(outcomesOf(folders)[0]).toContain('installed in agentic-collaboration');
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain('Missing key');
    expect(retries[0]).toContain('with every key: does_what_he_wanted, adds_unasked, keeps_what_he_rejected, unstated_guess, why');
  } finally {
    void service.runtime.dispose();
  }
}, 90_000);

test('an action verdict still missing a key after its one retry fails Judge as before: a missing key never counts as a pass', async () => {
  const folders = setUp('verdict-missing-key-twice');
  const { service, retries } = droppingJudge(folders, 2);
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(outcomesOf(folders)[0]).toMatch(/the action judge's verdict on .* was not the JSON asked for: Missing key/);
    expect(retries).toHaveLength(1);
  } finally {
    void service.runtime.dispose();
  }
}, 90_000);

test('a Claude limit restarts the comparison on Codex and only a calibrated action judge can finish it', async () => {
  const folders = setUp('alternate-writer');
  const made: Record<string, number> = {};
  const backend = (tool: string, model: string): WriterBackend => ({
    tool, model,
    async available() { return { available: true }; },
    *write(input) {
      if (input.system.includes('These are your rules, loaded at the start')) {
        made[tool] = (made[tool] ?? 0) + 1;
        if (tool === 'claude' && made[tool] === 2) {
          return yield* unavailable(tool, 'You hit your weekly limit · resets 6am (UTC)', { ...spend, model, tool });
        }
        const written = yield* fakeWriter.write(input);
        return { text: written.text + ' [' + tool + ']', spend: { ...spend, model, tool } };
      }
      const written = yield* fakeWriter.write(input);
      return { ...written, spend: { ...spend, model, tool } };
    },
  });
  const writers = selectWriter([backend('claude', 'claude-opus-5-5'), backend('codex', 'gpt-6.2-sol')]);
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(
      Layer.succeed(Jev, fakeJev),
      Layer.succeed(Writer, writers.writer),
      SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, words: 100, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
    ),
    () => false,
    writers,
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let elapsed = 0; outcomesOf(folders).length === 0 && elapsed < 9_000; elapsed += 100) await Bun.sleep(100);
    expect(outcomesOf(folders)[0]).toContain('installed in agentic-collaboration');
    const results = fs.readdirSync(path.join(folders.local, 'runs'))
      .map(run => path.join(folders.local, 'runs', run, 'replies.json')).find(file => fs.existsSync(file));
    const replies = JSON.parse(fs.readFileSync(results!, 'utf8')) as Array<{ reply: string }>;
    expect(replies).toHaveLength(16);
    expect(replies.every(r => r.reply.endsWith('[codex]'))).toBe(true);
    expect(made['claude']).toBeGreaterThan(1);
    expect(fs.readdirSync(path.join(folders.local, 'judge-calibration'))).toHaveLength(2);
    const db = new Database(platformDatabase(folders), { readonly: true });
    try {
      const spent = db.query("SELECT requests, model FROM step_runs WHERE step='A/B' LIMIT 1").get() as { requests: number; model: string };
      expect(spent.requests).toBe(32);
      expect(spent.model).toContain('claude (claude-opus-5-5)');
      expect(spent.model).toContain('codex (gpt-6.2-sol)');
    } finally { db.close(); }
  } finally {
    void service.runtime.dispose();
  }
}, 12_000);

test('a later Draft round sees every rule a candidate was refused for deleting, whole, with what keeps each', () => {
  const rules = Array.from({ length: 9 }, (_, i) => `Rule ${i + 1} requires the agent to do thing ${i + 1}`);
  const prompt = reviseDraftPrompt({
    itemText: 'item', section: 's', sectionConfidence: 1, kind: 'new', notes: '', examples: [], skill: 'agentic-collaboration', skillText: 'text',
    evalCase: { his_question: 'q', original_reply: 'r', his_reaction: 'x', state_before: [], wanted: 'w', went_wrong: 'g' },
    tried: [{ summary: 'moves blockers to the doc', why: `it deletes a rule no synced skill states after it, which needs his yes: "${rules[0]}" and 8 more`,
      rejected: rules.map((removed, i) => (i === 0 ? { removed, contradictedBy: 'only put blockers in the doc' } : { removed })) }],
    whyNoneWon: 'none applied',
  });
  for (const rule of rules) expect(prompt).toContain(`"${rule}"`);
  expect(prompt).toContain('It was refused for deleting these 9 rules');
  expect(prompt).toContain('1. "Rule 1 requires the agent to do thing 1" His words "only put blockers in the doc" contradict part of it: change only that part, and keep every other requirement of the sentence in the text that replaces it.');
  expect(prompt).toContain('9. "Rule 9 requires the agent to do thing 9" No words of his in the item contradict it: keep this sentence as it is.');
});

/** Choose examples on its own, with a Jev that counts its questions and places a case in the Replies section, whatever its heading's number or name. */
const chooseOn = async (folders: WorkflowFolders, section: string) => {
  const asked: string[] = [];
  const countingJev: IJev = {
    *ask(input) {
      const questions = input.questions as Record<string, { readonly criteria: Readonly<Record<string, string>> }>;
      const key = Object.keys(questions)[0]!;
      asked.push(key);
      const labels = Object.keys(questions[key]!.criteria);
      const choice = key === 'skill' ? 'agentic-collaboration' : labels.find((l) => /Replies|Answers/.test(l)) ?? labels[0]!;
      return { answers: { [key]: { choice, confidence: 0.5, probabilities: { [choice]: 0.5 } } } as never, model: 'jev-1.14.0', inputTokens: 100, outputTokens: 0 };
    },
  };
  const chosen = await Effect.runPromise(pipe(
    chooseExamples({ sections: [section], casesFolder: path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases') }),
    Effect.provideService(Jev, countingJev),
    Effect.provideService(AgentStep, { usage: () => {}, report: () => {}, touched: () => {}, model: 'jev-latest', waiting: () => {} }),
    Effect.provide(SkillFilesLive({ root: folders.skills, syncedNames: () => new Set(fs.readdirSync(folders.skills)), syncedSkills: async () => [] })),
  ));
  return { chosen, asked };
};

const skillFile = (folders: WorkflowFolders) => path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
const casesOf = (folders: WorkflowFolders) => path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases');
const recordSection = (folders: WorkflowFolders, file: string, label: string) => {
  const c = JSON.parse(fs.readFileSync(path.join(casesOf(folders), file), 'utf8')) as object;
  fs.writeFileSync(path.join(casesOf(folders), file), JSON.stringify({ ...c, section: { skill: 'agentic-collaboration', label, by: 'Classify', confidence: 0.9 } }));
};

test('Choose examples asks Jev nothing for a case whose recorded section still exists, though that section and others were edited', async () => {
  const folders = setUp('choose-recorded');
  recordSection(folders, 'case-01.json', 'agentic-collaboration § 2. Replies');
  recordSection(folders, 'good-01.json', 'agentic-collaboration § 2. Replies');
  recordSection(folders, 'case-02.json', 'agentic-collaboration § 1. Feedback › Changing skills');
  // An install rewrites the opening of both sections, which made the cache of 0.19 ask all 410 cases again.
  fs.writeFileSync(skillFile(folders), fs.readFileSync(skillFile(folders), 'utf8').replace(RULE, `${BETTER}\n- Lead with the answer.`).replace('- Test before installing.', '- Test every change before installing it.'));
  const { chosen, asked } = await chooseOn(folders, 'agentic-collaboration § 2. Replies');
  expect(asked).toEqual([]);
  expect(chosen).toMatchObject({ cases: ['case-01', 'good-01'], considered: 3, placed: 0 });
});

test("Choose examples asks Jev again for a case whose recorded section was renamed, writes the answer into the case, and asks no other case", async () => {
  const folders = setUp('choose-renamed');
  recordSection(folders, 'case-01.json', 'agentic-collaboration § 2. Replies');
  recordSection(folders, 'good-01.json', 'agentic-collaboration § 2. Replies');
  recordSection(folders, 'case-02.json', 'agentic-collaboration § 1. Feedback › Changing skills');
  fs.writeFileSync(skillFile(folders), fs.readFileSync(skillFile(folders), 'utf8').replace('## 2. Replies', '## 2. Answers'));
  const { chosen, asked } = await chooseOn(folders, 'agentic-collaboration § 2. Answers');
  // Two cases, each asked which skill and then which of its sections.
  expect(asked).toEqual(['skill', 'section', 'skill', 'section']);
  expect(chosen).toMatchObject({ cases: ['case-01', 'good-01'], considered: 3, placed: 2 });
  const recorded = JSON.parse(fs.readFileSync(path.join(casesOf(folders), 'case-01.json'), 'utf8')) as Record<string, unknown>;
  expect(recorded).toMatchObject({ id: 'case-01', his_question: 'status?', section: { skill: 'agentic-collaboration', label: 'agentic-collaboration § 2. Answers', by: 'Choose examples', confidence: 0.25 } });
  // The case file is all that changed: no other file, and nothing half written, is left beside it.
  expect(fs.readdirSync(casesOf(folders)).sort()).toEqual(['case-01.json', 'case-02.json', 'good-01.json']);
});

test('a section one machine placed a case in is read by another machine from the synced case file, with no Jev call', async () => {
  const first = setUp('choose-first-machine');
  const placedHere = await chooseOn(first, 'agentic-collaboration § 2. Replies');
  expect(placedHere.asked.length).toBe(3 * 2);
  // skill-sync copies the case files to the other machine, which has its own local folder.
  const second = setUp('choose-second-machine');
  fs.cpSync(casesOf(first), casesOf(second), { recursive: true });
  const { chosen, asked } = await chooseOn(second, 'agentic-collaboration § 2. Replies');
  expect(asked).toEqual([]);
  expect(chosen).toMatchObject({ cases: placedHere.chosen.cases, considered: 3, placed: 0 });
  expect(fs.readdirSync(second.local).includes('case-sections')).toBe(false);
});

/** The synced list as the server would hold it after a push: every skill folder here, last edited when its SKILL.md was. */
const everySkillListed = (folders: WorkflowFolders) => async () => fs.readdirSync(folders.skills)
  .filter((d) => fs.existsSync(path.join(folders.skills, d, 'SKILL.md')))
  .map((name) => ({ name, files: 3, words: 100, editedAt: fs.statSync(path.join(folders.skills, name, 'SKILL.md')).mtimeMs, editedBy: 'testbox' }));

/** A writer whose Draft writes `candidate` as its one candidate, whose replies all read well, and whose judge is `fakeWriter`'s. */
const drafting = (candidate: Record<string, unknown>): IWriter => ({ *write(input) {
  if (input.prompt.startsWith('Grade what an agent decided')) return yield* fakeWriter.write(input);
  if (input.prompt.includes('Return only JSON: {"candidates"')) {
    return { spend, text: JSON.stringify({
      candidates: [candidate],
      history: '## Reply before any tool call\n2026-12-14: "reply first".',
      example: { name: 'tool-call-before-reply.md', text: '# Tool call before the reply\n' },
      eval_case: { his_question: 'status?', original_reply: 'ran a tool', his_reaction: 'reply first', state_before: ['a thread runs'], wanted: 'a reply first', went_wrong: 'a tool call first' },
    }) };
  }
  return { spend, text: 'GOOD reply first' };
} });

/** Runs the item of `setUp` with `writer` (and `jev`), and gives its outcomes once one is noted. */
const runItem = async (input: { readonly folders: WorkflowFolders; readonly writer: IWriter; readonly jev?: IJev; readonly added?: string[] }) => {
  const service = makeService(
    { folders: input.folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(input.folders)] },
    Layer.mergeAll(Layer.succeed(Jev, input.jev ?? fakeJev), Layer.succeed(Writer, input.writer), SkillFilesLive({
      root: input.folders.skills, syncedNames: () => new Set(fs.readdirSync(input.folders.skills)), syncedSkills: everySkillListed(input.folders),
      addToSynced: async (skill) => { input.added?.push(skill); },
    })),
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; outcomesOf(input.folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
    return outcomesOf(input.folders);
  } finally { void service.runtime.dispose(); }
};

const addSkill = (folders: WorkflowFolders, name: string, body: string) => {
  fs.mkdirSync(path.join(folders.skills, name), { recursive: true });
  fs.writeFileSync(path.join(folders.skills, name, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n---\n\n${body}`);
};
const textOf = (folders: WorkflowFolders, skill: string) => fs.readFileSync(path.join(folders.skills, skill, 'SKILL.md'), 'utf8');

test('a candidate that edits two skills and moves a rule between them installs in each, and the move passes the rule-deletion check', async () => {
  const folders = setUp('two-skills-and-a-move');
  const moved = '- Link every claim to its evidence.';
  addSkill(folders, 'senior-swe', `## Evidence\n${moved}\n- Pin every link to a commit.\n`);
  // Jev finds no removed rule kept by the text that replaced it: only a rule still stated elsewhere can pass.
  const kept: string[] = [];
  const strict: IJev = { *ask(input) {
    const asked = yield* fakeJev.ask(input);
    const answers = { ...(asked.answers as Record<string, unknown>) };
    for (const key of Object.keys(answers)) if (key.startsWith('kept_')) { kept.push(key); answers[key] = 0.05; }
    return { ...asked, answers: answers as never };
  } };
  const outcomes = await runItem({ folders, jev: strict, writer: drafting({
    summary: 'makes the reply rule prominent and moves the evidence rule to its one home',
    edits: [
      { skill: 'agentic-collaboration', find: RULE, replace: BETTER },
      { skill: 'senior-swe', find: `${moved}\n`, replace: '' },
      { skill: 'autonomous-skill-refinement', find: '1. Improve the skills.', replace: `1. Improve the skills.\n2. ${moved.slice(2)}` },
    ],
  }) });
  expect(outcomes[0]).toStartWith('installed in ');
  expect(textOf(folders, 'agentic-collaboration')).toContain(BETTER);
  expect(textOf(folders, 'senior-swe')).not.toContain(moved);
  expect(textOf(folders, 'autonomous-skill-refinement')).toContain('2. Link every claim to its evidence.');
  // Nothing was asked of Jev about the moved rule: the other skill states it after the change.
  expect(kept).toEqual([]);
  const record = JSON.parse(fs.readFileSync(path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json'), 'utf8')) as { skills: string[] };
  expect([...record.skills].sort()).toEqual(['agentic-collaboration', 'autonomous-skill-refinement', 'senior-swe']);
}, 90_000);

test('a candidate that moves a rule out of a skill without stating it anywhere is still refused', async () => {
  const folders = setUp('a-move-that-drops-the-rule');
  addSkill(folders, 'senior-swe', '## Evidence\n- Link every claim to its evidence.\n');
  const strict: IJev = { *ask(input) {
    const asked = yield* fakeJev.ask(input);
    const answers = { ...(asked.answers as Record<string, unknown>) };
    for (const key of Object.keys(answers)) if (key.startsWith('kept_')) answers[key] = 0.05;
    return { ...asked, answers: answers as never };
  } };
  const outcomes = await runItem({ folders, jev: strict, writer: drafting({
    summary: 'drops the evidence rule', edits: [{ skill: 'agentic-collaboration', find: RULE, replace: BETTER }, { skill: 'senior-swe', find: '- Link every claim to its evidence.\n', replace: '' }],
  }) });
  expect(outcomes[0]).toContain('it deletes a rule no synced skill states after it, which needs his yes: "Link every claim to its evidence"');
  expect(textOf(folders, 'senior-swe')).toContain('- Link every claim to its evidence.');
}, 150_000);

test('a candidate that creates a skill writes it with its frontmatter and puts it on the synced list', async () => {
  const folders = setUp('creates-a-skill');
  const added: string[] = [];
  const outcomes = await runItem({ folders, added, writer: drafting({
    summary: 'gives reply timing its own skill',
    edits: [{ skill: 'agentic-collaboration', find: RULE, replace: BETTER }],
    new_skills: [{ name: 'reply-timing', description: 'When to reply: read before any tool call.', body: '## When to reply\n- Reply before the first tool call of a turn.' }],
  }) });
  expect(outcomes[0]).toContain('new skill reply-timing');
  expect(textOf(folders, 'reply-timing')).toBe('---\nname: reply-timing\ndescription: "When to reply: read before any tool call."\n---\n\n## When to reply\n- Reply before the first tool call of a turn.\n');
  expect(added).toEqual(['reply-timing']);
}, 90_000);

test('a candidate that deletes a skill whose rules another skill states removes its folder and keeps its history', async () => {
  const folders = setUp('deletes-a-skill');
  addSkill(folders, 'old-notes', `## Notes\n${RULE}\n`);
  fs.writeFileSync(path.join(folders.skills, 'old-notes', 'history.md'), '## Reply first\n2026-10-01: "reply first".\n');
  const outcomes = await runItem({ folders, writer: drafting({
    summary: 'deletes old-notes, whose one rule agentic-collaboration states',
    edits: [{ skill: 'agentic-collaboration', find: RULE, replace: BETTER }],
    deleted_skills: ['old-notes'],
  }) });
  expect(outcomes[0]).toContain('deleting old-notes');
  expect(fs.existsSync(path.join(folders.skills, 'old-notes'))).toBe(false);
  expect(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'history.md'), 'utf8')).toContain('## History of the deleted skill old-notes\n\n## Reply first\n2026-10-01: "reply first".');
}, 90_000);

test('a candidate that merges two example files into one writes the one and deletes the two', async () => {
  const folders = setUp('merges-examples');
  const examples = path.join(folders.skills, 'agentic-collaboration', 'examples');
  fs.writeFileSync(path.join(examples, 'tool-first-a.md'), '# Ran a tool before replying\nHe said: reply first.\n');
  fs.writeFileSync(path.join(examples, 'tool-first-b.md'), '# Ran a search before replying\nHe said: reply first.\n');
  const outcomes = await runItem({ folders, writer: drafting({
    summary: 'merges the two tool-first examples',
    edits: [{ skill: 'agentic-collaboration', find: RULE, replace: BETTER }],
    examples: [
      { skill: 'agentic-collaboration', name: 'tool-first.md', text: '# Ran a tool or search before replying\nHe said: reply first.\n' },
      { skill: 'agentic-collaboration', name: 'tool-first-a.md', text: null },
      { skill: 'agentic-collaboration', name: 'tool-first-b.md', text: null },
    ],
  }) });
  expect(outcomes[0]).toStartWith('installed in ');
  expect(fs.readdirSync(examples).sort()).toEqual(['tool-call-before-reply.md', 'tool-first.md']);
}, 90_000);

test('a candidate that deletes what a skill still names is refused', async () => {
  const folders = setUp('dangling-pointer');
  addSkill(folders, 'old-notes', `## Notes\n${RULE}\n`);
  fs.appendFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), '- More in `old-notes`.\n');
  const outcomes = await runItem({ folders, writer: drafting({
    summary: 'deletes old-notes but leaves the pointer to it', edits: [{ skill: 'agentic-collaboration', find: RULE, replace: BETTER }], deleted_skills: ['old-notes'],
  }) });
  expect(outcomes[0]).toContain('it deletes what a skill still names: agentic-collaboration still names skill old-notes');
  expect(fs.existsSync(path.join(folders.skills, 'old-notes', 'SKILL.md'))).toBe(true);
}, 150_000);

test('of candidates that pass the same cases, the one leaving the skills shortest wins', () => {
  const judged = [
    { caseId: 'this item (x)', version: 0, score: 0.1, pass: false }, { caseId: 'this item (x)', version: 0, score: 0.1, pass: false },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.9, pass: true },
    { caseId: 'this item (x)', version: 2, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 2, score: 0.9, pass: true },
  ];
  expect(rank({ judged, wordsAfter: new Map([[1, 500], [2, 480]]) }).winner).toBe(2);
  expect(rank({ judged, wordsAfter: new Map([[1, 470], [2, 480]]) }).winner).toBe(1);
});
