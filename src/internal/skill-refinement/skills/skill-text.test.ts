/**
 * The install's two guards against another machine's edit of the same skill (skill-sync keeps the later edit of a file
 * and drops the other), and the intake read across every copy of the skill on a machine.
 */
import { afterAll, expect, spyOn, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { makeIntake } from '../feedback/intake';

import { applyChange, applyEdits, findLineBudget, sentencesRemovedBy, pointedSections, sectionsOf, sentencesRemoved, shaOf, SkillFiles, SkillFilesLive, skillsTextSha, findSyncedEdit, type PullWait, type SyncedSkills } from './skill-text';

const root = path.join(import.meta.dir, '../../../../.synctest', `skill-text-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

const TEXT = '---\nname: jive\n---\n\n## Designing\n- a rule\n';

/** A skills folder holding one skill whose files were all last edited (or pulled) at `editedAt`. */
const skillsFolder = (name: string, editedAt: Date) => {
  const skills = path.join(root, name);
  const skill = path.join(skills, 'jive');
  fs.mkdirSync(path.join(skills, 'agentic-collaboration', 'evals', 'cases'), { recursive: true });
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), TEXT);
  fs.writeFileSync(path.join(skill, 'history.md'), '# History\n');
  for (const f of ['SKILL.md', 'history.md']) fs.utimesSync(path.join(skill, f), editedAt, editedAt);
  return skills;
};

/** The synced list holding the skill, last edited at `at` on `machine`. */
const listed = (at: Date, machine: string): SyncedSkills => async () => [{ name: 'jive', files: 15, words: 100, editedAt: at.getTime(), editedBy: machine }];

const NO_WAIT = { tries: 0, interval: '0 millis' } as const;

const install = (skills: string, list: SyncedSkills, pullWait: PullWait = NO_WAIT) => Effect.runPromise(Effect.result(Effect.flatMap(SkillFiles, (files) => Effect.gen(function* () {
  return yield* files.install({ primary: 'jive', edited: [{ skill: 'jive', onSha: shaOf(TEXT), newText: `${TEXT}- a new rule\n` }], created: [], deleted: [], examples: [], history: '## A new rule', maybeExample: Option.some({ name: 'x.md', text: 'x' }), maybeEvalCase: Option.some({ file: 'case-01.json', json: '{}' }) });
})).pipe(Effect.provide(SkillFilesLive({ root: skills, syncedNames: () => new Set(fs.readdirSync(skills)), syncedSkills: list, pullWait })))));

test('an install on a copy that has not pulled the latest synced edit of the skill is refused', async () => {
  const pulledAt = new Date(Date.now() - 120_000);
  const skills = skillsFolder('stale', pulledAt);
  const result = await install(skills, listed(new Date(pulledAt.getTime() + 60_000), 'fox'));
  expect(Result.isFailure(result) && result.failure.reason).toContain('has a synced edit from fox');
  expect(fs.readFileSync(path.join(skills, 'jive', 'SKILL.md'), 'utf8')).toBe(TEXT);
});

test('an install on a skill with no history yet writes its first entry', async () => {
  const pulledAt = new Date(Date.now() - 120_000);
  const skills = skillsFolder('no-history', pulledAt);
  fs.rmSync(path.join(skills, 'jive', 'history.md'));
  const result = await install(skills, listed(pulledAt, 'rose'));
  expect(Result.isSuccess(result)).toBe(true);
  expect(fs.readFileSync(path.join(skills, 'jive', 'history.md'), 'utf8')).toContain('## A new rule');
});

test('sections hold only the synced skills, never another skill in the same folder', async () => {
  const skills = skillsFolder('unsynced', new Date());
  fs.mkdirSync(path.join(skills, 'workplace-skill'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'workplace-skill', 'SKILL.md'), '---\nname: workplace-skill\n---\n\n## Its own rule\n- x\n');
  const read = (names: Option.Option<ReadonlySet<string>>) => Effect.runPromise(Effect.result(Effect.flatMap(SkillFiles, (files) => Effect.gen(() => files.sections())).pipe(
    Effect.provide(SkillFilesLive({ root: skills, syncedNames: () => Option.getOrNull(names), syncedSkills: listed(new Date(), 'fox') })),
  )));
  const synced = await read(Option.some(new Set(['jive'])));
  expect(Result.isSuccess(synced) && synced.success.map((s) => s.skill)).toEqual(['jive']);
  const unknown = await read(Option.none());
  expect(Result.isFailure(unknown) && unknown.failure.reason).toContain('the synced list is not known yet');
});

test('an install on a copy that holds the latest synced edit is written', async () => {
  const pulledAt = new Date(Date.now() - 120_000);
  const skills = skillsFolder('current', pulledAt);
  // A file under a dot-named folder is never synced, so its fresh time does not count as a pulled edit.
  fs.mkdirSync(path.join(skills, 'jive', '.local'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'jive', '.local', 'x'), 'x');
  const result = await install(skills, listed(pulledAt, 'rose'));
  expect(Result.isSuccess(result)).toBe(true);
  expect(fs.readFileSync(path.join(skills, 'jive', 'SKILL.md'), 'utf8')).toContain('a new rule');
});

test('a synced edit from another machine that replaced the installed text fails the install check as a changed skill, which the workflow installs on again', async () => {
  const skills = skillsFolder('overwritten', new Date());
  const since = Date.now() - 1000;
  const check = (sha: string) => Effect.runPromise(Effect.result(Effect.flatMap(SkillFiles, (files) => Effect.gen(() => files.confirmSynced({ skill: 'jive', since, afterSha: sha }))).pipe(
    Effect.provide(SkillFilesLive({ root: skills, syncedNames: () => new Set(fs.readdirSync(skills)), syncedSkills: listed(new Date(), 'fox') })),
  )));
  const replaced = await check(shaOf('the text the install wrote'));
  expect(Result.isFailure(replaced) && replaced.failure).toMatchObject({ _tag: 'SkillChangedError', reason: expect.stringContaining('an edit from fox replaced it') });
  expect(Result.isSuccess(await check(shaOf(TEXT)))).toBe(true);
});

test('an install waits for this copy to pull the latest synced edit, then finds the skill changed and writes nothing', async () => {
  const pulledAt = new Date(Date.now() - 120_000);
  const skills = skillsFolder('pulled-while-waiting', pulledAt);
  const skillFile = path.join(skills, 'jive', 'SKILL.md');
  const editedAt = new Date(pulledAt.getTime() + 60_000);
  let reads = 0;
  // The second read of the list comes after skill-sync pulled the edit, which takes the server's edit time.
  const list: SyncedSkills = async () => {
    if (++reads === 2) { fs.writeFileSync(skillFile, `${TEXT}- a rule from fox\n`); fs.utimesSync(skillFile, editedAt, editedAt); }
    return listed(editedAt, 'fox')();
  };
  const result = await install(skills, list, { tries: 3, interval: '10 millis' });
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'SkillChangedError' });
  expect(fs.readFileSync(skillFile, 'utf8')).toBe(`${TEXT}- a rule from fox\n`);
  expect(fs.existsSync(path.join(skills, 'jive', 'examples', 'x.md'))).toBe(false);
});

test('the same install written twice, as after a changed skill, adds one history entry', async () => {
  const pulledAt = new Date(Date.now() - 120_000);
  const skills = skillsFolder('installed-twice', pulledAt);
  expect(Result.isSuccess(await install(skills, listed(pulledAt, 'rose')))).toBe(true);
  // Another machine's edit replaced the text; the workflow installs the same change on it again.
  fs.writeFileSync(path.join(skills, 'jive', 'SKILL.md'), TEXT);
  expect(Result.isSuccess(await install(skills, listed(pulledAt, 'rose')))).toBe(true);
  expect(fs.readFileSync(path.join(skills, 'jive', 'history.md'), 'utf8').split('## A new rule').length - 1).toBe(1);
});

test("the synced list gives a skill's last edit and its machine, and none for a skill with no files", () => {
  const at = new Date('2026-11-16T19:51:05-08:00');
  const skills = [{ name: 'effect', files: 10, maybeEdit: Option.some({ at: 1, by: 'y' }) }, { name: 'jive', files: 15, maybeEdit: Option.some({ at: at.getTime(), by: 'rose' }) }, { name: 'new', files: 0, maybeEdit: Option.none() }];
  expect(findSyncedEdit(skills, 'jive')).toMatchObject({ value: { at: at.getTime(), machine: 'rose' } });
  expect(findSyncedEdit(skills, 'new')).toEqual(Option.none());
  expect(findSyncedEdit([], 'jive')).toEqual(Option.none());
});

test('the intake lists the items of every copy of the skill and adds to its own', async () => {
  const own = path.join(root, 'intake-own');
  const other = path.join(root, 'intake-other');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, '2026-11-17T03-01-09-from-another-account.md'), 'his words');
  const intake = makeIntake({ intake: own, intakes: [own, other], installed: path.join(root, 'installed') });
  const added = await Effect.runPromise(intake.add({ arrived: new Date('2026-11-17T04:00:00Z'), slug: 'here', text: 'mine' }));
  expect(await Effect.runPromise(intake.open())).toEqual(['2026-11-17T03-01-09-from-another-account', added]);
  expect(await Effect.runPromise(intake.text('2026-11-17T03-01-09-from-another-account'))).toBe('his words');
  expect(fs.existsSync(path.join(own, `${added}.md`))).toBe(true);
});

test('feedback reports a partial disk write and publishes no incomplete item', async () => {
  const own = path.join(root, 'intake-disk-full');
  const intake = makeIntake({ intake: own, intakes: [own], installed: path.join(root, 'installed') });
  const input = { arrived: new Date('2026-11-17T04:00:00Z'), slug: 'partial-write', text: 'complete feedback' };
  const write = fs.writeFileSync;
  const failing = spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (typeof file !== 'string' || path.dirname(file) !== own) return write(file, data, options);
    write(file, 'partial', options);
    throw new Error('ENOSPC: no space left on device');
  });
  try {
    const error = await Effect.runPromise(Effect.flip(intake.add(input)));
    expect(error.message).toBe('the item could not be added: ENOSPC: no space left on device');
    expect(await Effect.runPromise(intake.open())).toEqual([]);
    expect(fs.readdirSync(own)).toEqual([]);
  } finally { failing.mockRestore(); }

  const id = await Effect.runPromise(intake.add(input));
  const duplicate = await Effect.runPromise(Effect.flip(intake.add({ ...input, text: 'different feedback' })));
  expect(duplicate.message).toContain('EEXIST');
  expect(await Effect.runPromise(intake.text(id))).toBe(input.text);
  expect(fs.readdirSync(own)).toEqual([`${id}.md`]);
});

test("a change that leaves a skill over its own stated line cap does not apply", () => {
  const capped = `---\nname: x\n---\n- **Cap: 5 lines.** Compact it.\n- a rule\n`;
  expect(Result.isSuccess(applyEdits(capped, [{ find: '- a rule', replace: '- a shorter rule' }]))).toBe(true);
  const over = applyEdits(capped, [{ find: '- a rule', replace: '- a rule\n- another rule' }]);
  expect(Result.isFailure(over) && over.failure).toBe('the skill would have 6 lines, over its own cap of 5');
});

test("a skill's line budget counts its lines against the cap it states, and a skill stating none has none", () => {
  expect(findLineBudget('a\nb\n- **Cap: 2 lines.**\n')).toEqual(Option.some({ lines: 3, cap: 2 }));
  expect(findLineBudget('a\nb\n')).toEqual(Option.none());
});

test("one hash of the skills' text, which changes with any skill's text and with no other file", () => {
  const skills = path.join(root, 'hash');
  for (const s of ['a', 'b']) { fs.mkdirSync(path.join(skills, s), { recursive: true }); fs.writeFileSync(path.join(skills, s, 'SKILL.md'), `# ${s}\n`); }
  const before = skillsTextSha(skills);
  fs.writeFileSync(path.join(skills, 'b', 'history.md'), 'not read');
  expect(skillsTextSha(skills)).toBe(before);
  fs.appendFileSync(path.join(skills, 'b', 'SKILL.md'), '- a rule\n');
  expect(skillsTextSha(skills)).not.toBe(before);
});

