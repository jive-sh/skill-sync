/**
 * THE SYNCED SKILLS AS THIS WORKFLOW READS AND CHANGES THEM: each skill's text and its sections, its example names, and
 * the one write that installs a change. skill-sync copies whatever is installed here to every machine; this module only
 * reads skill-sync's synced list (`SyncedSkills`), before an install and after it.
 */
import { Context, Data, Duration, Effect, Layer, Result } from 'effect';
import { readFrontmatter } from '../../skill-check';
import type { ListedSkill } from '../../wire';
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

/** What an install wrote, for its record. */
export interface Installed {
  readonly skill: string;
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly wordsBefore: number;
  readonly wordsAfter: number;
  readonly files: ReadonlyArray<string>;
}

export class SkillFilesError extends Data.TaggedError('SkillFilesError')<{ readonly reason: string }> {}

/**
 * The skill's text is no longer the text a change was built on: an edit made here, or pulled from another machine, landed
 * while the change was being written, or replaced it afterwards. The caller builds the change again on the new text.
 */
export class SkillChangedError extends Data.TaggedError('SkillChangedError')<{ readonly skill: string; readonly reason: string }> {}

export const shaOf = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex');
const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;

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

export const skillBody = (text: string): string => text.replace(/^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
export const skillWords = (text: string): number => words(skillBody(text));
export const wordBudgetOf = (text: string): number | undefined => {
  const budget = readFrontmatter(text)?.get('budget');
  if (budget === undefined) return undefined;
  return /^[1-9]\d*$/.test(budget) && Number.isSafeInteger(Number(budget)) ? Number(budget) : Number.NaN;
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
  const budget = wordBudgetOf(out) === undefined ? lineBudgetOf(out) : null;
  if (budget !== null && budget.lines > budget.cap) return Result.fail(`the skill would have ${budget.lines} lines, over its own cap of ${budget.cap}`);
  return Result.succeed(out);
};

/**
 * One hash of every synced skill's text: what Classify and Draft read, so an item parked on its last outcome runs again
 * once a skill it may draft on has changed (an install, or another machine's edit pulled).
 */
const skillFolders = (root: string): ReadonlyArray<string> => fs.readdirSync(root)
  .filter(d => !d.startsWith('.') && fs.existsSync(path.join(root, d, 'SKILL.md'))).sort();

export const skillSetSha = (skills: ReadonlyArray<Pick<SkillText, 'skill' | 'text'>>) =>
  shaOf(JSON.stringify(skills.map(({ skill, text }) => [skill, text])));

export const skillsTextSha = (root: string): string => skillSetSha(skillFolders(root)
  .map(skill => ({ skill, text: fs.readFileSync(path.join(root, skill, 'SKILL.md'), 'utf8') })));

export interface SkillWrite {
  readonly skill: string;
  readonly onSha: string;
  readonly newText: string;
}

export interface ISkillFiles {
  readonly skills: () => Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesError>;
  /** Every synced skill's sections. */
  readonly sections: () => Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError>;
  readonly skillText: (skill: string) => Effect.fn.Return<SkillText, SkillFilesError>;
  /** The names of a skill's example files (`examples/*.md`), which name their topics. */
  readonly exampleNames: (skill: string) => Effect.fn.Return<ReadonlyArray<string>, SkillFilesError>;
  /**
   * Installs a change: the skill's new text, then its history entry, its example file and its A/B case. skill-sync keeps
   * the later of two edits to a file and drops the other, so an install on a copy that has not pulled another machine's
   * edit would overwrite that edit everywhere: it first waits for this copy to pull the skill's latest synced edit. The
   * text is written only while the skill still has the text `newText` was built on (`onSha`), checked again just before
   * the write; otherwise it fails with `SkillChangedError` and writes nothing. Installing the same change again, after a
   * `SkillChangedError`, adds no second history entry, example or case.
   */
  readonly install: (input: {
    readonly skill: string;
    readonly onSha: string;
    readonly newText: string;
    readonly companionWrites?: ReadonlyArray<SkillWrite>;
    readonly checkedSkillSet?: string;
    readonly history: string;
    readonly example: { readonly name: string; readonly text: string };
    readonly evalCase: { readonly file: string; readonly json: string };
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
  constructor(private readonly root: string, private readonly syncedSkills: SyncedSkills, private readonly pullWait: PullWait) {}

  private *syncedEdit(skill: string): Effect.fn.Return<SyncedEdit | null, SkillFilesError> {
    const skills = yield* Effect.tryPromise({ try: this.syncedSkills, catch: (e) => new SkillFilesError({ reason: `the synced list could not be read: ${e instanceof Error ? e.message : String(e)}` }) });
    return syncedEditOf(skills, skill);
  }

  *skills(): Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesError> {
    const names = yield* attempt('the skills folder could not be listed', () => skillFolders(this.root));
    return yield* Effect.forEach(names, name => Effect.gen(() => this.skillText(name)));
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError> {
    return (yield* this.skills()).flatMap(skill => sectionsOf(skill.skill, skill.text));
  }

  *skillText(skill: string): Effect.fn.Return<SkillText, SkillFilesError> {
    const text = yield* attempt(`skill ${skill} could not be read`, () => fs.readFileSync(path.join(this.root, skill, 'SKILL.md'), 'utf8'));
    return { skill, text, sha: shaOf(text) };
  }

  *exampleNames(skill: string): Effect.fn.Return<ReadonlyArray<string>, SkillFilesError> {
    const dir = path.join(this.root, skill, 'examples');
    return yield* attempt(`skill ${skill}'s examples could not be listed`, () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : []));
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
    const writes = [input, ...(input.companionWrites ?? [])];
    const names = writes.map(write => write.skill);
    if (new Set(names).size !== writes.length || names.some(name => !/^[a-z0-9-]+$/.test(name))) {
      return yield* Effect.fail(new SkillFilesError({ reason: 'a change must name each skill once by its folder name' }));
    }
    const changed = () => new SkillChangedError({ skill: input.skill, reason: `a skill in the ${input.skill} change was edited while the change was being made` });
    const files = this;
    const originals = yield* Effect.forEach(writes, write => Effect.gen(function* () {
      const unpulled = yield* files.unpulledEdit(write.skill);
      if (unpulled !== null) return yield* Effect.fail(new SkillFilesError({ reason: `skill ${write.skill} has a synced edit from ${unpulled.machine} at ${new Date(unpulled.at).toISOString()} that this copy has not pulled yet` }));
      const original = yield* files.skillText(write.skill);
      if (original.sha !== write.onSha) return yield* Effect.fail(changed());
      return { ...write, original, file: path.join(files.root, write.skill, 'SKILL.md') };
    }));
    const before = originals[0]!.original;
    const dir = path.join(this.root, input.skill);
    const historyFile = path.join(dir, 'history.md');
    const exampleFile = path.join(dir, 'examples', input.example.name);
    const caseFile = path.join(this.root, 'agentic-collaboration', 'evals', 'cases', input.evalCase.file);
    /** A file this change writes may already hold what it writes, from an earlier try of the same install; any other content is not its own. */
    const holdsOther = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== text;
    yield* attempt('the change could not be written', () => {
      if (holdsOther(exampleFile, input.example.text)) throw new Error(`example ${input.example.name} already exists`);
      if (holdsOther(caseFile, input.evalCase.json)) throw new Error(`A/B case ${input.evalCase.file} already exists`);
    });
    // Prepare every replacement before changing any skill. Commit synchronously so this
    // daemon's watchers cannot sync an intermediate state while a write is being rolled back.
    const landed = yield* attempt('the change could not be written', () => {
      const previous = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      const history = input.history.trim();
      const oldHistory = fs.readFileSync(historyFile, 'utf8');
      const pending = [
        ...originals.map(write => ({ file: write.file, before: write.original.text, after: write.newText })),
        { file: historyFile, before: oldHistory, after: oldHistory.includes(history) ? oldHistory : `${oldHistory}\n${history}\n` },
        { file: exampleFile, before: previous(exampleFile), after: input.example.text },
        { file: caseFile, before: previous(caseFile), after: input.evalCase.json },
      ];
      const staged = pending.filter(write => write.before !== write.after).map(write => ({
        ...write,
        stage: path.join(path.dirname(write.file), `.${path.basename(write.file)}.installing-${process.pid}-${crypto.randomUUID()}`),
      }));
      const attempted: typeof staged[number][] = [];
      try {
        fs.mkdirSync(path.dirname(exampleFile), { recursive: true });
        for (const write of staged) fs.writeFileSync(write.stage, write.after, { flag: 'wx' });
        if (pending.some(write => previous(write.file) !== write.before)
          || (input.checkedSkillSet !== undefined && skillsTextSha(this.root) !== input.checkedSkillSet)) return false;
        for (const write of staged) {
          fs.renameSync(write.stage, write.file);
          attempted.push(write);
        }
        return true;
      } catch (error) {
        for (const write of attempted.reverse()) {
          if (previous(write.file) !== write.after) continue;
          if (write.before === null) fs.unlinkSync(write.file);
          else {
            fs.writeFileSync(write.stage, write.before, { flag: 'wx' });
            fs.renameSync(write.stage, write.file);
          }
        }
        throw error;
      } finally {
        for (const write of staged) fs.rmSync(write.stage, { force: true });
      }
    });
    if (!landed) return yield* Effect.fail(changed());
    return { skill: input.skill, beforeSha: before.sha, afterSha: shaOf(input.newText), wordsBefore: words(before.text), wordsAfter: words(input.newText), files: [...originals.map(write => write.file), historyFile, exampleFile, caseFile] };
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

export const SkillFilesLive = (input: { readonly root: string; readonly syncedSkills: SyncedSkills; readonly pullWait?: PullWait }) =>
  Layer.succeed(SkillFiles, new SkillFolder(input.root, input.syncedSkills, input.pullWait ?? PULL_WAIT));
