/**
 * THE SYNCED SKILLS AS THIS WORKFLOW READS AND CHANGES THEM: each skill's text and its sections, its example names, and
 * the one write that installs a change to any of them, a new skill included. skill-sync copies whatever is installed here
 * to every machine; this module reads skill-sync's synced list (`SyncedSkills`) before an install and after it, and puts a
 * skill a change creates on that list through skill-sync's own `add` (`AddToSynced`).
 */
import { Array as EffectArray, Context, Duration, Effect, Layer, Option } from 'effect';
import { refinement } from 'skill-sync-managed-runtime';
import type { ListedSkill } from '../../wire';
import fs from 'node:fs';
import path from 'node:path';

export const {
  applyChange, applyEdits, findLineBudget, sentencesRemovedBy, pointedSections, sectionsOf, sentencesRemoved,
  shaOf, words, SkillFilesError, SkillChangedError, findSyncedEdit,
} = refinement.skillText;
type SkillSection = refinement.skillText.SkillSection;
type SkillText = refinement.skillText.SkillText;
type Installed = refinement.skillText.Installed;
type SkillFilesError = refinement.skillText.SkillFilesError;
type SkillChangedError = refinement.skillText.SkillChangedError;
type SyncedEdit = refinement.skillText.SyncedEdit;
type ISkillFiles = refinement.skillText.RefinementFiles;