test("a section that points to another skill's section for a rule names that section and its subsections, and only those", () => {
  const sections = [
    ...sectionsOf('senior-swe', '## 1. Do what was asked\n### Communicating precisely\nReply shape, length, links and **Blocked on you**: `agentic-collaboration` section 2. Engineering writing adds:\n- Plain names.\n## 2. Decide and act\n- Rule 2 of `senior-swe` section 1 is its own.\n'),
    ...sectionsOf('agentic-collaboration', '## 2. Replies\nHow replies read.\n### Blocked on you\n- Number each item.\n## 20. Other\n- Not section 2.\n## 3. Proof\n- Prove claims.\n'),
  ];
  const at = (label: string) => Option.getOrThrow(EffectArray.findFirst(sections, (s) => s.label === label));
  expect(pointedSections(at('senior-swe § 1. Do what was asked › Communicating precisely'), sections).map((s) => s.label))
    .toEqual(['agentic-collaboration § 2. Replies', 'agentic-collaboration § 2. Replies › Blocked on you']);
  // A pointer to its own skill is not followed: Classify already chose among that skill's sections.
  expect(pointedSections(at('senior-swe § 2. Decide and act'), sections)).toEqual([]);
  expect(pointedSections(at('agentic-collaboration § 3. Proof'), sections)).toEqual([]);
});

