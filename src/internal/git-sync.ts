import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Equal, Option } from "effect";
import { runCommand, type CommandResult } from "./agents/command";
import { hashBytes, isNeverUploaded, listLocalFiles, type State } from "./config";
import { checkFileTarget, emptyReport, type FileSync, type Report } from "./file-sync";
import { invalidPathReason } from "./path";
import { syncFailureCause } from "./sync-outage";
import { skillOf, type ListedSkill } from "./wire";

/**
 * File sync through the GitHub repository the service names (`GET /skills-repository`), with git. The repository's
 * top-level folders holding a `SKILL.md` are the synced skills, as the skill refinement workflow reads and writes them;
 * the service's file routes are not used, except for each folder's last sync through them, below.
 *
 * The daemon keeps one clone, outside every skills folder. Each sync of a folder:
 *
 * 0. The folder's first sync through this repository syncs it through the service one last time (`lastServiceSync`), so
 *    it holds the service's latest copy of every synced file, and starts a record of what it agreed with the repository
 *    from nothing (`State.repository`), keeping each synced path the service holds as deleted, with when. When the
 *    initial listing reports retirement, the folder brings only its own files and no service deletion records.
 * 1. Fetches, unless the clone already has the commit the service tracks and fetched less than `FETCH_INTERVAL_MS` ago,
 *    and puts the clone exactly on the default branch. A fetch that fails ends the sync there, so nothing is written.
 * 2. The synced list: the repository's skills, the skills the folder already synced (so a skill deleted there is deleted
 *    here), and, while the repository holds no skill at all, the service's list (`serviceList`), which seeds it.
 * 3. Finds this folder's edits since it last agreed with the repository: every synced file whose SHA-256 differs from
 *    what it agreed, and every agreed file that is gone (a deletion, counted as an edit made now). A folder that agreed
 *    nothing yet has every file as an edit, and one the repository holds identically settles as agreed; a file it lacks
 *    that the service held as deleted is a deletion made when the service recorded it.
 * 4. Settles each edit by the rule the service kept, the later edit wins: the edit is committed as this machine's, with
 *    the file's modification time as its author date. When the repository's last commit touching that file is as late or
 *    later, a second commit puts the repository's version back with that commit's author and date, so the earlier edit
 *    stays in history. Times compare to the second, git's precision; a tie keeps the repository's version.
 * 5. Pushes. A push refused because the repository moved starts again from step 1, up to `PUSH_ATTEMPTS` times.
 * 6. Writes the repository's synced files into the folder and deletes the ones it no longer has, skipping any file edited
 *    while this ran, which the next sync sends.
 * 7. Reports the head it fetched or pushed to the service when it differs from the head the service tracks, so the
 *    service tells every other daemon to fetch (`reportHead`).
 *
 * `NEVER_COMMITTED` is never listed, staged, committed, pushed, written or deleted here, whatever the repository holds.
 * Files the sync never uploads (`isNeverUploaded`: hidden names such as `.local/`, locks, `exclude`) are never committed
 * or written either. Git reaches GitHub over SSH through `sshCommand` (`jive org <organization> ssh`), so the daemon
 * creates and keeps no credential.
 */

/**
 * Files beside the skills on a machine that hold a credential. Git history is permanent and in every clone, so these
 * are left out of every listing, edit, stage, commit, push, write and deletion; a commit or push that would carry one is
 * refused. The skill refinement workflow keeps the same list (`CREDENTIAL_PATHS` in jive-agentic-workflow-skill-refinement).
 */
export const NEVER_COMMITTED: ReadonlySet<string> = new Set(["autonomous-skill-refinement/typesafe-api-key"]);

/** How many times one sync fetches and reapplies after a push refused because the repository moved. */
const PUSH_ATTEMPTS = 3;
/**
 * The longest a sync goes without fetching, so a commit no daemon reported (the workflow's, or one made on GitHub) arrives
 * within one 5-minute poll; shorter than the poll so every poll fetches.
 */
export const FETCH_INTERVAL_MS = 4 * 60_000;
/** Clone, fetch and push talk to GitHub; everything else is local. */
const NETWORK_TIMEOUT_MS = 120_000;
const LOCAL_TIMEOUT_MS = 30_000;

/** A GitHub repository as `<owner>/<name>`, as GitHub allows the two names. */
const REPOSITORY_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
/** A Jive organization's name. */
const ORGANIZATION_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A repository the service named, checked: the clone's path and the SSH command are built from these. */
export interface SkillsRepositoryAddress {
  readonly repository: string;
  readonly organization: string;
}

