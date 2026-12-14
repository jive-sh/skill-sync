/**
 * THE SYNCED SKILLS AS THIS WORKFLOW READS AND CHANGES THEM: each skill's text and its sections, its example names, and
 * the one write that installs a change to any of them, a new skill included. skill-sync copies whatever is installed here
 * to every machine; this module reads skill-sync's synced list (`SyncedSkills`) before an install and after it, and puts a
 * skill a change creates on that list through skill-sync's own `add` (`AddToSynced`).
 */
import { Context, Data, Duration, Effect, Layer, Result } from 'effect';
import { isSkillName, type ListedSkill } from '../../wire';
import fs from 'node:fs';
import path from 'node:path';

/** One `##` or `###` section of a skill, by the label a classifier chooses it by. */
export interface SkillSection {
  readonly skill: string;
  /** `skill § heading › subheading`, unique across the skills. */
  readonly label: string;
  readonly text: string;
}

/** A skill's whole text, and the hash it had when read, so an install never overwrites a change made since. */
export interface SkillText {
  readonly skill: string;
  readonly text: string;
  readonly sha: string;
}

/** One exact replacement in a skill's text: `find` must occur in it exactly once. */
export interface SkillEdit {
  readonly find: string;
  readonly replace: string;
}

/** One exact replacement in one synced skill's text: `skill` names it, or, absent, the skill the change is for. */
export interface SkillsEdit extends SkillEdit {
  readonly skill?: string | undefined;
}

/** A skill a change creates: its folder name, the `description` agents decide to load it by, and its text after the frontmatter. */
export interface NewSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

/** One example file a change writes (new, rewritten, or the one several are merged into), or deletes (`text` null). */
export interface ExampleChange {
  readonly skill: string;
  readonly name: string;
  readonly text: string | null;
}

/**
 * What a change does to the synced skills: the new text of each skill it edits, the whole text of each it creates, each
 * skill it deletes (its folder, examples included), and each example file it writes or deletes.
 */
export interface SkillsChange {
  readonly edited: ReadonlyMap<string, string>;
  readonly created: ReadonlyMap<string, string>;
  readonly deleted: ReadonlySet<string>;
  readonly examples: ReadonlyArray<ExampleChange>;
}

/**
 * Skills a change may never delete: the one holding the rules for changing skills, which Draft reads each run, and the
 * one holding every A/B case.
 */
export const UNDELETABLE_SKILLS: ReadonlySet<string> = new Set(['autonomous-skill-refinement', 'agentic-collaboration']);

/** One skill an install wrote or deleted; a skill it created had no text before. */
export interface InstalledSkill {
  readonly skill: string;
  readonly beforeSha: string | null;
  /** None for a skill the install deleted. */
  readonly afterSha: string | null;
  readonly wordsBefore: number;
  readonly wordsAfter: number;
  readonly created: boolean;
}

/** What an install wrote, for its record. */
export interface Installed {
  readonly skills: ReadonlyArray<InstalledSkill>;
  readonly files: ReadonlyArray<string>;
}

export class SkillFilesError extends Data.TaggedError('SkillFilesError')<{ readonly reason: string }> {}

/**
 * The skill's text is no longer the text a change was built on: an edit made here, or pulled from another machine, landed
 * while the change was being written, or replaced it afterwards. The caller builds the change again on the new text.
 */
export class SkillChangedError extends Data.TaggedError('SkillChangedError')<{ readonly skill: string; readonly reason: string }> {}

export const shaOf = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex');
export const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/** A skill's sections: each `##` heading, and each `###` under it as `heading › subheading`. Pure. */
export const sectionsOf = (skill: string, text: string): ReadonlyArray<SkillSection> => {
  const out: Array<{ label: string; lines: string[] }> = [];
  let h2: string | null = null;
  for (const line of text.split('\n')) {
    const two = /^## (.+)$/.exec(line);
    const three = /^### (.+)$/.exec(line);
    if (two !== null) { h2 = two[1]!.trim(); out.push({ label: `${skill} § ${h2}`, lines: [] }); continue; }
    if (three !== null) { out.push({ label: `${skill} § ${h2 ?? '(top)'} › ${three[1]!.trim()}`, lines: [] }); continue; }
    out[out.length - 1]?.lines.push(line);
  }
  return out.map((s) => ({ skill, label: s.label, text: s.lines.join('\n').trim() })).filter((s) => s.text.length > 0);
};