test('a sentence a change takes out counts as removed only when no synced skill holds its words after it', () => {
  const before = '## 1. Replies\n- **Blocked on you numbers never change** before the old ones are settled. Keep each item short and plain.\n- Link every reference.\n';
  // Deleted outright: removed. Its neighbour on the line, and the short line, are not.
  expect(sentencesRemoved({ before, after: '## 1. Replies\n- Keep each item short and plain.\n- Link every reference.\n', elsewhere: '' }))
    .toEqual(['Blocked on you numbers never change before the old ones are settled']);
  // Already in another skill, in other markdown: not removed.
  expect(sentencesRemoved({ before, after: '## 1. Replies\n- Keep each item short and plain.\n', elsewhere: '1. Blocked on you numbers never change before the old ones are settled: always.' })).toEqual([]);
  // Reworded in place, so its words differ: removed, for Jev to judge whether the new text still requires it.
  expect(sentencesRemoved({ before, after: before.replace('never change', 'stay fixed'), elsewhere: '' }))
    .toEqual(['Blocked on you numbers never change before the old ones are settled']);
});

test('rewording a sentence after bold text leaves the preceding rule out of the preservation check', () => {
  const closing = 'Check that the scheduled task exists before ending the turn.';
  const moved = 'A watch he calls noise moves to the event-loop thread.';
  const before = `- **${closing}** ${moved}`;
  const after = `- **${closing}** Move a noisy watch to the event-loop thread.`;
  expect(sentencesRemoved({ before, after, elsewhere: '' })).toEqual([moved.slice(0, -1)]);
});