/** The address, when both names are what GitHub and Jive allow. Pure. */
export const checkedAddress = (input: SkillsRepositoryAddress): Option.Option<SkillsRepositoryAddress> =>
  REPOSITORY_NAME.test(input.repository) && ORGANIZATION_NAME.test(input.organization)
    ? Option.some({ repository: input.repository, organization: input.organization })
    : Option.none();

/** The repository's address over SSH. Pure. */
export const repositoryRemote = (address: SkillsRepositoryAddress): string => `git@github.com:${address.repository}.git`;

/** `core.sshCommand` for the `jive` program at `jive`: git runs it through the shell, so the path is quoted. Pure. */
export const sshCommandFor = (input: { readonly jive: string; readonly organization: string }): string =>
  `'${input.jive.replaceAll("'", `'\\''`)}' org ${input.organization} ssh`;

/** A git command that failed, with its one cause. */
export class GitFailed extends Error {}

/** Only failures talking to the remote can establish an outage for the other folders. */
export class RemoteGitFailed extends GitFailed {}

/** git's own lines around an SSH failure, which never say why: the line from the SSH command says that. */
const GIT_BOILERPLATE = [/^fatal: Could not read from remote repository\.?$/, /^Please make sure you have the correct access rights$/, /^and the repository exists\.?$/];

/** The one line that says why a git command failed: the first line that is not git's boilerplate, else the last. */
function causeOf(result: CommandResult): string {
  if (result.failure !== undefined) return result.failure;
  const lines = result.stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const cause = lines.find((line) => !GIT_BOILERPLATE.some((pattern) => pattern.test(line))) ?? lines.at(-1) ?? `exit ${result.status}`;
  return cause.slice(0, 300);
}

/** Why a push was refused, as `git push --porcelain` reports it: only a refusal because the branch moved is retried. */
const isRefusedBecauseMoved = (stdout: string): boolean => /^!\t[^\t]*\t\[rejected\]/m.test(stdout);

interface Author {
  readonly name: string;
  readonly email: string;
  /** Unix seconds. */
  readonly at: number;
}

/** An edit in this folder as it was when the sync started: its bytes, or null when the file was deleted here. */
interface LocalEdit {
  readonly bytes: Buffer | null;
  /** When it was edited, in milliseconds: its modification time, or for a deletion, when the sync noticed it. */
  readonly editedAt: number;
}

/** A rejected edit leaves both copies alone. Step 6 reports the nonregular entry. */
type Settled = "agreed" | "kept" | "lost" | "rejected";

/** This machine as a commit's author or committer. */
const machineAuthor = (machine: string, at: number): Author => ({ name: machine, email: `${machine}@skill-sync.invalid`, at });

/** The service's side of one cycle: the head it tracks, and how to tell it this daemon saw another. */
export interface TrackedHead {
  /** The head the service answered this cycle; none before any daemon reported one. */
  readonly maybeHead: Option.Option<string>;
  /** Reports `to`, having read `from`; answers the head the service holds after. */
  readonly report: (input: { readonly from: Option.Option<string>; readonly to: string }) => Promise<Option.Option<string>>;
}

/**
 * The daemon's clone of one skills repository, kept across cycles: it serializes every git command in the clone and
 * remembers when it last fetched. `fileSync` gives the `FileSync` for one cycle.
 */
export class GitSkillsRepository {
  // A sync and a `skill-sync list` can arrive together; git takes one at a time in one clone.
  private queue: Promise<unknown> = Promise.resolve();
  private configured = false;
  private lastFetchedAt = 0;

  constructor(private readonly input: {
    /** Where to clone from and push to: `repositoryRemote`, or in tests a local bare repository. */
    readonly remote: string;
    /** The clone's folder, outside every skills folder. */
    readonly clone: string;
    /** The name each folder's record of what it agreed is kept under (`State.repository`). */
    readonly name: string;
    readonly git: string;
    readonly sshCommand: string;
    readonly exclude: ReadonlyArray<string>;
    /** The machine's ID, which names this machine's commits. */
    readonly machineId: () => string;
    readonly now: () => number;
  }) {}

  /** The `FileSync` for one cycle, against the head the service tracks this cycle. */
  fileSync(cycle: {
    readonly tracked: TrackedHead;
    /** The folder's last sync through the service (`lastSyncThroughService`): answers each path the service holds as deleted, and when. */
    readonly lastServiceSync: (input: Parameters<FileSync["syncFolder"]>[0]) => Promise<ReadonlyMap<string, number>>;
  }): FileSync {
    let maybeServiceHead = cycle.tracked.maybeHead;
    let maybeOutage = Option.none<RemoteGitFailed>();
    /** Tells the service this daemon saw `head`, unless it tracks that already or a later one this clone knows of. */
    const reportHead = async (head: string): Promise<void> => {
      if (Option.isSome(maybeServiceHead) && maybeServiceHead.value === head) return;
      if (Option.isSome(maybeServiceHead) && await this.isAncestor({ ancestor: head, of: maybeServiceHead.value })) return;
      maybeServiceHead = await cycle.tracked.report({ from: maybeServiceHead, to: head });
    };
    return {
      syncFolder: (input) => this.exclusive(async () => {
        // Each folder still gets its own status, but only the next cycle tries the repository again.
        if (Option.isSome(maybeOutage)) throw maybeOutage.value;
        if (input.state.repository?.name !== this.input.name) {
          const deletedOnService = await cycle.lastServiceSync(input);
          input.state.repository = { name: this.input.name, known: {}, deletedOnService: Object.fromEntries(deletedOnService) };
        }
        try {
          return await this.syncFolder({ ...input, agreed: input.state.repository, maybeServiceHead, reportHead });
        } catch (cause) {
          if (cause instanceof RemoteGitFailed && syncFailureCause(cause.message).kind === "known") maybeOutage = Option.some(cause);
          throw cause;
        }
      }),
      listSkills: () => this.exclusive(async () => {
        await this.refresh({ maybeServiceHead, force: false });
        return await this.listedSkills();
      }),
      addSkill: ({ skill, folder }) => this.exclusive(async () => {
        await this.refresh({ maybeServiceHead, force: false });
        if (this.repositorySkills(await this.trackedFiles()).has(skill)) return { added: false };
        const pushed = await this.commitAndPush(async () => {
          const paths = this.localFiles(folder).filter((path) => skillOf(path) === skill);
          if (paths.length === 0) throw new GitFailed(`${folder} holds no file of ${skill} that can sync`);
          const lastEdits = await this.lastEdits();
          const tracked = new Set(await this.trackedFiles());
          for (const path of paths) {
            const result = await this.settle({ path, edit: this.readEdit(join(folder, path)), lastEdits, tracked });
            if (result === "rejected") throw new GitFailed(`Cannot add ${path}: the repository holds a nonregular entry there`);
          }
        }, maybeServiceHead);
        if (Option.isSome(pushed)) await reportHead(pushed.value);
        return { added: true };
      }),
    };
  }

  private exclusive<A>(work: () => Promise<A>): Promise<A> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private run(args: ReadonlyArray<string>, options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv; readonly inClone?: boolean } = {}): Promise<CommandResult> {
    mkdirSync(dirname(this.input.clone), { recursive: true });
    return runCommand({
      command: this.input.git,
      args: [...(options.inClone === false ? [] : ["-C", this.input.clone]), "-c", "core.quotePath=false", ...args],
      // No prompt can be answered, and a path is never a pattern.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", ...options.env },
      cwd: dirname(this.input.clone),
      timeoutMs: options.timeoutMs ?? LOCAL_TIMEOUT_MS,
    });
  }

  private async must(what: string, args: ReadonlyArray<string>, options: Parameters<GitSkillsRepository["run"]>[1] = {}): Promise<string> {
    const result = await this.run(args, options);
    if (result.status !== 0) {
      const Failure = what === "clone" || what === "fetch" ? RemoteGitFailed : GitFailed;
      throw new Failure(`git ${what} failed: ${causeOf(result)}`);
    }
    return result.stdout;
  }

  /** Clones once, and points the clone's SSH at `sshCommand` with unsigned commits, whatever the user's own git config says. */
  private async ensureClone(): Promise<void> {
    if (!existsSync(join(this.input.clone, ".git"))) {
      rmSync(this.input.clone, { recursive: true, force: true });
      await this.must("clone", ["clone", "--quiet", "--no-checkout", "--config", `core.sshCommand=${this.input.sshCommand}`, this.input.remote, this.input.clone],
        { timeoutMs: NETWORK_TIMEOUT_MS, inClone: false });
      this.configured = false;
      this.lastFetchedAt = this.input.now();
    }
    if (this.configured) return;
    await this.must("config", ["config", "core.sshCommand", this.input.sshCommand]);
    await this.must("config", ["config", "commit.gpgSign", "false"]);
    this.configured = true;
  }

  /** The commit the clone last fetched for the default branch; none before the repository has one. */
  private async fetchedHead(): Promise<Option.Option<string>> {
    const result = await this.run(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]);
    return result.status === 0 ? Option.some(result.stdout.trim()) : Option.none();
  }

  /** Step 1: fetches unless the clone already holds what the service tracks and fetched recently, and checks out the default branch. */
  private async refresh(input: { readonly maybeServiceHead: Option.Option<string>; readonly force: boolean }): Promise<string> {
    await this.ensureClone();
    const maybeFetched = await this.fetchedHead();
    const current = Option.isSome(input.maybeServiceHead) && Option.isSome(maybeFetched) && maybeFetched.value === input.maybeServiceHead.value
      && this.input.now() - this.lastFetchedAt < FETCH_INTERVAL_MS;
    if (input.force || !current) {
      await this.must("fetch", ["fetch", "--quiet", "--prune", "origin"], { timeoutMs: NETWORK_TIMEOUT_MS });
      this.lastFetchedAt = this.input.now();
    }
    const branch = await this.defaultBranch();
    await this.must("checkout", ["checkout", "--quiet", "--force", "-B", branch, `refs/remotes/origin/${branch}`]);
    // `-x`: a file the repository's `.gitignore` names is no different from any other here.
    await this.must("clean", ["clean", "--quiet", "--force", "-d", "-x"]);
    return branch;
  }

  /** The repository's default branch. A repository with no commits yet has none, and nothing syncs until it has. */
  private async defaultBranch(): Promise<string> {
    const read = () => this.run(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    let head = await read();
    if (head.status !== 0) {
      // Cloned while the repository was empty: ask GitHub which branch is the default now that it may have one.
      await this.run(["remote", "set-head", "origin", "--auto"], { timeoutMs: NETWORK_TIMEOUT_MS });
      head = await read();
    }
    if (head.status !== 0) throw new GitFailed(`${this.input.remote} has no commits yet, so there is nothing to sync from it`);
    return head.stdout.trim().replace(/^origin\//, "");
  }

  private async isAncestor(input: { readonly ancestor: string; readonly of: string }): Promise<boolean> {
    return (await this.run(["merge-base", "--is-ancestor", input.ancestor, input.of])).status === 0;
  }

  /** Every file the clone holds at HEAD. */
  private async trackedFiles(): Promise<ReadonlyArray<string>> {
    return (await this.must("ls-files", ["ls-files", "-z"])).split("\0").filter((name) => name !== "");
  }

  /** The repository's skills at HEAD: its top-level folders that hold a `SKILL.md`, as the workflow reads them. */
  private repositorySkills(paths: ReadonlyArray<string>): ReadonlySet<string> {
    return new Set(paths.filter((path) => path === `${skillOf(path)}/SKILL.md`).map(skillOf)
      .filter((skill) => !isNeverUploaded({ relativePath: skill, exclude: this.input.exclude })));
  }

  /** The files a folder holds that can sync: never `NEVER_COMMITTED`, and never what the sync never uploads (`listLocalFiles`). */
  private localFiles(folder: string): ReadonlyArray<string> {
    return listLocalFiles(folder, this.input.exclude).filter((path) => !NEVER_COMMITTED.has(path));
  }

  private readEdit(file: string): LocalEdit {
    return { bytes: readFileSync(file), editedAt: Math.floor(statSync(file).mtimeMs) };
  }

  /** The last commit that touched each path at HEAD, deletions included: its author and author date. One `git log`. */
  private async lastEdits(): Promise<ReadonlyMap<string, Author>> {
    const latest = new Map<string, Author>();
    let commit: Author | undefined;
    for (const line of (await this.must("log", ["log", "--no-renames", "--format=%x01%at%x00%an%x00%ae", "--name-only", "HEAD"])).split("\n")) {
      if (line.startsWith("\x01")) {
        const [at, name, email] = line.slice(1).split("\0");
        commit = { at: Number(at), name: name!, email: email! };
      } else if (line !== "" && commit !== undefined && !latest.has(line)) latest.set(line, commit);
    }
    return latest;
  }

  /** Stages `path` as it is in the clone and commits it alone. */
  private async commitPath(input: { readonly path: string; readonly author: Author; readonly message: string }): Promise<void> {
    // `--force`: a path the repository's `.gitignore` names is committed like any other synced file.
    await this.must("add", ["add", "--all", "--force", "--", input.path]);
    const staged = (await this.run(["diff", "--cached", "--quiet", "--", input.path])).status === 1;
    if (!staged) return;
    const committer = machineAuthor(this.input.machineId(), input.author.at);
    await this.must("commit", ["commit", "--quiet", "--no-verify", "--only", "-m", input.message, "--", input.path], {
      env: {
        GIT_AUTHOR_NAME: input.author.name, GIT_AUTHOR_EMAIL: input.author.email, GIT_AUTHOR_DATE: `@${input.author.at} +0000`,
        GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email,
      },
    });
  }

  /** Step 4: settles one edit in the clone. */
  private async settle(input: {
    readonly path: string;
    readonly edit: LocalEdit;
    readonly lastEdits: ReadonlyMap<string, Author>;
    readonly tracked: ReadonlySet<string>;
  }): Promise<Settled> {
    const { path, edit } = input;
    const file = join(this.input.clone, path);
    const maybePrevious = readCloneFile(file, input.tracked.has(path) ? "tracked" : "candidate");
    const maybeEdit = Option.fromNullOr(edit.bytes);
    if (Equal.equals(Option.map(maybePrevious, hashBytes), Option.map(maybeEdit, hashBytes))) return "agreed";
    const maybeRepositoryEdit = Option.fromUndefinedOr(input.lastEdits.get(path));
    const editedAt = Math.floor(edit.editedAt / 1000);
    // A newer link cannot be restored from bytes. Leave it and the local edit untouched, without staging either.
    if (Option.isNone(maybePrevious) && input.tracked.has(path) && (Option.isNone(maybeRepositoryEdit) || maybeRepositoryEdit.value.at >= editedAt)) {
      return "rejected";
    }
    const machine = this.input.machineId();
    writeOrRemove(file, maybeEdit);
    await this.commitPath({ path, author: machineAuthor(machine, editedAt), message: `${path}: ${Option.isNone(maybeEdit) ? "deleted" : "edited"} on ${machine}` });
    if (Option.isNone(maybeRepositoryEdit) || maybeRepositoryEdit.value.at < editedAt) return "kept";
    // The repository's version is the later edit: it stays, and this machine's is the commit before.
    const repositoryEdit = maybeRepositoryEdit.value;
    writeOrRemove(file, maybePrevious);
    await this.commitPath({ path, author: repositoryEdit, message: `${path}: kept ${repositoryEdit.name}'s later edit; ${machine}'s earlier one is the commit before` });
    return "lost";
  }

  /**
   * Steps 1, 4 and 5: runs `commit` on a fresh checkout of the default branch and pushes what it committed, starting
   * again when the push is refused because the repository moved. Answers the commit pushed; none when there was nothing to.
   */
  private async commitAndPush(commit: () => Promise<void>, maybeServiceHead: Option.Option<string> = Option.none()): Promise<Option.Option<string>> {
    for (let attempt = 1; ; attempt++) {
      const branch = await this.refresh({ maybeServiceHead, force: attempt > 1 });
      await commit();
      const outgoing = await this.must("log", ["log", "--no-renames", "--format=", "--name-only", `refs/remotes/origin/${branch}..HEAD`]);
      if (outgoing.trim() === "") return Option.none();
      const credential = outgoing.split("\n").find((path) => NEVER_COMMITTED.has(path));
      if (credential !== undefined) {
        await this.must("reset", ["reset", "--quiet", "--hard", `refs/remotes/origin/${branch}`]);
        throw new GitFailed(`refused to push ${credential}, which holds a credential`);
      }
      const push = await this.run(["push", "--porcelain", "origin", `HEAD:refs/heads/${branch}`], { timeoutMs: NETWORK_TIMEOUT_MS });
      if (push.status === 0) {
        await this.must("fetch", ["fetch", "--quiet", "origin"], { timeoutMs: NETWORK_TIMEOUT_MS });
        this.lastFetchedAt = this.input.now();
        return Option.some((await this.must("rev-parse", ["rev-parse", "HEAD"])).trim());
      }
      if (!isRefusedBecauseMoved(push.stdout)) throw new RemoteGitFailed(`git push failed: ${causeOf(push)}`);
      if (attempt === PUSH_ATTEMPTS) {
        throw new GitFailed(`git push was refused ${PUSH_ATTEMPTS} times because ${this.input.remote} kept moving; the next sync tries again`);
      }
    }
  }

  private async syncFolder(input: {
    readonly folder: string;
    readonly state: State;
    readonly serviceList: ReadonlySet<string>;
    readonly agreed: NonNullable<State["repository"]>;
    readonly maybeServiceHead: Option.Option<string>;
    readonly reportHead: (head: string) => Promise<void>;
  }): Promise<Report> {
    const { folder, agreed } = input;
    const report = emptyReport();
    mkdirSync(folder, { recursive: true });

    /** Each synced file's hash as this folder held it when the sync started. */
    let snapshot = new Map<string, string>();
    let skills: ReadonlySet<string> = new Set();
    const pushed: string[] = [];
    const maybePushed = await this.commitAndPush(async () => {
      // Step 2.
      const tracked = await this.trackedFiles();
      const inRepository = this.repositorySkills(tracked);
      skills = new Set([...inRepository, ...Object.keys(agreed.known).map(skillOf), ...(inRepository.size === 0 ? input.serviceList : [])]);
      for (const path of Object.keys(agreed.known)) {
        if (!skills.has(skillOf(path)) || isNeverUploaded({ relativePath: path, exclude: this.input.exclude })) delete agreed.known[path];
      }
      // Step 3.
      const edits = new Map<string, LocalEdit>();
      snapshot = new Map();
      for (const path of this.localFiles(folder).filter((path) => skills.has(skillOf(path)))) {
        const edit = this.readEdit(join(folder, path));
        const hash = hashBytes(edit.bytes!);
        snapshot.set(path, hash);
        if (agreed.known[path] !== hash) edits.set(path, edit);
      }
      // Detect a directory before staging its contents or treating a previously synced file as deleted.
      for (const path of new Set([...tracked, ...Object.keys(agreed.known)])) {
        if (snapshot.has(path) || !skills.has(skillOf(path)) || NEVER_COMMITTED.has(path) || invalidPathReason(path)
          || isNeverUploaded({ relativePath: path, exclude: this.input.exclude })) continue;
        checkFileTarget(folder, path);
        if (Object.hasOwn(agreed.known, path)) edits.set(path, { bytes: null, editedAt: this.input.now() });
      }
      // The folder's first sync: a synced file the service held as deleted and the folder lacks is a deletion made when
      // the service recorded it, not a file never there; the repository keeps it only when its own copy is later.
      for (const [path, deletedAt] of Object.entries(agreed.deletedOnService ?? {})) {
        if (snapshot.has(path) || edits.has(path) || !skills.has(skillOf(path)) || NEVER_COMMITTED.has(path)
          || isNeverUploaded({ relativePath: path, exclude: this.input.exclude })) continue;
        edits.set(path, { bytes: null, editedAt: deletedAt });
      }
      // Step 4.
      pushed.length = 0;
      const lastEdits = edits.size === 0 ? new Map<string, Author>() : await this.lastEdits();
      const indexed = new Set(tracked);
      for (const [path, edit] of [...edits].sort(([a], [b]) => a.localeCompare(b))) {
        if (await this.settle({ path, edit, lastEdits, tracked: indexed }) === "kept") pushed.push(edit.bytes === null ? `${path} (deleted)` : path);
      }
    }, input.maybeServiceHead);
    if (Option.isSome(maybePushed)) report.pushed.push(...pushed);

    // Step 6: the clone now holds exactly what the repository keeps. Its skill list is read again: a skill the folder seeded is in it now.
    const tracked = await this.trackedFiles();
    skills = new Set([...skills, ...this.repositorySkills(tracked)]);
    // Only the index establishes a deletion. A rejected tracked path still belongs to the repository.
    const inRepository = new Set(tracked);
    for (const path of tracked) {
      if (NEVER_COMMITTED.has(path) || !skills.has(skillOf(path)) || isNeverUploaded({ relativePath: path, exclude: this.input.exclude })) continue;
      const badPath = invalidPathReason(path);
      if (badPath !== undefined) {
        report.rejected.push(`${path} (${badPath})`);
        continue;
      }
      const maybeBytes = readCloneFile(join(this.input.clone, path), "tracked");
      if (Option.isNone(maybeBytes)) {
        report.rejected.push(`${path} (not a regular file)`);
        continue;
      }
      const bytes = maybeBytes.value;
      const target = hashBytes(bytes);
      const folderFile = join(folder, path);
      const current = hashOrNull(readFileOrNull(folderFile));
      if (current === target) {
        agreed.known[path] = target;
        continue;
      }
      // Edited here while this sync ran: the next sync sends it.
      if (current !== (snapshot.get(path) ?? null)) continue;
      writeOrRemove(folderFile, maybeBytes);
      agreed.known[path] = target;
      report.pulled.push(path);
    }
    for (const path of new Set([...Object.keys(agreed.known), ...snapshot.keys()])) {
      if (inRepository.has(path)) continue;
      const file = join(folder, path);
      const current = hashOrNull(readFileOrNull(file));
      if (current === null) {
        delete agreed.known[path];
        continue;
      }
      if (current !== (snapshot.get(path) ?? null)) continue;
      rmSync(file, { force: true });
      removeEmptyParents(folder, file);
      delete agreed.known[path];
      report.deletedLocally.push(path);
    }
    delete agreed.deletedOnService;
    // The synced list as of this sync, for the skill refinement workflow's install guard (`State.skills`).
    input.state.skills = [...new Set(Object.keys(agreed.known).map(skillOf))].sort();

    // Step 7, last: a service that cannot be told never keeps the folder from the repository's files.
    const maybeHead = Option.isSome(maybePushed) ? maybePushed : await this.fetchedHead();
    if (Option.isSome(maybeHead)) await input.reportHead(maybeHead.value);
    return report;
  }

  /** `skill-sync list`: the repository's skills at HEAD, with files, SKILL.md words and the latest edit by author date. */
  private async listedSkills(): Promise<ReadonlyArray<ListedSkill>> {
    const paths = (await this.trackedFiles()).filter((path) => !NEVER_COMMITTED.has(path));
    const lastEdits = await this.lastEdits();
    return [...this.repositorySkills(paths)].sort().map((name): ListedSkill => {
      const files = paths.filter((path) => skillOf(path) === name);
      const newest = files.map((path) => lastEdits.get(path)).filter((edit) => edit !== undefined)
        .reduce<Author | undefined>((a, b) => (a === undefined || b.at > a.at ? b : a), undefined);
      const maybeText = readCloneFile(join(this.input.clone, name, "SKILL.md"), "tracked");
      const words = Option.isNone(maybeText) ? null : maybeText.value.toString("utf-8").split(/\s+/).filter((word) => word !== "").length;
      return { name, files: files.length, words, editedAt: newest === undefined ? null : newest.at * 1000, editedBy: newest?.name ?? null };
    });
  }
}

const hashOrNull = (bytes: Uint8Array | null): string | null => (bytes === null ? null : hashBytes(bytes));

/**
 * Writes the supplied bytes to `file`, making its folders, or removes the file for a deletion. What was at `file` goes
 * first, so a symbolic link there is replaced, never written through.
 */
function writeOrRemove(file: string, maybeBytes: Option.Option<Uint8Array>): void {
  rmSync(file, { force: true });
  if (Option.isNone(maybeBytes)) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, maybeBytes.value);
}

/**
 * A file in the clone, only when it is a regular file: a symbolic link someone committed is never followed, so nothing
 * outside the clone is ever read as a skill file.
 */
function readCloneFile(file: string, source: "tracked" | "candidate"): Option.Option<Buffer> {
  // A new edit may have no previous version. A path Git just listed must be readable or the sync must retry.
  const maybeStat = source === "tracked" ? Option.some(lstatSync(file)) : Option.fromUndefinedOr(lstatSync(file, { throwIfNoEntry: false }));
  if (Option.isNone(maybeStat) || !maybeStat.value.isFile()) return Option.none();
  return Option.some(readFileSync(file));
}

function readFileOrNull(file: string): Buffer | null {
  try {
    return statSync(file).isFile() ? readFileSync(file) : null;
  } catch {
    return null;
  }
}

/** A deleted skill leaves no empty directory behind, which would still show up as a skill. */
function removeEmptyParents(folder: string, file: string): void {
  for (let dir = dirname(file); dir !== folder && dir.startsWith(folder); dir = dirname(dir)) {
    if (!existsSync(dir) || readdirSync(dir).length > 0) return;
    rmdirSync(dir);
  }
}