/**
 * The sections a section points to in another skill for its rules: each `skill` section N, or `skill` § N, it names, as
 * that skill's section N and the subsections under it. senior-swe § 1 › Communicating precisely opens "Reply shape, length,
 * links and **Blocked on you**: `agentic-collaboration` section 2", and Classify placed three Blocked on you items there
 * (2026-11-20), one of which installed its rule on that pointer line, apart from the rules it belongs with. Pure.
 */
export const pointedSections = (section: SkillSection, sections: ReadonlyArray<SkillSection>): ReadonlyArray<SkillSection> => {
  const prefixes = [...section.text.matchAll(/`([a-z0-9-]+)`(?:'s)? (?:section|§) ?(\d+[a-z]?)\b/g)]
    .filter((pointer) => pointer[1] !== section.skill)
    .map((pointer) => `${pointer[1]} § ${pointer[2]}.`);
  return sections.filter((s) => prefixes.some((prefix) => s.label.startsWith(prefix)));
};

/** A sentence as its words, without the markdown around them: bold, code ticks, list marks and spacing. Pure. */
const sentenceWords = (sentence: string): string => sentence.replace(/[*`_]/g, '').replace(/^\s*(?:[-+]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim();

/** A text's sentences of four words or more, each as its words without the stop that ends it. Pure. */
const sentencesOf = (text: string): ReadonlyArray<string> => text.split('\n')
  // Closing emphasis after punctuation still ends the sentence, as in **Keep this rule.** The next rule changes.
  .map((line) => line.replace(/([.!?:;])(?:\*{1,3}|_{1,3})(?=\s|$)/g, '$1'))
  .flatMap((line) => line.split(/(?<=[.!?:;])\s+(?=[*`"(A-Z])/))
  .map((sentence) => sentenceWords(sentence).replace(/[.!?:;]+$/, ''))
  .filter((sentence) => sentence.split(' ').length >= 4);

/**
 * The sentences a change takes out of a skill that no synced skill holds after it: each sentence of `before` found
 * neither in `after` nor in `elsewhere` (the other skills' text), compared by their words. A rule moved to another
 * skill in the same change is not one of them only if that skill's text already holds it, which a change to one skill
 * never writes: the 2026-11-20 move of a numbering rule out of senior-swe installed the deletion alone. Pure.
 */
export const sentencesRemoved = (input: { readonly before: string; readonly after: string; readonly elsewhere: string }): ReadonlyArray<string> => {
  const kept = sentenceWords(`${input.after}\n${input.elsewhere}`.split('\n').map(sentenceWords).join(' '));
  return [...new Set(sentencesOf(input.before))].filter((sentence) => !kept.includes(sentence));
};

/** Each sentence of four words or more that two synced skills or more both state, with the skills stating it. Pure. */
export const sentencesInSeveralSkills = (texts: ReadonlyMap<string, string>): ReadonlyArray<{ readonly sentence: string; readonly skills: ReadonlyArray<string> }> => {
  const where = new Map<string, Set<string>>();
  for (const [skill, text] of texts) for (const sentence of sentencesOf(text)) where.set(sentence, (where.get(sentence) ?? new Set()).add(skill));
  return [...where].filter(([, skills]) => skills.size > 1).map(([sentence, skills]) => ({ sentence, skills: [...skills].sort() }));
};

/** A skill's length against the cap it states for itself ("**Cap: 200 lines.**"); none for a skill that states none. Pure. */
export const lineBudgetOf = (text: string): { readonly lines: number; readonly cap: number } | null => {
  const cap = /\*\*Cap: (\d+) lines\.\*\*/.exec(text);
  return cap === null ? null : { lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), cap: Number(cap[1]) };
};

/** Applies each edit to `text`, refusing one whose `find` is missing or occurs more than once, or a result over the skill's own stated cap. Pure. */
export const applyEdits = (text: string, edits: ReadonlyArray<SkillEdit>): Result.Result<string, string> => {
  let out = text;
  for (const [i, e] of edits.entries()) {
    const first = out.indexOf(e.find);
    if (e.find.length === 0 || first < 0) return Result.fail(`edit ${i + 1}'s text to replace is not in the skill: ${e.find.slice(0, 120)}`);
    if (out.indexOf(e.find, first + 1) >= 0) return Result.fail(`edit ${i + 1}'s text to replace occurs more than once: ${e.find.slice(0, 120)}`);
    out = out.slice(0, first) + e.replace + out.slice(first + e.find.length);
  }
  const budget = lineBudgetOf(out);
  if (budget !== null && budget.lines > budget.cap) return Result.fail(`the skill would have ${budget.lines} lines, over its own cap of ${budget.cap}`);
  return Result.succeed(out);
};

/** A new skill's `SKILL.md`: frontmatter whose `name` is its folder's and whose `description` is quoted, then its text. Pure. */
export const newSkillText = (skill: NewSkill): string =>
  `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description.trim())}\n---\n\n${skill.body.trim()}\n`;

/**
 * APPLIES A CHANGE ACROSS THE SYNCED SKILLS: each edit to the skill it names (`primary` when it names none), each new skill
 * written whole, each deleted skill gone, each example file written or deleted. Refuses an edit naming a skill that is not
 * synced or is deleted in the same change, one whose text is not there once (`applyEdits`, the stated cap included), a new
 * skill whose name is not a skill name or already taken, a deletion of a skill that is not synced or may not be deleted
 * (`UNDELETABLE_SKILLS`), an example name that is not a plain `.md` name, and a deletion of an example that does not
 * exist. A new skill whose name already holds exactly the text it would get counts as created, so installing the same
 * change again after a failed try succeeds. `texts` is every synced skill's text now, and `examples` its example files'
 * names, by skill. Pure.
 */
export const applyChange = (input: {
  readonly texts: ReadonlyMap<string, string>;
  readonly examples: ReadonlyMap<string, ReadonlySet<string>>;
  readonly primary: string;
  readonly edits: ReadonlyArray<SkillsEdit>;
  readonly newSkills: ReadonlyArray<NewSkill>;
  readonly deletedSkills: ReadonlyArray<string>;
  readonly exampleChanges: ReadonlyArray<ExampleChange>;
}): Result.Result<SkillsChange, string> => {
  const deleted = new Set<string>();
  for (const skill of input.deletedSkills) {
    if (!input.texts.has(skill)) return Result.fail(`it deletes skill ${skill}, which is not a synced skill`);
    if (UNDELETABLE_SKILLS.has(skill)) return Result.fail(`it deletes skill ${skill}, which no change may delete`);
    deleted.add(skill);
  }
  const created = new Map<string, string>();
  for (const skill of input.newSkills) {
    if (!isSkillName(skill.name)) return Result.fail(`new skill "${skill.name}" is not a skill name: lowercase letters and digits in hyphen-joined words, at most 64 characters`);
    if (skill.description.trim() === '') return Result.fail(`new skill ${skill.name} has no description, which is how agents decide to load it`);
    if (skill.body.trim() === '') return Result.fail(`new skill ${skill.name} has no text`);
    const text = newSkillText(skill);
    const existing = input.texts.get(skill.name);
    if (created.has(skill.name) || deleted.has(skill.name) || (existing !== undefined && existing !== text)) return Result.fail(`new skill ${skill.name} is already a skill`);
    created.set(skill.name, text);
  }
  const bySkill = new Map<string, Array<SkillEdit>>();
  for (const [i, e] of input.edits.entries()) {
    const skill = e.skill ?? input.primary;
    if (!input.texts.has(skill) || deleted.has(skill)) return Result.fail(`edit ${i + 1} names skill ${skill}, which is ${deleted.has(skill) ? 'deleted in the same change' : created.has(skill) ? 'new: a new skill is written whole' : 'not a synced skill'}`);
    bySkill.set(skill, [...(bySkill.get(skill) ?? []), { find: e.find, replace: e.replace }]);
  }
  const edited = new Map<string, string>();
  for (const [skill, edits] of bySkill) {
    const applied = applyEdits(input.texts.get(skill)!, edits);
    if (Result.isFailure(applied)) return Result.fail(`in ${skill}: ${applied.failure}`);
    edited.set(skill, applied.success);
  }
  for (const e of input.exampleChanges) {
    if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(e.name)) return Result.fail(`example "${e.name}" is not a plain lowercase .md file name`);
    if (deleted.has(e.skill) || (!input.texts.has(e.skill) && !created.has(e.skill))) return Result.fail(`example ${e.name} is in skill ${e.skill}, which is ${deleted.has(e.skill) ? 'deleted in the same change' : 'not a synced skill'}`);
    if (e.text === null && !(input.examples.get(e.skill)?.has(e.name) ?? false)) return Result.fail(`it deletes example ${e.skill}/examples/${e.name}, which does not exist`);
    if (e.text !== null && e.text.trim() === '') return Result.fail(`example ${e.skill}/examples/${e.name} would be empty: delete it instead`);
  }
  return Result.succeed({ edited, created, deleted, examples: input.exampleChanges });
};

/** Every synced skill's text once a change is made, by name. Pure. */
export const textsAfter = (input: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }): ReadonlyMap<string, string> =>
  new Map([...input.texts, ...input.change.edited, ...input.change.created].filter(([skill]) => !input.change.deleted.has(skill)));

/** The words of every synced skill together. Pure. */
export const totalWords = (texts: ReadonlyMap<string, string>): number => [...texts.values()].reduce((n, text) => n + words(text), 0);

/**
 * THE SENTENCES A CHANGE TAKES OUT THAT NO SYNCED SKILL STATES AFTER IT: for each skill it edits or deletes, each sentence
 * of its text before found neither in its text after (none, for a deleted skill) nor in any other skill's text after the
 * same change, a skill it creates included. A rule moved to its one home in another skill, or into a new skill, in the
 * same change is still stated, so it is not one of them (the 2026-11-20 move of a numbering rule out of senior-swe, which
 * could only delete it then). Pure.
 */
export const sentencesRemovedBy = (input: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }): ReadonlyArray<{ readonly skill: string; readonly sentence: string }> => {
  const after = textsAfter(input);
  const changed: ReadonlyArray<{ readonly skill: string; readonly text: string }> = [
    ...[...input.change.edited].map(([skill, text]) => ({ skill, text })),
    ...[...input.change.deleted].map((skill) => ({ skill, text: '' })),
  ];
  return changed.flatMap(({ skill, text }) => sentencesRemoved({
    before: input.texts.get(skill)!,
    after: text,
    elsewhere: [...after].filter(([other]) => other !== skill).map(([, t]) => t).join('\n'),
  }).map((sentence) => ({ skill, sentence })));
};

/**
 * What a change deletes that the skills still point to after it: a deleted skill named in backticks, or a deleted example
 * file named, in any synced skill's text after the change. Pure.
 */
export const danglingPointers = (input: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }): ReadonlyArray<string> => {
  const after = [...textsAfter(input)];
  const gone = [
    ...[...input.change.deleted].map((skill) => ({ what: `skill ${skill}`, mark: `\`${skill}\`` })),
    ...input.change.examples.filter((e) => e.text === null).map((e) => ({ what: `example ${e.skill}/examples/${e.name}`, mark: e.name })),
  ];
  return gone.flatMap((g) => after.filter(([, text]) => text.includes(g.mark)).map(([skill]) => `${skill} still names ${g.what}`));
};

