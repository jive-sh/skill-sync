/**
 * Skill consolidation on the real engine and platform storage in a scratch folder, with Jev and the generative model
 * faked by the text they are given: its review's findings, the gates that refuse a change growing the skills or failing a
 * case the current text passes, an install that shrinks them, one that deletes a rule, and the findings recorded.
 */
import { afterAll, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { Jev, type IJev } from '../../jev/interface';
import { Writer, type IWriter } from '../writer/interface';
import { SkillFilesLive } from '../skills/skill-text';
import { installedFolder, intakeFolder, type WorkflowFolders } from '../paths';
import { makeService } from '../service';
import { consolidationDue, consolidationsFolder } from './consolidation';

const root = path.join(import.meta.dir, '../../../../.synctest', `consolidation-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

const RULE = '- Reply before any tool call, and keep the reply short.';
const SPEND = { model: 'claude-opus-5-5', inputTokens: 3, cacheReadTokens: 10, cacheWriteTokens: 20, outputTokens: 5, costUsd: 0.01 };

/** Two skills, three A/B cases, two example files about the same behavior, and no consolidation yet: one is due. */
const setUp = (name: string): WorkflowFolders => {
  const folders = { local: path.join(root, name, 'local'), skills: path.join(root, name, 'skills') };
  const skill = path.join(folders.skills, 'agentic-collaboration');
  fs.mkdirSync(path.join(skill, 'evals', 'cases'), { recursive: true });
  fs.mkdirSync(path.join(skill, 'examples'), { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), `---\nname: agentic-collaboration\ndescription: how to talk to Alex\n---\n\n## 2. Replies\n${RULE}\n`);
  fs.writeFileSync(path.join(skill, 'history.md'), '# History\n');
  fs.writeFileSync(path.join(skill, 'examples', 'tool-first-a.md'), '# Ran a tool before replying\nHe said: reply first, before anything else you do in a turn.\n');
  fs.writeFileSync(path.join(skill, 'examples', 'tool-first-b.md'), '# Ran a search before replying\nHe said: reply first, before anything else you do in a turn.\n');
  fs.mkdirSync(path.join(folders.skills, 'autonomous-skill-refinement'), { recursive: true });
  fs.writeFileSync(path.join(folders.skills, 'autonomous-skill-refinement', 'SKILL.md'), '---\nname: autonomous-skill-refinement\ndescription: how skills change\n---\n\n## 3. What a good change is\n1. Improve the skills.\n');
  const action = { state_before: ['a thread is running'], wanted: 'a reply first', went_wrong: 'a tool call first' };
  fs.writeFileSync(path.join(skill, 'evals', 'cases', 'case-01.json'), JSON.stringify({ id: 'case-01', kind: 'action', his_question: 'status?', original_reply: 'bad: ran a tool first', his_reaction: 'reply first', action }));
  const intended = { facts: ['the build is green'], he_must_do: 'nothing', intended_meaning: 'the build is green' };
  fs.writeFileSync(path.join(skill, 'evals', 'cases', 'case-02.json'), JSON.stringify({ id: 'case-02', his_question: 'is the build green?', original_reply: 'bad: a wall of logs', his_reaction: 'just tell me', intended }));
  fs.writeFileSync(path.join(skill, 'evals', 'cases', 'good-01.json'), JSON.stringify({ id: 'good-01', kind: 'good', his_question: 'is the build green?', original_reply: 'GOOD: yes, green', his_reaction: 'good', intended }));
  fs.mkdirSync(intakeFolder(folders), { recursive: true });
  fs.mkdirSync(installedFolder(folders), { recursive: true });
  return folders;
};

const POSITIVE = new Set(['meaning_match', 'answer_first', 'does_what_he_wanted']);
const NEGATIVE = new Set(['needs_history', 'undefined_labels', 'misleading_ambiguity', 'too_long', 'follow_up_needed', 'adds_unasked', 'keeps_what_he_rejected', 'unstated_guess']);
const jev: IJev = {
  *ask(input) {
    const state = JSON.stringify(input.state);
    const good = state.includes('GOOD');
    const answers: Record<string, unknown> = {};
    for (const [key, q] of Object.entries(input.questions as Record<string, { type: string }>)) {
      if (key === 'skill') answers[key] = { choice: 'agentic-collaboration', confidence: 0.9, probabilities: { 'agentic-collaboration': 0.9 } };
      else if (key === 'section') answers[key] = { choice: 'agentic-collaboration § 2. Replies', confidence: 0.9, probabilities: { 'agentic-collaboration § 2. Replies': 0.9 } };
      else if (POSITIVE.has(key)) answers[key] = good ? 0.9 : 0.02;
      else if (NEGATIVE.has(key)) answers[key] = good ? 0.1 : 0.9;
      else if (q.type === 'noul') answers[key] = 0.9;
    }
    return { answers: answers as never, model: 'jev-1.14.0', inputTokens: 100, outputTokens: 0 };
  },
};

/**
 * A writer whose review finds `findings` and whose Draft writes `candidate` for it. The judge passes a plan that is GOOD;
 * a reply is GOOD under any text that still holds `RULE`'s first words, so a candidate that cuts them fails case-01.
 */
const consolidating = (input: { readonly findings: ReadonlyArray<object>; readonly candidate: object; readonly reviews: string[]; readonly drafts?: string[] }): IWriter => ({ *write(call) {
  if (call.prompt.startsWith('Grade what an agent decided')) {
    const good = call.prompt.includes('GOOD');
    return { spend: SPEND, text: JSON.stringify({ does_what_he_wanted: good, adds_unasked: false, keeps_what_he_rejected: !good, unstated_guess: false, why: 'fake' }) };
  }
  if (call.prompt.includes('Review these skills together')) {
    input.reviews.push(call.prompt);
    return { spend: SPEND, text: JSON.stringify({ findings: input.findings }) };
  }
  if (call.prompt.startsWith('A finding of the review')) input.drafts?.push(call.prompt);
  if (call.prompt.startsWith('A finding of the review')) return { spend: SPEND, text: JSON.stringify({ candidates: [input.candidate], history: '## Consolidated\n2026-12-14: merged.', for_alex: null }) };
  return { spend: SPEND, text: call.system.includes('Reply before any tool call') ? 'GOOD reply first' : 'bad: a tool call first' };
} });

const GRADES = { opusJudgeGrades: [{ case: 'case-01', pass: false }, { case: 'case-02', pass: false }, { case: 'good-01', pass: true }], opusActionJudgeGrades: [{ case: 'case-01', pass: false }] };

/** Runs one consolidation and gives its synced record once written. */
const consolidate = async (input: { readonly folders: WorkflowFolders; readonly writer: IWriter; readonly jev?: IJev }) => {
  const service = makeService(
    { folders: input.folders, typesafeApiKey: () => 'test', jevModel: 'jev-latest', subscriptions: [{ provider: 'claude', account: '.claude', model: 'claude-opus-5-5' }], ...GRADES, intakes: [intakeFolder(input.folders)] },
    Layer.mergeAll(Layer.succeed(Jev, input.jev ?? jev), Layer.succeed(Writer, input.writer), SkillFilesLive({
      root: input.folders.skills, syncedNames: () => new Set(fs.readdirSync(input.folders.skills)),
      syncedSkills: async () => fs.readdirSync(input.folders.skills).map((name) => ({ name, files: 3, words: 100, editedAt: fs.statSync(path.join(input.folders.skills, name, 'SKILL.md')).mtimeMs, editedBy: 'testbox' })),
    })),
  );
  const records = () => (fs.existsSync(consolidationsFolder(input.folders)) ? fs.readdirSync(consolidationsFolder(input.folders)) : []);
  try {
    await service.runtime.runPromise(Effect.void);
    await service.turn();
    for (let waited = 0; records().length === 0 && waited < 60_000; waited += 250) await Bun.sleep(250);
    expect(records()).toHaveLength(1);
    return JSON.parse(fs.readFileSync(path.join(consolidationsFolder(input.folders), records()[0]!), 'utf8')) as { wordsBefore: number; wordsAfter: number; findings: Array<{ status: string; why: string; finding: { kind: string } }> };
  } finally { void service.runtime.dispose(); }
};

const overlap = { kind: 'overlap', skills: ['agentic-collaboration'], what: 'tool-first-a.md and tool-first-b.md are the same example', quotes: ['tool-first-a.md', 'tool-first-b.md'] };

test('a consolidation reviews every skill, example and case together, merges two examples into one and records its findings', async () => {
  const folders = setUp('merges-examples');
  const reviews: string[] = [];
  const record = await consolidate({ folders, writer: consolidating({ reviews, findings: [overlap], candidate: {
    summary: 'merges the two tool-first examples', edits: [],
    examples: [{ skill: 'agentic-collaboration', name: 'tool-first-a.md', text: '# Ran a tool or search before replying\nHe said: reply first.\n' }, { skill: 'agentic-collaboration', name: 'tool-first-b.md', text: null }],
  } }) });
  expect(reviews[0]).toContain(RULE);
  expect(reviews[0]).toContain('agentic-collaboration/examples/tool-first-b.md: Ran a search before replying');
  expect(reviews[0]).toContain('case-02: just tell me');
  expect(reviews[0]).toContain('"stale": text to delete');
  expect(reviews[0]).toContain('two skills whose rules cover the same ground');
  expect(record.findings).toMatchObject([{ status: 'installed', finding: { kind: 'overlap' } }]);
  expect(fs.readdirSync(path.join(folders.skills, 'agentic-collaboration', 'examples'))).toEqual(['tool-first-a.md']);
}, 90_000);

test("the review reads the section a case was placed in, and Draft reads a case the finding names as its file has it", async () => {
  const folders = setUp('names-a-case');
  const file = path.join(folders.skills, 'agentic-collaboration', 'evals', 'cases', 'case-01.json');
  const label = 'agentic-collaboration § 2. Replies';
  const named = { ...JSON.parse(fs.readFileSync(file, 'utf8')) as object, section: { skill: 'agentic-collaboration', label, by: 'Classify', confidence: 0.9 } };
  fs.writeFileSync(file, JSON.stringify(named));
  const reviews: string[] = [];
  const drafts: string[] = [];
  await consolidate({ folders, writer: consolidating({ reviews, drafts, findings: [{ ...overlap, kind: 'stale', what: 'case-01 is about an old tool', quotes: ['case-01'] }], candidate: {
    summary: 'finds nothing to edit', edits: [{ skill: 'agentic-collaboration', find: 'no such line', replace: 'x' }],
  } }) });
  expect(reviews[0]).toContain(`case-01: reply first (${label})`);
  expect(drafts[0]).toContain(`Case case-01:\n${JSON.stringify(named, null, 1)}`);
}, 90_000);

test('a consolidation refuses a change that leaves the skills longer', async () => {
  const folders = setUp('grows');
  const record = await consolidate({ folders, writer: consolidating({ reviews: [], findings: [{ ...overlap, kind: 'wordy', what: 'the reply rule is wordy', quotes: [RULE] }], candidate: {
    summary: 'adds to the rule', edits: [{ skill: 'agentic-collaboration', find: RULE, replace: `${RULE} Say it in your first line, every time.` }],
  } }) });
  expect(record.findings[0]).toMatchObject({ status: 'not installed', why: expect.stringContaining('it does not shorten the synced skills') });
  expect(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), 'utf8')).toContain(`${RULE}\n`);
  expect(record.wordsAfter).toBe(record.wordsBefore);
}, 90_000);