export const skillsTextSha = (root: string): string => refinement.skillText.skillsTextShaOf(fs.readdirSync(root)
  .filter((d) => !d.startsWith('.') && fs.existsSync(path.join(root, d, 'SKILL.md')))
  .map((skill) => ({ skill, text: fs.readFileSync(path.join(root, skill, 'SKILL.md'), 'utf8') })));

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

  private *syncedEdit(skill: string): Effect.fn.Return<Option.Option<SyncedEdit>, SkillFilesError> {
    const skills = yield* Effect.tryPromise({ try: this.syncedSkills, catch: (e) => new SkillFilesError({ reason: `the synced list could not be read: ${e instanceof Error ? e.message : String(e)}` }) });
    const listed = skills.map(({ name, files, editedAt, editedBy }) =>
      ({ name, files, maybeEdit: Option.all({ at: Option.fromNullOr(editedAt), by: Option.fromNullOr(editedBy) }) }));
    return findSyncedEdit(listed, skill);
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError> {
    const out: SkillSection[] = [];
    for (const skill of yield* this.texts()) out.push(...sectionsOf(skill.skill, skill.text));
    return out;
  }

  *texts(): Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesError> {
    // Only the synced skills: a folder that also holds a workplace's own skills gave Jev 255 sections or more to choose
    // among, which it refuses (HTTP 422), so every Classify on that machine failed (2026-12-09).
    const maybeSynced = Option.fromNullOr(this.syncedNames());
    if (Option.isNone(maybeSynced)) return yield* Effect.fail(new SkillFilesError({ reason: 'the synced list is not known yet: the daemon has not heard it from the server' }));
    const synced = maybeSynced.value;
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
  private *unpulledEdit(skill: string): Effect.fn.Return<Option.Option<SyncedEdit>, SkillFilesError> {
    const dir = path.join(this.root, skill);
    for (let tries = 0; ; tries++) {
      const maybeSynced = yield* this.syncedEdit(skill);
      const pulled = yield* attempt(`skill ${skill}'s files could not be listed`, () => newestEdit(dir));
      // A pulled file takes the server's edit time, so a server edit later than every file here has not been pulled yet.
      if (Option.isNone(maybeSynced) || Math.floor(maybeSynced.value.at / 1000) <= Math.floor(pulled / 1000)) return Option.none();
      if (tries >= this.pullWait.tries) return maybeSynced;
      yield* Effect.sleep(this.pullWait.interval);
    }
  }

  *install(input: Parameters<ISkillFiles['install']>[0]): Effect.fn.Return<Installed, SkillFilesError | SkillChangedError> {
    for (const e of [...input.edited, ...input.deleted]) {
      const maybeUnpulled = yield* this.unpulledEdit(e.skill);
      if (Option.isSome(maybeUnpulled)) {
        return yield* Effect.fail(new SkillFilesError({ reason: `skill ${e.skill} has a synced edit from ${maybeUnpulled.value.machine} at ${new Date(maybeUnpulled.value.at).toISOString()} that this copy has not pulled yet` }));
      }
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
    const maybeExampleFile = Option.map(input.maybeExample, (example) => ({
      file: path.join(dir, 'examples', example.name),
      name: example.name,
      text: example.text,
    }));
    const maybeCaseFile = Option.map(input.maybeEvalCase, (evalCase) => ({
      file: path.join(this.root, 'agentic-collaboration', 'evals', 'cases', evalCase.file),
      name: evalCase.file,
      json: evalCase.json,
    }));
    /** A file this change writes may already hold what it writes, from an earlier try of the same install; any other content is not its own. */
    const holdsOther = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== text;
    yield* attempt('the change could not be written', () => {
      if (Option.isSome(maybeExampleFile) && holdsOther(maybeExampleFile.value.file, maybeExampleFile.value.text)) {
        throw new Error(`example ${maybeExampleFile.value.name} already exists`);
      }
      if (Option.isSome(maybeCaseFile) && holdsOther(maybeCaseFile.value.file, maybeCaseFile.value.json)) {
        throw new Error(`A/B case ${maybeCaseFile.value.name} already exists`);
      }
      for (const c of input.created) if (holdsOther(skillFile(c.skill), c.text) || (fs.existsSync(path.join(this.root, c.skill)) && !fs.existsSync(skillFile(c.skill)))) throw new Error(`skill ${c.skill} already exists`);
    });
    // A new skill first, and on the synced list, so a rule this change moves into it is synced before it leaves its old home.
    for (const c of input.created) {
      yield* attempt(`skill ${c.skill} could not be written`, () => { fs.mkdirSync(path.join(this.root, c.skill), { recursive: true }); fs.writeFileSync(skillFile(c.skill), c.text); });
      yield* Effect.tryPromise({ try: () => this.addToSynced(c.skill), catch: (e) => new SkillFilesError({ reason: `skill ${c.skill} could not be put on the synced list: ${e instanceof Error ? e.message : String(e)}` }) });
    }
    // Each written beside its skill, then all renamed over them, so no reader ever sees half a skill; every text is checked
    // once more right before the renames, so an edit that landed while the change was being made is never overwritten.
    const maybeLanded = yield* attempt('the change could not be written', (): Option.Option<string> => {
      for (const e of input.edited) fs.writeFileSync(`${skillFile(e.skill)}.installing`, e.newText);
      const maybeMoved = EffectArray.findFirst([...input.edited, ...input.deleted], (e) => shaOf(fs.readFileSync(skillFile(e.skill), 'utf8')) !== e.onSha);
      if (Option.isSome(maybeMoved)) {
        for (const e of input.edited) fs.rmSync(`${skillFile(e.skill)}.installing`);
        return Option.some(maybeMoved.value.skill);
      }
      for (const e of input.edited) fs.renameSync(`${skillFile(e.skill)}.installing`, skillFile(e.skill));
      return Option.none();
    });
    if (Option.isSome(maybeLanded)) return yield* Effect.fail(changed(maybeLanded.value));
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
      if (Option.isSome(maybeExampleFile)) {
        fs.mkdirSync(path.dirname(maybeExampleFile.value.file), { recursive: true });
        fs.writeFileSync(maybeExampleFile.value.file, maybeExampleFile.value.text);
      }
      if (Option.isSome(maybeCaseFile)) fs.writeFileSync(maybeCaseFile.value.file, maybeCaseFile.value.json);
      for (const e of input.examples) {
        const file = path.join(this.root, e.skill, 'examples', e.name);
        if (Option.isNone(e.text)) fs.rmSync(file, { force: true });
        else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, e.text.value);
        }
      }
      for (const d of input.deleted) fs.rmSync(path.join(this.root, d.skill), { recursive: true, force: true });
    });
    const wordsBeforeOf = (skill: string) =>
      Option.match(Option.fromUndefinedOr(before.get(skill)), { onNone: () => 0, onSome: (entry) => words(entry.text) });
    return {
      skills: [
        ...input.edited.map((e) => ({ skill: e.skill, maybeBeforeSha: Option.some(e.onSha), maybeAfterSha: Option.some(shaOf(e.newText)), wordsBefore: wordsBeforeOf(e.skill), wordsAfter: words(e.newText), created: false })),
        ...input.created.map((c) => ({ skill: c.skill, maybeBeforeSha: Option.none(), maybeAfterSha: Option.some(shaOf(c.text)), wordsBefore: 0, wordsAfter: words(c.text), created: true })),
        ...input.deleted.map((d) => ({ skill: d.skill, maybeBeforeSha: Option.some(d.onSha), maybeAfterSha: Option.none(), wordsBefore: wordsBeforeOf(d.skill), wordsAfter: 0, created: false })),
      ],
      files: [
        ...input.edited.map((e) => skillFile(e.skill)), ...input.created.map((c) => skillFile(c.skill)), ...input.deleted.map((d) => path.join(this.root, d.skill)), historyFile,
        ...Option.match(maybeExampleFile, { onNone: () => [], onSome: ({ file }) => [file] }),
        ...Option.match(maybeCaseFile, { onNone: () => [], onSome: ({ file }) => [file] }),
        ...input.examples.map((e) => path.join(this.root, e.skill, 'examples', e.name)),
      ],
    };
  }

  *confirmSynced(input: { readonly skill: string; readonly since: number; readonly afterSha: string }): Effect.fn.Return<string, SkillFilesError | SkillChangedError> {
    for (let tries = 0; tries < 10; tries++) {
      const maybeSynced = yield* this.syncedEdit(input.skill);
      // The list shows seconds; an edit in the same second as the install counts.
      if (Option.isSome(maybeSynced) && Math.floor(maybeSynced.value.at / 1000) >= Math.floor(input.since / 1000)) {
        const now = (yield* this.skillText(input.skill)).sha;
        if (now !== input.afterSha) return yield* Effect.fail(new SkillChangedError({ skill: input.skill, reason: `skill ${input.skill} no longer holds the installed text: an edit from ${maybeSynced.value.machine} replaced it` }));
        return maybeSynced.value.line;
      }
      yield* Effect.sleep('15 seconds');
    }
    return yield* Effect.fail(new SkillFilesError({ reason: `the synced list never showed ${input.skill} edited after the install at ${new Date(input.since).toISOString()}` }));
  }
}

/** The synced list as skill-sync's server holds it, read by the daemon this runs in. */
export type SyncedSkills = () => Promise<ReadonlyArray<ListedSkill>>;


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
    root: input.root,
    syncedSkills: input.syncedSkills,
    syncedNames: input.syncedNames,
    pullWait: Option.getOrElse(Option.fromUndefinedOr(input.pullWait), () => PULL_WAIT),
    addToSynced: Option.getOrElse(Option.fromUndefinedOr(input.addToSynced), () => async (skill: string) => { throw new Error(`this copy cannot add ${skill} to the synced list`); }),
  }));