/**
 * The sections a change rewrites, by label: each section of an edited or deleted skill whose text the change alters or
 * removes. The A/B cases these sections own are the ones the change can break. Pure.
 */
export const sectionsChangedBy = (input: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }): ReadonlyArray<string> =>
  [...[...input.change.edited].map(([skill, text]) => ({ skill, text })), ...[...input.change.deleted].map((skill) => ({ skill, text: '' }))].flatMap(({ skill, text }) => {
    const after = new Map(sectionsOf(skill, text).map((x) => [x.label, x.text]));
    return sectionsOf(skill, input.texts.get(skill)!).filter((x) => after.get(x.label) !== x.text).map((x) => x.label);
  });

/** A skill's outline for a prompt that holds no room for its whole text: its description and its section labels. Pure. */
export const outlineOf = (input: { readonly skill: string; readonly text: string }): string => {
  const description = /^description:\s*(.*)$/m.exec(input.text.split(/\n---\s*\n/)[0] ?? '')?.[1]?.replace(/^"(.*)"$/, '$1') ?? '';
  return `${input.skill}: ${description}\n  Sections: ${sectionsOf(input.skill, input.text).map((x) => x.label.slice(input.skill.length + ' § '.length)).join('; ')}`;
};

/**
 * One hash of every synced skill's text: what Classify and Draft read, so an item parked on its last outcome runs again
 * once a skill it may draft on has changed (an install, or another machine's edit pulled).
 */
