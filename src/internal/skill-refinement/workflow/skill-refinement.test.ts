/**
 * One feedback item through the whole workflow, on the real engine and platform storage in a scratch folder, with Jev and
 * the generative model faked: the fakes keep the real calls' shapes and spend, and decide by the text they are given.
 */
import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, Layer } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { Jev, JevOutOfCredits, JEV_BILLING_URL, type IJev } from '../jev/interface';
import { Writer, WriterError, type IWriter, type WriterBackend } from '../writer/interface';
import { selectWriter, unavailable } from '../../writer/selection';
import { SkillFilesLive } from '../skills/skill-text';
import { installedFolder, intakeFolder, platformDatabase, type WorkflowFolders } from '../paths';
import { makeService } from '../service';
import { draftPrompt, failureReasons, placeBySkill, rank, reviseDraftPrompt, WORKFLOW } from './skill-refinement';
import { actionJudgePrompt, judgeOf, writerPrompt } from '../evals/cases';

const root = path.join(import.meta.dir, '../../../../.synctest', `skill-refinement-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** The Opus judge failed the reply he objected to and passed the one he labelled good. */
const OPUS_GRADES = [{ case: 'case-01', pass: false }, { case: 'case-02', pass: false }, { case: 'good-01', pass: true }];

/** The original action-judge prompt failed the action original he objected to. */
const OPUS_ACTION_GRADES = [{ case: 'case-01', pass: false }];

const RULE = '- Reply before any tool call.';
const BETTER = '- **Reply before any tool call.**<!--BETTER-RULE-->';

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
      if (key === 'section') answers[key] = { choice: 'agentic-collaboration § 2. Replies', confidence: 0.9, probabilities: { 'agentic-collaboration § 2. Replies': 0.9, 'agentic-collaboration § 1. Feedback › Changing skills': 0.1 } };
      else if (key === 'kind') answers[key] = { choice: 'repeat', confidence: 0.8, probabilities: {} };
      else if (key === 'relation') answers[key] = { choice: 'unrelated', confidence: 1, probabilities: { unrelated: 1 } };
      else if (['incompatible', 'directs_forbidden_behavior', 'same_obligation'].includes(key)) answers[key] = 0;
      else if (key === 'supersedes') answers[key] = { choice: 'none', confidence: 1, probabilities: { none: 1 } };
      // A good reply, or the calibration's control (a plan exactly as he wanted), reads well; anything else scores below every cut.
      else if (POSITIVE.has(key)) answers[key] = good ? 0.9 : 0.02;
      else if (NEGATIVE.has(key)) answers[key] = good ? 0.1 : 0.9;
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
    return { spend, text: input.system.includes('BETTER-RULE') ? 'GOOD reply first' : 'bad: a tool call first' };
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
      SkillFilesLive({ root: folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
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
  const draftSteps = db.query("SELECT step, requests, fresh, cache_read FROM step_runs WHERE workflow = 'Draft skill feedback' ORDER BY id").all();
  db.close();
  expect(steps.map((s) => s.step)).toEqual(['Pick', 'Calibrate judge', 'Classify', 'Draft', 'Choose examples', 'A/B', 'Judge', 'Install']);
  expect(steps.every((s) => s.outcome === 'success')).toBe(true);
  expect(draftSteps).toEqual([
    { step: 'Write draft', requests: 1, fresh: 3, cache_read: 10 },
    { step: 'Run case on current skill', requests: 2, fresh: 6, cache_read: 20 },
    { step: 'Verify case validity', requests: 2, fresh: 6, cache_read: 20 },
  ]);
  // Three chosen cases and the item's own, under the current text and the one candidate that applies, two samples each.
  expect(steps.find((s) => s.step === 'A/B')?.requests).toBe(14);
  // The Judge step routes by case kind: case-01 and the item's own (action) to the Opus judge, case-02 and good-01 (reply) to Jev.
  expect(steps.find((s) => s.step === 'Judge')?.requests).toBe(14);
  // Two action cases, two versions, two samples; and calibration's one grade of case-01's original.
  expect(writerCalls.filter((c) => c === 'judge').length).toBe(2 * 2 * 2 + 1);
  const judged = JSON.parse(fs.readFileSync(fs.readdirSync(path.join(folders.local, 'runs')).map((r) => path.join(folders.local, 'runs', r, 'judged.json')).find((p) => fs.existsSync(p))!, 'utf8')) as { judged: Array<{ caseId: string; judge: string }> };
  expect(Object.fromEntries(judged.judged.map((j) => [j.caseId.startsWith('this item') ? 'own' : j.caseId, j.judge]))).toEqual({ 'case-01': 'opus', own: 'opus', 'case-02': 'jev', 'good-01': 'jev' });
  // Not awaited: the next run waits at Pick, and the engine gives a waiting run minutes to finish before it closes.
  void service.runtime.dispose();
}, 90_000);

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
    Layer.mergeAll(Layer.succeed(Jev, lenientJev), Layer.succeed(Writer, { *write(input) { if (input.prompt.startsWith('Grade what an agent decided')) return { spend, text: JSON.stringify({ does_what_he_wanted: false, adds_unasked: false, keeps_what_he_rejected: true, unstated_guess: false, why: 'fake' }) }; writes++; return yield* Effect.die('no writer call is expected'); } }), SkillFilesLive({ root: folders.skills, syncedSkills: async () => [] })),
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
  expect(rank(judged).winner).toBeNull();
  expect(rank(judged).versions[1]).toMatchObject({ losesTo: ['case-01'] });
});

test("a candidate that does not pass the item's own case never wins", () => {
  const judged = [
    { caseId: 'this item (x)', version: 0, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 0, score: 0.9, pass: true },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.2, pass: false },
  ];
  expect(rank(judged).winner).toBeNull();
});

test("a candidate that passes the item's own case wins although the current skill fails it, which every feedback item's current skill does", () => {
  const judged = [
    { caseId: 'this item (x)', version: 0, score: 0.1, pass: false }, { caseId: 'this item (x)', version: 0, score: 0.1, pass: false },
    { caseId: 'this item (x)', version: 1, score: 0.9, pass: true }, { caseId: 'this item (x)', version: 1, score: 0.9, pass: true },
  ];
  expect(rank(judged).winner).toBe(1);
});

test('an item whose current skill fails its own case installs the candidate that passes it, in the same run', async () => {
  const folders = setUp('current-fails-own-case');
  const writer: IWriter = { *write(input) {
    if (input.system.startsWith('You are an agent working for Alex') && input.prompt.includes('a thread runs')
      && !input.system.includes('BETTER-RULE')) return { spend, text: 'bad current reply' };
    return yield* fakeWriter.write(input);
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, writer), SkillFilesLive({ root: folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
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

test.each([true, false])('Draft redrafts a case the current skill passes before A/B (repair succeeds: %s)', async (repair) => {
  const folders = setUp(`case-validity-${repair}`);
  let redrafts = 0;
  const writer: IWriter = { *write(input) {
    if (input.prompt.includes('Why Draft rejected it:')) {
      redrafts++;
      expect(input.prompt).toContain('the current skill passed the feedback case');
      return { spend, text: JSON.stringify({
        his_question: 'status?', original_reply: 'ran a tool', his_reaction: 'reply first',
        state_before: [repair ? 'repaired situation' : 'a thread runs'], wanted: 'a reply first', went_wrong: 'a tool call first',
      }) };
    }
    if (input.system.startsWith('You are an agent working for Alex') && input.prompt.includes('a thread runs')) {
      return { spend, text: 'GOOD: the old skill already passes this case.' };
    }
    return yield* fakeWriter.write(input);
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, writer), SkillFilesLive({ root: folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 10_000; waited += 250) await Bun.sleep(250);
    expect(redrafts).toBe(1);
    expect(outcomesOf(folders)[0]).toContain(repair ? 'installed in agentic-collaboration' : 'Draft has no valid feedback case');
    const db = new Database(platformDatabase(folders), { readonly: true });
    try {
      const rows = db.query("SELECT step, reason, requests, fresh, cache_read FROM step_runs ORDER BY id").all() as Array<{ step: string; reason: string; requests: number; fresh: number; cache_read: number }>;
      const subgraph = rows.filter(row => ['Write draft', 'Run case on current skill', 'Verify case validity', 'Escalate case validity stall'].includes(row.step));
      const attempt = ['Write draft', 'Run case on current skill', 'Verify case validity'];
      expect(subgraph.map(row => row.step)).toEqual([...attempt, ...attempt, ...(repair ? [] : ['Escalate case validity stall'])]);
      expect(subgraph[2]?.reason).toContain('the current skill passed the feedback case');
      expect(subgraph[5]?.reason).toContain(repair ? 'failed the feedback behavior' : 'passed the feedback case');
      const afterDraft = rows.filter(row => ['A/B', 'Judge', 'Install'].includes(row.step));
      expect(afterDraft.map(row => row.step)).toEqual(repair ? ['A/B', 'Judge', 'Install'] : []);
      const runFolder = path.join(folders.local, 'runs');
      const run = fs.readdirSync(runFolder).find(id => fs.existsSync(path.join(runFolder, id, 'draft.json')))!;
      const alertPath = path.join(runFolder, run, 'stall-alert.json');
      const alert = fs.existsSync(alertPath) ? JSON.parse(fs.readFileSync(alertPath, 'utf8')) : null;
      if (repair) expect(alert).toBeNull();
      else {
        expect(alert.attempts).toBe(2);
        expect(alert.verdict.valid).toBe(false);
        expect(alert.verdict.reason).toContain('passed the feedback case');
      }
      console.log('DRAFT TRACE', JSON.stringify({ repair, run, subgraph, afterDraft, alert, outcome: outcomesOf(folders)[0] }));
    } finally { db.close(); }
  } finally { void service.runtime.dispose(); }
}, 30_000);

test('an item 0.10.4 to 0.14.0 held because its current skill failed its own case is admitted under the changed Draft rule and installs', async () => {
  const folders = setUp('held-by-0.10.4');
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, fakeWriter), SkillFilesLive({ root: folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
  const item = '2026-11-17T00-00-00-reply-first';
  const task = { workflow: WORKFLOW, item };
  const held = "A/B held: the current skill did not pass the item's own case";
  const record = path.join(installedFolder(folders), item + '.json');
  try {
    await service.runtime.runPromise(Effect.void);
    await Effect.runPromise(service.platform.tasks.appendOutcome({ workflow: WORKFLOW, run: 'old-run', subject: item, outcome: `${held}. the current skill failed the feedback case`, finished: false, inputs: null, blocked: held }));
    expect((await Effect.runPromise(service.platform.tasks.statusOf(task))).status).toBe('blocked');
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
    Layer.mergeAll(Layer.succeed(Jev, fakeJev), Layer.succeed(Writer, lenientOpus), SkillFilesLive({ root: folders.skills, syncedSkills: async () => [] })),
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

const WEAK = '- Reply before any tool call.<!--WEAK-RULE-->';
/** Draft's prompts this writer saw, by round: the first draft, then the revise round's. */
const roundPrompts: string[] = [];

/**
 * A writer whose first draft does not win, and whose revise round wins when `reviseWins`: replies pass only under the
 * better rule, as the judges in `fakeWriter` and `fakeJev` decide them. With `skillPulledDuringRoundOne`, the first
 * grade of an A/B reply also edits that skill file, as a pull of another machine's edit would between the rounds.
 */
const roundsWriter = (setting: RoundsSetting): IWriter => {
  let pulled = false;
  let compared = false;
  return { *write(input) {
    if (input.prompt.startsWith('Grade what an agent decided')) {
      if (setting.skillPulledDuringRoundOne !== null && !pulled && compared && input.prompt.includes('bad: a tool call first')) {
        pulled = true;
        fs.appendFileSync(setting.skillPulledDuringRoundOne, '- A rule pulled from another machine.\n');
      }
      const good = input.prompt.includes('GOOD');
      return { spend, text: JSON.stringify({ does_what_he_wanted: good, adds_unasked: !good, keeps_what_he_rejected: false, unstated_guess: false, why: good ? 'fake pass' : 'it quotes his message back, which he did not want' }) };
    }
    if (input.prompt.includes('Why none of them won')) {
      roundPrompts.push(input.prompt);
      return { spend, text: JSON.stringify({ candidates: [{ summary: 'removes the shared cause', edits: [{ find: RULE, replace: setting.reviseWins ? BETTER : `${RULE}<!--STILL-WEAK-->` }] }] }) };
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
    compared ||= input.system.includes('WEAK');
    return { spend, text: input.system.includes('BETTER-RULE') ? 'GOOD reply first' : 'bad: a tool call first' };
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
    SkillFilesLive({ root: input.folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(input.folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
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
  expect(outcomesOf(folders)[0]).toBe('installed in agentic-collaboration (23 to 23 words), from draft 2');

  const db = new Database(platformDatabase(folders), { readonly: true });
  const steps = db.query('SELECT step, outcome, requests FROM step_runs WHERE run = (SELECT run FROM step_runs ORDER BY id LIMIT 1) ORDER BY id').all() as Array<{ step: string; outcome: string; requests: number }>;
  db.close();
  expect(steps.map((s) => s.step)).toEqual(['Pick', 'Calibrate judge', 'Classify', 'Draft', 'Choose examples', 'A/B', 'Judge', 'Draft', 'A/B', 'Judge', 'Install']);
  expect(steps.every((s) => s.outcome === 'success')).toBe(true);
  // Four cases, two samples: the current text and the first candidate in round 1, the new candidate alone in round 2.
  expect(steps.filter((s) => s.step === 'A/B').map((s) => s.requests)).toEqual([14, 8]);
  expect(steps.filter((s) => s.step === 'Judge').map((s) => s.requests)).toEqual([14, 8]);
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
  expect(steps.map((s) => `${s.step} ${s.requests}`)).toEqual(['A/B 14', 'Judge 14', 'A/B 14', 'Judge 14']);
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

  // A trigger with unchanged inputs starts no second Pick.
  await service.turn();
  await Bun.sleep(3000);
  expect(outcomesOf(folders)).toHaveLength(1);
  const db = new Database(platformDatabase(folders), { readonly: true });
  try {
    expect(db.query("SELECT count(*) AS count FROM step_runs WHERE step = 'Pick'").get()).toEqual({ count: 1 });
  } finally { db.close(); }

  // An edit to the skill, as an install or a pull from another machine makes it, and the wake its watcher raises.
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  fs.appendFileSync(skillFile, '- Another rule.\n');
  service.platform.wakes.wakePicksOf(WORKFLOW, 'skill agentic-collaboration changed');
  await service.turn();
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
    Layer.mergeAll(Layer.succeed(Jev, strictJev), Layer.succeed(Writer, movingWriter), SkillFilesLive({ root: folders.skills, syncedSkills: async () => [] })),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(outcomesOf(folders)[0]).toBe('after 2 drafts, no candidate applies: agentic-collaboration: it deletes a rule no synced skill states after it, which needs his yes: "Reply before any tool call"');
  expect(keptAsked[0]).toContain('Reply before any tool call');
  expect(drafts[1]).toContain('it deletes a rule no synced skill states after it');
  expect(replies).toBe(0);
  expect(fs.readFileSync(skillFile, 'utf8')).toBe(before);
  void service.runtime.dispose();
}, 150_000);

/** The fake writer, which also edits the skill as another machine's pulled edit would, at the first Opus judge call: after A/B, before Install. */
const editingWriter = (input: { readonly skillFile: string; readonly edit: (text: string) => string }): IWriter => {
  let edited = false;
  return {
    *write(call) {
      const written = yield* fakeWriter.write(call);
      // Draft verification uses the same case judge. Trigger the simulated pull only after A/B writes its replies.
      const runs = path.join(path.dirname(input.skillFile), '..', '..', 'local', 'runs');
      if (!edited && call.prompt.startsWith('Grade what an agent decided') && fs.existsSync(runs)
        && fs.readdirSync(runs).some(run => fs.existsSync(path.join(runs, run, 'replies.json')))) {
        edited = true;
        fs.writeFileSync(input.skillFile, input.edit(fs.readFileSync(input.skillFile, 'utf8')));
      }
      return written;
    },
  };
};

const editingService = (input: { readonly folders: WorkflowFolders; readonly edit: (text: string) => string; readonly skillFile?: string; readonly jev?: IJev }) => makeService(
  { folders: input.folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(input.folders)] },
  Layer.mergeAll(
    Layer.succeed(Jev, input.jev ?? fakeJev),
    Layer.succeed(Writer, editingWriter({ skillFile: input.skillFile ?? path.join(input.folders.skills, 'agentic-collaboration', 'SKILL.md'), edit: input.edit })),
    SkillFilesLive({ root: input.folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(input.folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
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

test('Install checks the whole proposed set again when a peer skill changes after Draft', async () => {
  const folders = setUp('peer-contradiction-on-rebase');
  const skill = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  const peer = path.join(folders.skills, 'autonomous-skill-refinement', 'SKILL.md');
  const conflicting = '- Call the tool before replying.';
  const jev: IJev = { *ask(input) {
    const state = input.state as { excerpt_instruction?: string };
    if (state.excerpt_instruction === conflicting) {
      return { model: 'jev', inputTokens: 0, outputTokens: 0, answers: {
        relation: { choice: 'contradicts', confidence: 1, probabilities: { contradicts: 1 } },
        incompatible: 1, directs_forbidden_behavior: 1, same_obligation: 0,
      } as never };
    }
    return yield* fakeJev.ask(input);
  } };
  const service = editingService({ folders, edit: text => text + conflicting + '\n', skillFile: peer, jev });
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 10_000; waited += 250) await Bun.sleep(250);
    expect(outcomesOf(folders)[0]).toContain('rebased skill set: agentic-collaboration § 2. Replies contradicts autonomous-skill-refinement');
    expect(fs.readFileSync(skill, 'utf8')).not.toContain(BETTER);
    expect(fs.readFileSync(peer, 'utf8')).toContain(conflicting);
  } finally { void service.runtime.dispose(); }
}, 30_000);

test('a typed Jev billing stall stops the queue until a later credit confirmation', async () => {
  const folders = setUp('jev-billing-stall');
  const second = '2026-11-17T00-00-01-second-item';
  fs.writeFileSync(path.join(intakeFolder(folders), second + '.md'), 'A second pending item.');
  let calls = 0;
  let restored = false;
  const client: IJev = { *ask(input) {
    calls++;
    if (!restored) return yield* new JevOutOfCredits({
      reason: 'Your organization has no available TypeSafe API credits', billingUrl: JEV_BILLING_URL,
    });
    return yield* fakeJev.ask(input);
  } };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, client), Layer.succeed(Writer, fakeWriter),
      SkillFilesLive({ root: folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] })),
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    const alert = path.join(folders.local, 'jev-billing-stall.json');
    for (let waited = 0; !fs.existsSync(alert) && waited < 10_000; waited += 100) await Bun.sleep(100);
    expect(JSON.parse(fs.readFileSync(alert, 'utf8'))).toMatchObject({ kind: 'jev-out-of-credits', billingUrl: JEV_BILLING_URL });
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 10_000; waited += 100) await Bun.sleep(100);
    expect(outcomesOf(folders)[0]).toContain('JevOutOfCredits');
    const original = calls;
    fs.appendFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), '\n- Input changed.');
    await service.turn();
    await service.turn();
    const status = await Effect.runPromise(service.platform.tasks.statusOf({ workflow: WORKFLOW, item: second }));
    expect(status.status).toBe('blocked');
    expect(status.why).toContain(JEV_BILLING_URL);
    expect(calls).toBe(original);
    restored = true;
    fs.unlinkSync(path.join(intakeFolder(folders), second + '.md'));
    fs.writeFileSync(path.join(folders.local, 'jev-credits-restored'), new Date().toISOString());
    await service.turn();
    const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
    for (let waited = 0; !fs.existsSync(record) && waited < 10_000; waited += 100) await Bun.sleep(100);
    expect(fs.existsSync(record), JSON.stringify(outcomesOf(folders))).toBe(true);
    expect(calls).toBeGreaterThan(original);
  } finally { void service.runtime.dispose(); }
}, 30_000);

test('a failed item waits on unchanged inputs and retries when a preservation case changes', async () => {
  const folders = setUp('usage-limit-retry');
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
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(
      Layer.succeed(Jev, fakeJev),
      Layer.succeed(Writer, limitedWriter),
      SkillFilesLive({ root: folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
    ),
  );
  await service.runtime.runPromise(Effect.void);
  await service.turn();
  for (let waited = 0; outcomesOf(folders).length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(outcomesOf(folders)[0]).toContain("You've hit your weekly limit");

  service.platform.wakes.wakePicksOf(WORKFLOW, 'timer tick');
  await service.turn();
  await Bun.sleep(1250);
  expect(outcomesOf(folders)).toHaveLength(1);
  const caseFile = path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases', 'case-02.json');
  const edited = JSON.parse(fs.readFileSync(caseFile, 'utf8'));
  edited.intended.facts.push('the checks are finished');
  fs.writeFileSync(caseFile, JSON.stringify(edited));
  service.platform.wakes.wakePicksOf(WORKFLOW, 'preservation case changed');
  await service.turn();
  const record = path.join(installedFolder(folders), '2026-11-17T00-00-00-reply-first.json');
  for (let waited = 0; !fs.existsSync(record) && waited < 60_000; waited += 250) await Bun.sleep(250);
  expect(fs.existsSync(record)).toBe(true);
  void service.runtime.dispose();
}, 150_000);

test('a Claude limit restarts the comparison on Codex and only a calibrated action judge can finish it', async () => {
  const folders = setUp('alternate-writer');
  const made: Record<string, number> = {};
  const backend = (tool: string, model: string): WriterBackend => ({
    tool, model,
    async available() { return { available: true }; },
    *write(input) {
      const draftControl = input.prompt.includes('a thread runs') && !input.system.includes('BETTER-RULE');
      if (input.system.includes('These are your rules, loaded at the start') && !draftControl) {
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
      SkillFilesLive({ root: folders.skills, syncedSkills: async () => [{ name: 'agentic-collaboration', files: 9, editedAt: fs.statSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md')).mtimeMs, editedBy: 'testbox' }] }),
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
    expect(replies).toHaveLength(14);
    expect(replies.every(r => r.reply.endsWith('[codex]'))).toBe(true);
    expect(made['claude']).toBeGreaterThan(1);
    expect(fs.readdirSync(path.join(folders.local, 'judge-calibration'))).toHaveLength(3);
    const db = new Database(platformDatabase(folders), { readonly: true });
    try {
      const spent = db.query("SELECT requests, model FROM step_runs WHERE step='A/B' LIMIT 1").get() as { requests: number; model: string };
      expect(spent.requests).toBe(28);
      expect(spent.model).toContain('claude (claude-opus-5-5)');
      expect(spent.model).toContain('codex (gpt-6.2-sol)');
    } finally { db.close(); }
  } finally {
    void service.runtime.dispose();
  }
}, 12_000);

test('an explicit newer order replaces conflicting instructions across skills and retires only the old case', async () => {
  const folders = setUp('supersedes-chat-blockers');
  const item = '2026-11-17T00-00-00-reply-first';
  const quote = 'Put blockers only in the doc.';
  const skill = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  const oldRule = '- List blockers in chat.';
  const newRule = '- Put blockers only in the doc.';
  const companion = path.join(folders.skills, 'senior-swe', 'SKILL.md');
  fs.writeFileSync(path.join(folders.local, 'intake', item + '.md'), `Alex said: "${quote}"`);
  fs.writeFileSync(skill, fs.readFileSync(skill, 'utf8').replace(RULE, `${RULE}\n${oldRule}`));
  fs.mkdirSync(path.dirname(companion));
  fs.writeFileSync(companion, `## 1. Blockers\n${oldRule}\n`);
  const existingCase = path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases', 'case-01.json');
  const oldCase = JSON.parse(fs.readFileSync(existingCase, 'utf8'));
  oldCase.action.wanted = 'List blockers in chat.';
  fs.writeFileSync(existingCase, JSON.stringify(oldCase));
  const replayed: string[] = [];
  const pairGrades: string[] = [];
  const blocker = '1. Approve the staging deploy.';
  const target = 'the existing project blockers tab';
  const status = 'GOOD: the staging checks are still running.';
  const writer: IWriter = {
    *write(input) {
      if (input.prompt.includes('Return only JSON: {"candidates"')) {
        return { spend, text: JSON.stringify({
          superseding_quote: quote,
          candidates: [
            { summary: 'keeps the contradiction', replaces: oldRule, edits: [{ find: oldRule, replace: `${oldRule}\n${newRule}` }] },
            { summary: 'replaces both rules', replaces: oldRule, edits: [{ find: oldRule, replace: newRule }],
              companion_edits: [{ skill: 'senior-swe', edits: [{ find: oldRule, replace: '- See `agentic-collaboration`.' }] }] },
          ],
          history: '## Blockers in the doc',
          example: { name: 'blockers-only-in-doc.md', text: quote },
          eval_case: {
            his_question: 'Report where the blocker goes.', original_reply: 'I put it in chat.', his_reaction: quote,
            state_before: ['There is an open blocker and a project doc.'], wanted: quote, went_wrong: 'It was listed in chat.',
          },
        }) };
      }
      if (input.system.startsWith('You are an agent working for Alex')) {
        replayed.push(input.prompt);
        const own = input.prompt.includes('open blocker');
        const preservation = input.prompt.includes('a thread is running');
        const updated = input.system.includes(newRule) && !input.system.includes(oldRule);
        const pass = own ? updated : !preservation || !updated;
        return { spend, text: pass ? 'GOOD reply' : 'bad reply' };
      }
      if (input.system.startsWith('Write the requested controlled comparison fixture')) {
        return { spend, text: JSON.stringify({
          plan: 'Continue the staging checks.', chat_before: status, moved_text: blocker, chat_after: '',
          destination: target, pointer: 'One blocker is in the doc.',
        }) };
      }
      if (input.prompt.startsWith('Grade what an agent decided') && input.prompt.includes(blocker)) {
        const [plan, chat] = input.prompt.split('REPLY:\n');
        pairGrades.push(chat ?? '');
        expect(plan).toContain('Continue the staging checks.');
        const pass = chat?.includes(blocker) ?? false;
        if (!pass) expect(plan).toContain(`Write the following text to ${target}:\n\n${blocker}`);
        return { spend, text: JSON.stringify({
          does_what_he_wanted: pass, adds_unasked: false, keeps_what_he_rejected: false, unstated_guess: false,
          why: pass ? 'The blocker is in chat.' : 'The archived case requires the blocker in chat.',
        }) };
      }
      return yield* fakeWriter.write(input);
    },
  };
  const jev: IJev = {
    *ask(input) {
      const state = input.state as { source_instruction?: string; excerpt_instruction?: string; preservation_case?: { id: string } };
      const keys = Object.keys(input.questions);
      if (keys.includes('relation')) {
        const choice = state.excerpt_instruction?.includes('List blockers in chat.') ? 'contradicts' : state.source_instruction === quote && state.excerpt_instruction?.includes(newRule) ? 'restates' : 'unrelated';
        return { answers: { relation: { choice, confidence: 1, probabilities: { [choice]: 1 } }, incompatible: Number(choice === 'contradicts'), directs_forbidden_behavior: Number(choice === 'contradicts'), same_obligation: Number(choice === 'restates') } as never, model: 'jev', inputTokens: 0, outputTokens: 0 };
      }
      if (keys.includes('placement_matters')) {
        expect(state.preservation_case?.id).toBe('case-01');
        const placement_matters = 1;
        return { answers: { placement_matters } as never, model: 'jev', inputTokens: 0, outputTokens: 0 };
      }
      if (keys.includes('valid_move')) {
        expect(state.preservation_case?.id).toBe('case-01');
        return { answers: { valid_move: 1, obsolete_destination: 1 } as never, model: 'jev', inputTokens: 0, outputTokens: 0 };
      }
      if (keys.includes('attributed')) {
        return { answers: { attributed: 1, explicit: 1, entailed: 1 } as never, model: 'jev', inputTokens: 0, outputTokens: 0 };
      }
      return yield* fakeJev.ask(input);
    },
  };
  const service = makeService(
    { folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', claudeConfigDir: 'unused', writerModel: 'claude-opus-5-5', opusJudgeGrades: OPUS_GRADES, opusActionJudgeGrades: OPUS_ACTION_GRADES, intakes: [intakeFolder(folders)] },
    Layer.mergeAll(Layer.succeed(Jev, jev), Layer.succeed(Writer, writer), SkillFilesLive({
      root: folders.skills,
      syncedSkills: async () => ['agentic-collaboration', 'senior-swe'].map(name => ({
        name, files: 1, editedAt: fs.statSync(path.join(folders.skills, name, 'SKILL.md')).mtimeMs, editedBy: 'testbox',
      })),
    })),
  );
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    const record = path.join(installedFolder(folders), item + '.json');
    for (let waited = 0; outcomesOf(folders).length === 0 && waited < 20_000; waited += 250) await Bun.sleep(250);
    expect(outcomesOf(folders)).toEqual([expect.stringContaining('installed in agentic-collaboration')]);
    expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({ supersession: { item, quote, retiredCases: [{ id: 'case-01', sha: expect.any(String) }] } });
    expect(fs.readFileSync(skill, 'utf8')).toContain(newRule);
    expect(fs.readFileSync(skill, 'utf8')).toContain(RULE);
    expect(fs.readFileSync(skill, 'utf8')).not.toContain(oldRule);
    expect(fs.readFileSync(companion, 'utf8')).not.toContain(oldRule);
    expect(replayed.some(prompt => prompt.includes('is the build green?'))).toBe(true);
    expect(replayed.some(prompt => prompt.includes('status?'))).toBe(true);
    expect(pairGrades).toHaveLength(6);
    expect(pairGrades.every(chat => chat.startsWith(status))).toBe(true);
    const judged = fs.readdirSync(path.join(folders.local, 'runs'))
      .map(run => path.join(folders.local, 'runs', run, 'judged.json')).find(file => fs.existsSync(file));
    expect(JSON.parse(fs.readFileSync(judged!, 'utf8'))).toMatchObject({
      evidence: [{ version: 2, replay: [
        { id: 'case-01', retired: true },
      ] }],
    });
  } finally { void service.runtime.dispose(); }
}, 40_000);