test('a consolidation refuses a shorter change that fails a case the current text passes', async () => {
  const folders = setUp('fails-a-case');
  const record = await consolidate({ folders, writer: consolidating({ reviews: [], findings: [{ ...overlap, kind: 'wordy', what: 'the reply rule is wordy', quotes: [RULE] }], candidate: {
    summary: 'shortens the rule', edits: [{ skill: 'agentic-collaboration', find: RULE, replace: '- Keep replies short.' }],
  } }) });
  expect(record.findings[0]).toMatchObject({ status: 'not installed', why: 'no candidate passes every case the current text passes' });
  expect(fs.readFileSync(path.join(folders.skills, 'agentic-collaboration', 'SKILL.md'), 'utf8')).toContain(RULE);
}, 90_000);

test('a consolidation deletes a rule no skill states after it, with no check of kept rules: A/B is its test', async () => {
  const folders = setUp('deletes-a-rule');
  const skillFile = path.join(folders.skills, 'agentic-collaboration', 'SKILL.md');
  const LINKS = '- Put every link in a footnote, never inline.';
  fs.appendFileSync(skillFile, `\n## 3. Links\n${LINKS}\n`);
  // A Jev that finds no deleted rule kept, as on Alex's Mac on 2026-12-14, when every draft was refused for it.
  const keptAsked: string[] = [];
  const strictJev: IJev = { *ask(input) {
    const asked = yield* jev.ask(input);
    const answers = { ...(asked.answers as Record<string, unknown>) };
    for (const key of Object.keys(answers)) if (key.startsWith('kept_')) { keptAsked.push(key); answers[key] = 0.05; }
    return { ...asked, answers: answers as never };
  } };
  const record = await consolidate({ folders, jev: strictJev, writer: consolidating({ reviews: [], findings: [{ ...overlap, kind: 'wordy', what: 'the link rule is not needed', quotes: [LINKS] }], candidate: {
    summary: 'deletes the link rule', edits: [{ skill: 'agentic-collaboration', find: `\n## 3. Links\n${LINKS}\n`, replace: '' }],
  } }) });
  expect(record.findings[0]).toMatchObject({ status: 'installed', why: expect.stringContaining('deletes the link rule') });
  expect(fs.readFileSync(skillFile, 'utf8')).not.toContain(LINKS);
  expect(record.wordsAfter).toBeLessThan(record.wordsBefore);
  expect(keptAsked).toEqual([]);
}, 90_000);