export const skillsTextSha = (root: string): string => shaOf(fs.readdirSync(root)
  .filter((d) => !d.startsWith('.') && fs.existsSync(path.join(root, d, 'SKILL.md')))
  .sort()
  .map((d) => `${d}\n${fs.readFileSync(path.join(root, d, 'SKILL.md'), 'utf8')}`)
  .join('\n'));

export interface ISkillFiles {
  /** Every synced skill's sections. */
  readonly sections: () => Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError>;
  readonly skillText: (skill: string) => Effect.fn.Return<SkillText, SkillFilesError>;
  /** Every synced skill's text. */
  readonly texts: () => Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesError>;
  /** The names of a skill's example files (`examples/*.md`), which name their topics. */
  readonly exampleNames: (skill: string) => Effect.fn.Return<ReadonlyArray<string>, SkillFilesError>;
  /** One example file's text. */
  readonly exampleText: (input: { readonly skill: string; readonly name: string }) => Effect.fn.Return<string, SkillFilesError>;
  /**
   * Installs a change to the synced skills: each edited skill's new text and each new skill, then the change's history
   * entry in the primary skill (the one its feedback is about, or the one a consolidation restructures), and its example
   * file and A/B case when it has them. skill-sync keeps the later of two edits to a file and drops the other, so an
   * install on a copy that has not pulled another machine's edit would overwrite that edit everywhere: it first waits for
   * this copy to pull each edited skill's latest synced edit. Each edited skill is written only while every one still has
   * the text its new text was built on (`onSha`), checked again just before the writes, which land together: otherwise it
   * fails with `SkillChangedError` and writes none of them. A new skill is written and put on the synced list
   * (`AddToSynced`) before them, so no rule moved into it is ever missing from the synced skills. Once they land, each
   * deleted skill's folder is removed (skill-sync deletes each file everywhere, and the server takes a skill with no file
   * left off the list it shows, its `history.md` first appended to the primary skill's) and each example file is written
   * or deleted. Installing the same change again, after a
   * `SkillChangedError`, adds no second history entry, example, case or skill.
   */
  readonly install: (input: {
    readonly primary: string;
    readonly edited: ReadonlyArray<{ readonly skill: string; readonly onSha: string; readonly newText: string }>;
    readonly created: ReadonlyArray<{ readonly skill: string; readonly text: string }>;
    readonly deleted: ReadonlyArray<{ readonly skill: string; readonly onSha: string }>;
    readonly examples: ReadonlyArray<ExampleChange>;
    readonly history: string;
    readonly example?: { readonly name: string; readonly text: string } | undefined;
    readonly evalCase?: { readonly file: string; readonly json: string } | undefined;
  }) => Effect.fn.Return<Installed, SkillFilesError | SkillChangedError>;
  /**
   * Waits until skill-sync's server lists the skill edited at or after `since` (unix ms), which means every machine pulls
   * the installed text, and checks the copy still holds `afterSha`; another machine's later edit that replaced it fails
   * with `SkillChangedError`. Gives the synced list's line for it.
   */
  readonly confirmSynced: (input: { readonly skill: string; readonly since: number; readonly afterSha: string }) => Effect.fn.Return<string, SkillFilesError | SkillChangedError>;
}