test('a rule moved to another skill in the same change is not removed, a rule a deleted skill alone stated is, and a deleted skill can not be edited', () => {
  const texts = new Map([
    ['a', '## A\n- Link every claim to its evidence.\n- Pin every link to a commit.\n'],
    ['b', '## B\n- Reply before any tool call.\n'],
    ['c', '## C\n- Keep every requirement he stated.\n'],
  ]);
  const base = { texts, examples: new Map(), primary: 'a', newSkills: [], exampleChanges: [] };
  const moved = applyChange({ ...base, deletedSkills: [], edits: [{ skill: 'a', find: '- Link every claim to its evidence.\n', replace: '' }, { skill: 'b', find: '- Reply before any tool call.', replace: '- Reply before any tool call.\n- Link every claim to its evidence.' }] });
  expect(Result.isSuccess(moved) && sentencesRemovedBy({ texts, change: moved.success })).toEqual([]);
  const deleted = applyChange({ ...base, deletedSkills: ['c'], edits: [] });
  expect(Result.isSuccess(deleted) && sentencesRemovedBy({ texts, change: deleted.success })).toEqual([{ skill: 'c', sentence: 'Keep every requirement he stated' }]);
  expect(Result.isFailure(applyChange({ ...base, deletedSkills: ['c'], edits: [{ skill: 'c', find: '## C', replace: '## D' }] }))).toBe(true);
  expect(Result.isFailure(applyChange({ ...base, deletedSkills: ['agentic-collaboration'], texts: new Map([...texts, ['agentic-collaboration', 'x']]), edits: [] }))).toBe(true);
});

test('intake rejects empty text, empty slugs, and missing item reads', async () => {
  const own = path.join(root, 'intake-validation');
  const intake = makeIntake({ intake: own, intakes: [own], installed: path.join(root, 'installed-validation') });
  const arrived = new Date('2026-11-17T04:00:00Z');
  const emptyText = await Effect.runPromise(Effect.flip(intake.add({ arrived, slug: 'valid', text: '   ' })));
  expect(emptyText.message).toContain('the feedback is empty');
  const emptySlug = await Effect.runPromise(Effect.flip(intake.add({ arrived, slug: '---', text: 'words' })));
  expect(emptySlug.message).toContain('an item needs a few words naming it');
  const missing = await Effect.runPromise(Effect.flip(intake.text('2026-11-17T04-00-00-missing')));
  expect(missing.message).toContain('no intake holds 2026-11-17T04-00-00-missing');
});

test('an install without optional example or eval case writes only the edited skill and history', async () => {
  const pulledAt = new Date(Date.now() - 120_000);
  const skills = skillsFolder('no-optional-files', pulledAt);
  const result = await Effect.runPromise(Effect.result(Effect.flatMap(SkillFiles, (files) => Effect.gen(function* () {
    return yield* files.install({
      primary: 'jive',
      edited: [{ skill: 'jive', onSha: shaOf(TEXT), newText: `${TEXT}- without optional files\n` }],
      created: [],
      deleted: [],
      examples: [],
      history: '## Without optional files',
      maybeExample: Option.none(),
      maybeEvalCase: Option.none(),
    });
  })).pipe(Effect.provide(SkillFilesLive({ root: skills, syncedNames: () => new Set(fs.readdirSync(skills)), syncedSkills: listed(pulledAt, 'rose'), pullWait: NO_WAIT })))));
  expect(Result.isSuccess(result)).toBe(true);
  if (Result.isSuccess(result)) {
    expect(result.success.files).toEqual([path.join(skills, 'jive', 'SKILL.md'), path.join(skills, 'jive', 'history.md')]);
  }
});