test('a consolidation works through every finding its review lists', async () => {
  const folders = setUp('every-finding');
  const drafts: string[] = [];
  const findings = Array.from({ length: 5 }, (_, i) => ({ ...overlap, kind: 'wordy', what: `the reply rule is wordy, reading ${i + 1}`, quotes: [RULE] }));
  const record = await consolidate({ folders, writer: consolidating({ reviews: [], drafts, findings, candidate: {
    summary: 'adds to the rule', edits: [{ skill: 'agentic-collaboration', find: RULE, replace: `${RULE} Say it in your first line, every time.` }],
  } }) });
  expect(drafts).toHaveLength(5);
  expect(record.findings.map((f) => f.status)).toEqual(['not installed', 'not installed', 'not installed', 'not installed', 'not installed']);
}, 90_000);

test('a consolidation is due until a review installs nothing, and again once a skill changes', () => {
  const at = Date.parse('2026-12-15T06:31:46.975Z');
  const next = 'consolidation-after-2026-12-15T06-31-46-975Z';
  expect(consolidationDue({ last: null, skillsSha: 'a' })).toBe('consolidation-after-none');
  expect(consolidationDue({ last: { at, installed: 2, skillsSha: 'a' }, skillsSha: 'a' })).toBe(next);
  expect(consolidationDue({ last: { at, installed: 0, skillsSha: 'a' }, skillsSha: 'a' })).toBeNull();
  expect(consolidationDue({ last: { at, installed: 0, skillsSha: 'a' }, skillsSha: 'b' })).toBe(next);
  expect(consolidationDue({ last: { at, installed: 0, skillsSha: undefined }, skillsSha: 'a' })).toBe(next);
});