export class SkillFiles extends Context.Service<SkillFiles, ISkillFiles>()('SkillFiles') {}

const attempt = <A>(what: string, f: () => A) => Effect.try({ try: f, catch: (e) => new SkillFilesError({ reason: `${what}: ${e instanceof Error ? e.message : String(e)}` }) });

class SkillFolder implements ISkillFiles {
  private readonly root: string;
  private readonly syncedSkills: SyncedSkills;
  private readonly syncedNames: SyncedNames;
  private readonly addToSynced: AddToSynced;
  private readonly pullWait: PullWait;
  constructor(input: { readonly root: string; readonly syncedSkills: SyncedSkills; readonly syncedNames: SyncedNames; readonly addToSynced: AddToSynced; readonly pullWait: PullWait }) {
    this.root = input.root;
    this.syncedSkills = input.syncedSkills;
    this.syncedNames = input.syncedNames;
    this.addToSynced = input.addToSynced;
    this.pullWait = input.pullWait;
  }

  private *syncedEdit(skill: string): Effect.fn.Return<SyncedEdit | null, SkillFilesError> {
    const skills = yield* Effect.tryPromise({ try: this.syncedSkills, catch: (e) => new SkillFilesError({ reason: `the synced list could not be read: ${e instanceof Error ? e.message : String(e)}` }) });
    return syncedEditOf(skills, skill);
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError> {
    const out: SkillSection[] = [];
    for (const skill of yield* this.texts()) out.push(...sectionsOf(skill.skill, skill.text));
    return out;
  }

  *texts(): Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesError> {
    // Only the synced skills: a folder that also holds a workplace's own skills gave Jev 255 sections or more to choose
    // among, which it refuses (HTTP 422), so every Classify on that machine failed (2026-12-09).
    const synced = this.syncedNames();
    if (synced === null) return yield* Effect.fail(new SkillFilesError({ reason: 'the synced list is not known yet: the daemon has not heard it from the server' }));
    const skills = yield* attempt('the skills folder could not be listed', () =>
      fs.readdirSync(this.root).filter((d) => synced.has(d) && fs.existsSync(path.join(this.root, d, 'SKILL.md'))).sort());
    const out: SkillText[] = [];
    for (const skill of skills) out.push(yield* this.skillText(skill));
    return out;
  }

  *skillText(skill: string): Effect.fn.Return<SkillText, SkillFilesError> {
    const text = yield* attempt(`skill ${skill} could not be read`, () => fs.readFileSync(path.join(this.root, skill, 'SKILL.md'), 'utf8'));
    return { skill, text, sha: shaOf(text) };
  }

  *exampleNames(skill: string): Effect.fn.Return<ReadonlyArray<string>, SkillFilesError> {
    const dir = path.join(this.root, skill, 'examples');
    return yield* attempt(`skill ${skill}'s examples could not be listed`, () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : []));
  }

  *exampleText(input: { readonly skill: string; readonly name: string }): Effect.fn.Return<string, SkillFilesError> {
    return yield* attempt(`example ${input.skill}/examples/${input.name} could not be read`, () => fs.readFileSync(path.join(this.root, input.skill, 'examples', input.name), 'utf8'));
  }

  /** The skill's latest synced edit that this copy has not pulled yet, after waiting up to `pullWait` for the pull; none once pulled. */
  private *unpulledEdit(skill: string): Effect.fn.Return<SyncedEdit | null, SkillFilesError> {
    const dir = path.join(this.root, skill);
    for (let tries = 0; ; tries++) {
      const synced = yield* this.syncedEdit(skill);
      const pulled = yield* attempt(`skill ${skill}'s files could not be listed`, () => newestEdit(dir));
      // A pulled file takes the server's edit time, so a server edit later than every file here has not been pulled yet.
      if (synced === null || Math.floor(synced.at / 1000) <= Math.floor(pulled / 1000)) return null;
      if (tries >= this.pullWait.tries) return synced;
      yield* Effect.sleep(this.pullWait.interval);
    }
  }

  *install(input: Parameters<ISkillFiles['install']>[0]): Effect.fn.Return<Installed, SkillFilesError | SkillChangedError> {
    for (const e of [...input.edited, ...input.deleted]) {
      const unpulled = yield* this.unpulledEdit(e.skill);
      if (unpulled !== null) return yield* Effect.fail(new SkillFilesError({ reason: `skill ${e.skill} has a synced edit from ${unpulled.machine} at ${new Date(unpulled.at).toISOString()} that this copy has not pulled yet` }));
    }
    const changed = (skill: string) => new SkillChangedError({ skill, reason: `skill ${skill} changed while the change was being made on it` });
    const before = new Map<string, SkillText>();
    for (const e of [...input.edited, ...input.deleted]) {
      const now = yield* this.skillText(e.skill);
      if (now.sha !== e.onSha) return yield* Effect.fail(changed(e.skill));
      before.set(e.skill, now);
    }
    const dir = path.join(this.root, input.primary);
    const skillFile = (skill: string) => path.join(this.root, skill, 'SKILL.md');
    const historyFile = path.join(dir, 'history.md');
    const exampleFile = input.example === undefined ? null : path.join(dir, 'examples', input.example.name);
    const caseFile = input.evalCase === undefined ? null : path.join(this.root, 'agentic-collaboration', 'evals', 'cases', input.evalCase.file);
    /** A file this change writes may already hold what it writes, from an earlier try of the same install; any other content is not its own. */
    const holdsOther = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== text;
    yield* attempt('the change could not be written', () => {
      if (exampleFile !== null && holdsOther(exampleFile, input.example!.text)) throw new Error(`example ${input.example!.name} already exists`);
      if (caseFile !== null && holdsOther(caseFile, input.evalCase!.json)) throw new Error(`A/B case ${input.evalCase!.file} already exists`);
      for (const c of input.created) if (holdsOther(skillFile(c.skill), c.text) || (fs.existsSync(path.join(this.root, c.skill)) && !fs.existsSync(skillFile(c.skill)))) throw new Error(`skill ${c.skill} already exists`);
    });
    // A new skill first, and on the synced list, so a rule this change moves into it is synced before it leaves its old home.
    for (const c of input.created) {
      yield* attempt(`skill ${c.skill} could not be written`, () => { fs.mkdirSync(path.join(this.root, c.skill), { recursive: true }); fs.writeFileSync(skillFile(c.skill), c.text); });
      yield* Effect.tryPromise({ try: () => this.addToSynced(c.skill), catch: (e) => new SkillFilesError({ reason: `skill ${c.skill} could not be put on the synced list: ${e instanceof Error ? e.message : String(e)}` }) });
    }
    // Each written beside its skill, then all renamed over them, so no reader ever sees half a skill; every text is checked
    // once more right before the renames, so an edit that landed while the change was being made is never overwritten.
    const landed = yield* attempt('the change could not be written', () => {
      for (const e of input.edited) fs.writeFileSync(`${skillFile(e.skill)}.installing`, e.newText);
      const moved = [...input.edited, ...input.deleted].find((e) => shaOf(fs.readFileSync(skillFile(e.skill), 'utf8')) !== e.onSha);
      if (moved !== undefined) {
        for (const e of input.edited) fs.rmSync(`${skillFile(e.skill)}.installing`);
        return moved.skill;
      }
      for (const e of input.edited) fs.renameSync(`${skillFile(e.skill)}.installing`, skillFile(e.skill));
      return null;
    });
    if (landed !== null) return yield* Effect.fail(changed(landed));
    yield* attempt('the change could not be written', () => {
      const history = input.history.trim();
      // A skill with no history yet gets its first entry: reading it first failed every install on such a skill after its
      // new text had already landed, so the text changed while the run recorded no install (25 times, 2026-12-07 to 09).
      const recorded = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8') : '';
      if (!recorded.includes(history)) fs.appendFileSync(historyFile, `\n${history}\n`);
      // A deleted skill's history holds his words for its rules: it is kept, under the skill the change is recorded in.
      for (const d of input.deleted) {
        const theirs = path.join(this.root, d.skill, 'history.md');
        const heading = `## History of the deleted skill ${d.skill}`;
        if (fs.existsSync(theirs) && !fs.readFileSync(historyFile, 'utf8').includes(heading)) fs.appendFileSync(historyFile, `\n${heading}\n\n${fs.readFileSync(theirs, 'utf8').trim()}\n`);
      }
      if (exampleFile !== null) {
        fs.mkdirSync(path.dirname(exampleFile), { recursive: true });
        fs.writeFileSync(exampleFile, input.example!.text);
      }
      if (caseFile !== null) fs.writeFileSync(caseFile, input.evalCase!.json);
      for (const e of input.examples) {
        const file = path.join(this.root, e.skill, 'examples', e.name);
        if (e.text === null) fs.rmSync(file, { force: true });
        else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, e.text);
        }
      }
      for (const d of input.deleted) fs.rmSync(path.join(this.root, d.skill), { recursive: true, force: true });
    });
    return {
      skills: [
        ...input.edited.map((e) => ({ skill: e.skill, beforeSha: e.onSha, afterSha: shaOf(e.newText), wordsBefore: words(before.get(e.skill)!.text), wordsAfter: words(e.newText), created: false })),
        ...input.created.map((c) => ({ skill: c.skill, beforeSha: null, afterSha: shaOf(c.text), wordsBefore: 0, wordsAfter: words(c.text), created: true })),
        ...input.deleted.map((d) => ({ skill: d.skill, beforeSha: d.onSha, afterSha: null, wordsBefore: words(before.get(d.skill)!.text), wordsAfter: 0, created: false })),
      ],
      files: [
        ...input.edited.map((e) => skillFile(e.skill)), ...input.created.map((c) => skillFile(c.skill)), ...input.deleted.map((d) => path.join(this.root, d.skill)), historyFile,
        ...(exampleFile === null ? [] : [exampleFile]), ...(caseFile === null ? [] : [caseFile]), ...input.examples.map((e) => path.join(this.root, e.skill, 'examples', e.name)),
      ],
    };
  }

  *confirmSynced(input: { readonly skill: string; readonly since: number; readonly afterSha: string }): Effect.fn.Return<string, SkillFilesError | SkillChangedError> {
    for (let tries = 0; tries < 10; tries++) {
      const synced = yield* this.syncedEdit(input.skill);
      // The list shows seconds; an edit in the same second as the install counts.
      if (synced !== null && Math.floor(synced.at / 1000) >= Math.floor(input.since / 1000)) {
        const now = (yield* this.skillText(input.skill)).sha;
        if (now !== input.afterSha) return yield* Effect.fail(new SkillChangedError({ skill: input.skill, reason: `skill ${input.skill} no longer holds the installed text: an edit from ${synced.machine} replaced it` }));
        return synced.line;
      }
      yield* Effect.sleep('15 seconds');
    }
    return yield* Effect.fail(new SkillFilesError({ reason: `the synced list never showed ${input.skill} edited after the install at ${new Date(input.since).toISOString()}` }));
  }
}

/** The synced list as skill-sync's server holds it, read by the daemon this runs in. */
export type SyncedSkills = () => Promise<ReadonlyArray<ListedSkill>>;

/** A skill's last synced edit: when (unix ms) and on which machine, and the line naming it for an install's record. */
export interface SyncedEdit {
  readonly at: number;
  readonly machine: string;
  readonly line: string;
}

/** A skill's last synced edit in the synced list; none for a skill not on it or with no files yet. Pure. */
export const syncedEditOf = (skills: ReadonlyArray<ListedSkill>, skill: string): SyncedEdit | null => {
  const listed = skills.find((s) => s.name === skill);
  if (listed === undefined || listed.editedAt === null || listed.editedBy === null) return null;
  return { at: listed.editedAt, machine: listed.editedBy, line: `${skill}: ${listed.files} files, last edited ${new Date(listed.editedAt).toISOString()} on ${listed.editedBy}` };
};

/** The latest modification time (unix ms) of any file skill-sync copies in a folder: none under a name starting with a dot. */
const newestEdit = (dir: string): number => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && !path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).some((part) => part.startsWith('.')))
  .reduce((latest, e) => Math.max(latest, fs.statSync(path.join(e.parentPath, e.name)).mtimeMs), 0);

/** How long an install waits for this copy to pull a synced edit of the skill it has not pulled yet: `tries` more reads of the list, `interval` apart. */
export interface PullWait {
  readonly tries: number;
  readonly interval: Duration.Input;
}

/** Two minutes: an edit another machine pushes normally reaches this copy within seconds; one still missing after that is left to the item's next run. */
const PULL_WAIT: PullWait = { tries: 8, interval: '15 seconds' };

/** The names of the skills on the synced list as the daemon last heard it from the server; none before it has. */
export type SyncedNames = () => ReadonlySet<string> | null;

/** Puts a skill in this machine's skills folder on the synced list: skill-sync's own `add`, which checks its folder and frontmatter first. */
export type AddToSynced = (skill: string) => Promise<void>;

export const SkillFilesLive = (input: { readonly root: string; readonly syncedSkills: SyncedSkills; readonly syncedNames: SyncedNames; readonly addToSynced?: AddToSynced; readonly pullWait?: PullWait }) =>
  Layer.succeed(SkillFiles, new SkillFolder({
    root: input.root, syncedSkills: input.syncedSkills, syncedNames: input.syncedNames, pullWait: input.pullWait ?? PULL_WAIT,
    addToSynced: input.addToSynced ?? (async (skill) => { throw new Error(`this copy cannot add ${skill} to the synced list`); }),
  }));
