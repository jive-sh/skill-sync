import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import type { Config, State } from "./config";
import { ServiceBackoff } from "./service-backoff";
import { lastSyncThroughService } from "./sync";
import { LocalFileConflict, type FileSync, type Report } from "./file-sync";
import { SyncOutage } from "./sync-outage";
import { checkedAddress, FETCH_INTERVAL_MS, GitFailed, GitSkillsRepository, NEVER_COMMITTED, repositoryRemote, sshCommandFor } from "./git-sync";

/**
 * Simulated machines, each with a skills folder and its own clone, syncing through a local bare repository: plain git over
 * file paths, never GitHub and never Jive. `seed` is a clone standing in for every other writer, such as the skill
 * refinement workflow. `service` stands in for the skill-sync service: the head it tracks, and each folder's last sync
 * through it.
 */

const roots: string[] = [];
const servers: Array<{ stop: () => void }> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const server of servers.splice(0)) server.stop();
});

/**
 * A folder's last sync through the service as the daemon runs it (`lastSyncThroughService`), against a service in this
 * process whose every route answers `status`: 410 once its file routes are retired, 429 under its load.
 */
function lastSyncThroughServiceAnswering(status: number): Parameters<GitSkillsRepository["fileSync"]>[0]["lastServiceSync"] {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: `answered ${status}` }, { status }) });
  servers.push(server);
  const config: Config = { endpoint: `http://127.0.0.1:${server.port}`, exclude: ["synced"], token: "session-token", machineKey: "machine-key", serviceBackoff: new ServiceBackoff() };
  return ({ folder, state, serviceList }) => lastSyncThroughService(config, folder, state, serviceList);
}

const CREDENTIAL = [...NEVER_COMMITTED][0]!;

/** Git as the tests run it: a fixed identity, and no signing whatever the user's own config says. */
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "seed", GIT_AUTHOR_EMAIL: "seed@skill-sync.invalid", GIT_COMMITTER_NAME: "seed", GIT_COMMITTER_EMAIL: "seed@skill-sync.invalid" };
function git(input: { readonly cwd: string; readonly args: ReadonlyArray<string>; readonly author?: { readonly name: string; readonly at: number } }): string {
  const result = Bun.spawnSync(["git", "-C", input.cwd, "-c", "commit.gpgSign=false", ...input.args], {
    env: input.author === undefined ? gitEnv : { ...gitEnv, GIT_AUTHOR_NAME: input.author.name, GIT_AUTHOR_DATE: `@${input.author.at} +0000` },
  });
  if (result.exitCode !== 0) throw new Error(`git ${input.args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/** Each test runs git dozens of times, in processes of its own. */
const GIT_TEST_MS = 30_000;

/** Unix seconds, a fixed distance in the past, so every test controls which edit is later. */
const T0 = Math.floor(Date.now() / 1000) - 10_000;

const hash = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

function world() {
  const root = mkdtempSync(join(tmpdir(), "git-sync-"));
  roots.push(root);
  const remote = join(root, "skills.git");
  mkdirSync(remote);
  git({ cwd: remote, args: ["init", "--quiet", "--bare", "--initial-branch=main"] });
  const seed = join(root, "seed");
  git({ cwd: root, args: ["clone", "--quiet", remote, seed] });
  /** Commits `files` (null deletes) as another writer at `at`, and pushes. */
  const commit = (files: Record<string, string | null>, at: number, author = "seed") => {
    git({ cwd: seed, args: ["pull", "--quiet", "--ff-only", "origin", "main"] });
    for (const [path, text] of Object.entries(files)) {
      if (text === null) rmSync(join(seed, path), { force: true });
      else {
        mkdirSync(join(seed, path, ".."), { recursive: true });
        writeFileSync(join(seed, path), text);
      }
    }
    git({ cwd: seed, args: ["add", "--all", "--force"] });
    git({ cwd: seed, args: ["commit", "--quiet", "-m", "seed"], author: { name: author, at } });
    git({ cwd: seed, args: ["push", "--quiet", "origin", "HEAD:main"] });
  };
  // The repository as GitHub creates it: a README and nothing else.
  writeFileSync(join(seed, "README.md"), "skills\n");
  git({ cwd: seed, args: ["add", "--all"] });
  git({ cwd: seed, args: ["commit", "--quiet", "-m", "Initial commit"], author: { name: "seed", at: T0 } });
  git({ cwd: seed, args: ["push", "--quiet", "origin", "HEAD:main"] });

  /** The skill-sync service: the head it tracks, every report it took, and each folder's last sync through it. */
  const service = {
    head: Option.none<string>(), reports: [] as { from: Option.Option<string>; to: string }[], lastSyncs: [] as string[], refuseLastSync: false,
    /** What the service holds as deleted, with when (milliseconds), as a folder's last sync through it answers. */
    deleted: new Map<string, number>(),
  };
  const now = { ms: (T0 + 9_000) * 1000 };

  const machine = (name: string, options: {
    readonly serviceList?: ReadonlyArray<string>; readonly beforeCommit?: () => void; readonly remote?: string; readonly sshCommand?: string;
    /** The folder's last sync through the service, in place of `service`'s stand-in. */
    readonly lastServiceSync?: Parameters<GitSkillsRepository["fileSync"]>[0]["lastServiceSync"];
  } = {}) => {
    const folder = join(root, name, "skills");
    const clone = join(root, name, "clone");
    const state: State = { cursor: 0, known: {} };
    const serviceList = new Set(options.serviceList ?? ["demo", "autonomous-skill-refinement"]);
    let hooked = false;
    const repository = new GitSkillsRepository({
      remote: options.remote ?? remote, clone, name: "owner/skills", git: "git", sshCommand: options.sshCommand ?? "false", exclude: ["synced"],
      // Called as this machine commits: the one point between its fetch and its push.
      machineId: () => {
        if (!hooked && options.beforeCommit !== undefined) {
          hooked = true;
          options.beforeCommit();
        }
        return name;
      },
      now: () => now.ms,
    });
    /** The `FileSync` the daemon makes for one cycle. */
    const cycle = (): FileSync => repository.fileSync({
      tracked: {
        maybeHead: service.head,
        report: async ({ from, to }) => {
          service.reports.push({ from, to });
          if (Option.getOrNull(from) === Option.getOrNull(service.head)) service.head = Option.some(to);
          return service.head;
        },
      },
      lastServiceSync: options.lastServiceSync ?? (async (input) => {
        if (service.refuseLastSync) throw new Error("GET /files?since=0: HTTP 429");
        service.lastSyncs.push(`${name}:${input.folder}`);
        return service.deleted;
      }),
    });
    return {
      folder, clone, state, serviceList, repository, cycle,
      run: () => cycle().syncFolder({ folder, state, serviceList }),
      read: (path: string) => (existsSync(join(folder, path)) ? readFileSync(join(folder, path), "utf-8") : null),
      /** Writes a hand edit made at `at` (unix seconds). */
      edit: (path: string, text: string, at: number) => {
        mkdirSync(join(folder, path, ".."), { recursive: true });
        writeFileSync(join(folder, path), text);
        utimesSync(join(folder, path), at, at);
      },
    };
  };

  /** What the repository's `main` holds at `path`, or null. */
  const remoteFile = (path: string): string | null => {
    const result = Bun.spawnSync(["git", "-C", remote, "show", `main:${path}`]);
    return result.exitCode === 0 ? result.stdout.toString() : null;
  };
  /** Every version of `path` in the repository's history, newest first. */
  const history = (path: string): string[] =>
    git({ cwd: remote, args: ["log", "--format=%H", "main", "--", path] }).split("\n").filter((line) => line !== "")
      .map((sha) => Bun.spawnSync(["git", "-C", remote, "show", `${sha}:${path}`]).stdout.toString());
  /** Every path any commit on any ref ever touched. */
  const everTouched = (): string[] => git({ cwd: remote, args: ["log", "--all", "--format=", "--name-only"] }).split("\n").filter((line) => line !== "");
  const head = (): string => git({ cwd: remote, args: ["rev-parse", "main"] }).trim();
  return { root, remote, seed, commit, machine, remoteFile, history, everTouched, head, service, now };
}

const nothing: Report = { pulled: [], pushed: [], deletedLocally: [], rejected: [] };

test("seeding: the first folder to sync through a repository with no skill syncs through the service once, then commits every skill on the service's list", async () => {
  const w = world();
  const a = w.machine("alpha");
  a.edit("demo/SKILL.md", "demo v1\n", T0 + 10);
  a.edit("demo/examples/a.md", "a\n", T0 + 20);
  a.edit("mine/SKILL.md", "not on the service's list\n", T0 + 30);
  const report = await a.run();
  expect(w.service.lastSyncs).toEqual([`alpha:${a.folder}`]);
  expect(report.pushed.sort()).toEqual(["demo/SKILL.md", "demo/examples/a.md"]);
  expect(w.remoteFile("demo/SKILL.md")).toBe("demo v1\n");
  expect(w.remoteFile("mine/SKILL.md")).toBeNull();
  // Each file is committed as this machine's, at its edit time, so later edits elsewhere compare against it.
  expect(git({ cwd: w.remote, args: ["log", "-1", "--format=%an %at", "main", "--", "demo/examples/a.md"] }).trim()).toBe(`alpha ${T0 + 20}`);
  expect(a.state.repository).toEqual({ name: "owner/skills", known: { "demo/SKILL.md": hash("demo v1\n"), "demo/examples/a.md": hash("a\n") } });
  expect(a.state.skills).toEqual(["demo"]);
  // The service is told the head the push made, so it tells every other daemon.
  expect(w.service.reports).toEqual([{ from: Option.none(), to: w.head() }]);
  // Nothing new: nothing changes, the service is not synced through again and not told again.
  expect(await a.run()).toEqual(nothing);
  expect(w.service.lastSyncs).toHaveLength(1);
  expect(w.service.reports).toHaveLength(1);
}, GIT_TEST_MS);

test("a folder that agreed nothing with the repository loses nothing: what it agreed with the service never reads as deleted there", async () => {
  const w = world();
  const a = w.machine("alpha");
  a.edit("demo/SKILL.md", "demo v1\n", T0 + 10);
  // The folder's record of what it agreed with the service: without the repository's own record, these would read as
  // deleted from the empty repository and be deleted here.
  a.state.known = { "demo/SKILL.md": hash("demo v1\n") };
  a.state.cursor = 42;
  await a.run();
  expect(a.read("demo/SKILL.md")).toBe("demo v1\n");
  expect(w.remoteFile("demo/SKILL.md")).toBe("demo v1\n");
  expect(a.state.known).toEqual({ "demo/SKILL.md": hash("demo v1\n") });
}, GIT_TEST_MS);

test("a file deleted through the service while machines moved over is deleted from the repository, unless the repository's copy is later", async () => {
  const w = world();
  const a = w.machine("alpha");
  a.edit("demo/SKILL.md", "demo\n", T0 + 10);
  a.edit("demo/deleted.md", "deleted on an old machine after alpha moved\n", T0 + 10);
  a.edit("demo/kept.md", "deleted on an old machine, then edited in the repository\n", T0 + 10);
  await a.run();
  // An old machine deletes both through the service; then a commit in the repository edits one of them again.
  w.service.deleted.set("demo/deleted.md", (T0 + 100) * 1000);
  w.service.deleted.set("demo/kept.md", (T0 + 100) * 1000);
  w.service.deleted.set("demo/never-in-the-repository.md", (T0 + 100) * 1000);
  w.commit({ "demo/kept.md": "edited in the repository after the deletion\n" }, T0 + 200, "workflow");
  // That machine upgrades: its last sync through the service applied both deletions to its folder.
  const b = w.machine("bravo");
  b.edit("demo/SKILL.md", "demo\n", T0 + 10);
  const report = await b.run();
  expect(report.pushed).toEqual(["demo/deleted.md (deleted)"]);
  expect(w.remoteFile("demo/deleted.md")).toBeNull();
  expect(b.read("demo/kept.md")).toBe("edited in the repository after the deletion\n");
  expect(b.state.repository?.deletedOnService).toBeUndefined();
  // A deletion is settled once: the next sync does not delete the file again after someone brings it back.
  w.commit({ "demo/deleted.md": "brought back\n" }, T0 + 300, "workflow");
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await b.run()).pulled).toEqual(["demo/deleted.md"]);
  // A machine that never saw the files deletes them too.
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await a.run()).deletedLocally).toEqual([]);
  expect(a.read("demo/deleted.md")).toBe("brought back\n");
}, GIT_TEST_MS);

test("a second machine moving over merges with the seeded repository: identical files agree, the later edit wins, its own new files are added", async () => {
  const w = world();
  const a = w.machine("alpha");
  a.edit("demo/SKILL.md", "same\n", T0 + 10);
  a.edit("demo/older.md", "alpha's later\n", T0 + 50);
  a.edit("demo/newer.md", "alpha's earlier\n", T0 + 10);
  await a.run();
  const b = w.machine("bravo");
  b.edit("demo/SKILL.md", "same\n", T0 + 99);
  b.edit("demo/older.md", "bravo's earlier\n", T0 + 20);
  b.edit("demo/newer.md", "bravo's later\n", T0 + 60);
  b.edit("demo/only-bravo.md", "bravo's own\n", T0 + 70);
  const report = await b.run();
  expect(report.pushed.sort()).toEqual(["demo/newer.md", "demo/only-bravo.md"]);
  expect(report.pulled).toEqual(["demo/older.md"]);
  expect(b.read("demo/older.md")).toBe("alpha's later\n");
  expect(w.remoteFile("demo/newer.md")).toBe("bravo's later\n");
  expect(w.remoteFile("demo/only-bravo.md")).toBe("bravo's own\n");
  // The identical file made no commit of bravo's.
  expect(git({ cwd: w.remote, args: ["log", "--format=%an", "main", "--", "demo/SKILL.md"] }).trim()).toBe("alpha");
  expect((await a.run()).pulled.sort()).toEqual(["demo/newer.md", "demo/only-bravo.md"]);
}, GIT_TEST_MS);

test("once seeded, the repository is the synced list: a skill the workflow adds there arrives, and the service's list no longer matters", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n", "README.md": "skills\n", "notes/readme.md": "no SKILL.md, so no skill\n" }, T0 + 10);
  const a = w.machine("alpha", { serviceList: ["demo", "stale-on-the-service"] });
  a.edit("stale-on-the-service/SKILL.md", "local\n", T0 + 20);
  await a.run();
  expect(a.read("demo/SKILL.md")).toBe("demo\n");
  expect(w.remoteFile("stale-on-the-service/SKILL.md")).toBeNull();
  expect(a.read("notes/readme.md")).toBeNull();
  w.commit({ "created-by-workflow/SKILL.md": "new\n" }, T0 + 30, "workflow");
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await a.run()).pulled).toEqual(["created-by-workflow/SKILL.md"]);
  expect(a.state.skills).toEqual(["created-by-workflow", "demo"]);
}, GIT_TEST_MS);

test("a skill deleted in the repository is deleted here, and one never synced is left alone", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n", "gone/SKILL.md": "gone\n", "gone/a.md": "a\n" }, T0 + 10);
  const a = w.machine("alpha");
  a.edit("mine/SKILL.md", "local only\n", T0 + 50);
  await a.run();
  expect(a.read("gone/a.md")).toBe("a\n");
  w.commit({ "gone/SKILL.md": null, "gone/a.md": null }, T0 + 60, "workflow");
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await a.run()).deletedLocally.sort()).toEqual(["gone/SKILL.md", "gone/a.md"]);
  expect(existsSync(join(a.folder, "gone"))).toBe(false);
  expect(a.read("mine/SKILL.md")).toBe("local only\n");
  expect(w.remoteFile("mine/SKILL.md")).toBeNull();
  expect(a.state.skills).toEqual(["demo"]);
}, GIT_TEST_MS);

test("a hand edit is committed as this machine's at its edit time, pushed, and reaches the other machine; a deletion too", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo v1\n" }, T0 + 10);
  const a = w.machine("alpha");
  const b = w.machine("bravo");
  await a.run();
  await b.run();
  a.edit("demo/SKILL.md", "alpha's edit\n", T0 + 100);
  a.edit("demo/new.md", "new\n", T0 + 101);
  expect((await a.run()).pushed.sort()).toEqual(["demo/SKILL.md", "demo/new.md"]);
  expect(git({ cwd: w.remote, args: ["log", "-1", "--format=%an %at", "main", "--", "demo/SKILL.md"] }).trim()).toBe(`alpha ${T0 + 100}`);
  // bravo learns of it from the head the service tracks, without waiting for its next fetch interval.
  expect((await b.run()).pulled.sort()).toEqual(["demo/SKILL.md", "demo/new.md"]);
  expect(b.read("demo/SKILL.md")).toBe("alpha's edit\n");

  rmSync(join(b.folder, "demo/new.md"));
  expect((await b.run()).pushed).toEqual(["demo/new.md (deleted)"]);
  expect(w.remoteFile("demo/new.md")).toBeNull();
  expect((await a.run()).deletedLocally).toEqual(["demo/new.md"]);
}, GIT_TEST_MS);

test("the same file changed on both sides: the later edit wins everywhere, the earlier one stays in history, and a tie keeps the repository's", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "v1\n" }, T0 + 10);
  const a = w.machine("alpha");
  await a.run();

  w.commit({ "demo/SKILL.md": "bravo's later edit\n" }, T0 + 300, "bravo");
  a.edit("demo/SKILL.md", "alpha's earlier edit\n", T0 + 200);
  w.now.ms += FETCH_INTERVAL_MS;
  const lost = await a.run();
  expect(lost.pushed).toEqual([]);
  expect(lost.pulled).toEqual(["demo/SKILL.md"]);
  expect(a.read("demo/SKILL.md")).toBe("bravo's later edit\n");
  expect(w.history("demo/SKILL.md")).toEqual(["bravo's later edit\n", "alpha's earlier edit\n", "bravo's later edit\n", "v1\n"]);
  // The kept version is still recorded as bravo's, at bravo's time, so the next comparison uses it.
  expect(git({ cwd: w.remote, args: ["log", "-1", "--format=%an %at", "main", "--", "demo/SKILL.md"] }).trim()).toBe(`bravo ${T0 + 300}`);

  w.commit({ "demo/SKILL.md": "bravo's earlier edit\n" }, T0 + 400, "bravo");
  a.edit("demo/SKILL.md", "alpha's later edit\n", T0 + 500);
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await a.run()).pushed).toEqual(["demo/SKILL.md"]);
  expect(w.remoteFile("demo/SKILL.md")).toBe("alpha's later edit\n");
  expect(w.history("demo/SKILL.md")[1]).toBe("bravo's earlier edit\n");

  w.commit({ "demo/SKILL.md": "bravo at the same second\n" }, T0 + 600, "bravo");
  a.edit("demo/SKILL.md", "alpha at the same second\n", T0 + 600);
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await a.run()).pushed).toEqual([]);
  expect(a.read("demo/SKILL.md")).toBe("bravo at the same second\n");
}, GIT_TEST_MS);

test("a push refused because the repository moved is fetched and reapplied, keeping both edits", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo v1\n", "demo/other.md": "other v1\n" }, T0 + 10);
  const a = w.machine("alpha", { beforeCommit: () => w.commit({ "demo/other.md": "other v2\n" }, T0 + 200) });
  a.edit("demo/SKILL.md", "demo v1\n", T0 + 10);
  a.edit("demo/other.md", "other v1\n", T0 + 10);
  a.state.repository = { name: "owner/skills", known: { "demo/SKILL.md": hash("demo v1\n"), "demo/other.md": hash("other v1\n") } };
  a.edit("demo/SKILL.md", "alpha's edit\n", T0 + 100);
  const report = await a.run();
  expect(report.pushed).toEqual(["demo/SKILL.md"]);
  expect(report.pulled).toEqual(["demo/other.md"]);
  expect(w.remoteFile("demo/SKILL.md")).toBe("alpha's edit\n");
  expect(w.remoteFile("demo/other.md")).toBe("other v2\n");
  expect(a.read("demo/other.md")).toBe("other v2\n");
}, GIT_TEST_MS);

test("fetching: not while the clone holds the head the service tracks and fetched recently; again once the service tracks another or the interval passed", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "v1\n" }, T0 + 10);
  const a = w.machine("alpha");
  await a.run();
  // A commit nobody reported: the service still tracks the head alpha fetched.
  w.commit({ "demo/SKILL.md": "v2\n" }, T0 + 20, "workflow");
  expect(await a.run()).toEqual(nothing);
  expect(a.read("demo/SKILL.md")).toBe("v1\n");
  // The fetch interval passes, as at the 5-minute poll: alpha fetches, pulls, and tells the service.
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await a.run()).pulled).toEqual(["demo/SKILL.md"]);
  expect(Option.getOrNull(w.service.head)).toBe(w.head());
  // Another machine's report moves the head the service tracks: the next sync fetches at once.
  w.commit({ "demo/SKILL.md": "v3\n" }, T0 + 30, "bravo");
  w.service.head = Option.some(w.head());
  expect((await a.run()).pulled).toEqual(["demo/SKILL.md"]);
}, GIT_TEST_MS);

test("a daemon that knows the service tracks a later commit than it fetched never reports its older one", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "v1\n" }, T0 + 10);
  // A copy of the repository that lags behind it, as a GitHub replica can for a moment.
  const lagging = join(w.root, "lagging.git");
  git({ cwd: w.root, args: ["clone", "--quiet", "--bare", w.remote, lagging] });
  const older = w.head();
  w.commit({ "demo/SKILL.md": "v2\n" }, T0 + 20, "bravo");
  const newer = w.head();
  const a = w.machine("alpha", { remote: lagging });
  await a.run();
  // The clone holds the later commit too, so it can tell its own head is behind the one the service tracks.
  git({ cwd: a.clone, args: ["fetch", "--quiet", w.remote, `main:refs/tags/later`] });
  w.service.head = Option.some(newer);
  w.service.reports.length = 0;
  w.now.ms += FETCH_INTERVAL_MS;
  await a.run();
  expect(w.service.reports.filter((report) => report.to === older)).toEqual([]);
  expect(Option.getOrNull(w.service.head)).toBe(newer);
}, GIT_TEST_MS);

test("the credential file is never listed, committed, pushed, written over or deleted, whatever the repository or the folder holds", async () => {
  const w = world();
  // Another writer put a file at the credential's path: it is never written over this machine's own.
  w.commit({ "autonomous-skill-refinement/SKILL.md": "asr\n", "demo/SKILL.md": "demo v0\n", [CREDENTIAL]: "from the repository\n" }, T0 + 10);
  const a = w.machine("alpha");
  a.edit(CREDENTIAL, "a stand-in value for the test\n", T0 + 50);
  a.edit("autonomous-skill-refinement/.local/queue.db", "database\n", T0 + 50);
  a.edit("demo/SKILL.md.lock/x", "lock\n", T0 + 50);
  a.edit("synced/SKILL.md", "claude's own\n", T0 + 50);
  a.edit("demo/SKILL.md", "demo\n", T0 + 50);
  const report = await a.run();
  expect(report.pushed).toEqual(["demo/SKILL.md"]);
  expect(report.pulled).toEqual(["autonomous-skill-refinement/SKILL.md"]);
  expect(a.read(CREDENTIAL)).toBe("a stand-in value for the test\n");
  expect(a.state.repository?.known[CREDENTIAL]).toBeUndefined();
  // Only the other writer's commit ever touched it; none of this machine's did, and nothing hidden or locked was committed.
  expect(git({ cwd: w.remote, args: ["log", "--all", "--format=%an", "--", CREDENTIAL] }).trim()).toBe("seed");
  for (const path of ["autonomous-skill-refinement/.local/queue.db", "demo/SKILL.md.lock/x", "synced/SKILL.md"]) expect(w.everTouched()).not.toContain(path);

  // Deleting the repository's copy is not this machine's to do either; and the repository deleting it never deletes this one.
  rmSync(join(a.folder, CREDENTIAL));
  await a.run();
  expect(w.remoteFile(CREDENTIAL)).toBe("from the repository\n");
  expect(a.read(CREDENTIAL)).toBeNull();
  a.edit(CREDENTIAL, "a stand-in value for the test\n", T0 + 60);
  w.commit({ [CREDENTIAL]: null }, T0 + 70);
  w.now.ms += FETCH_INTERVAL_MS;
  await a.run();
  expect(a.read(CREDENTIAL)).toBe("a stand-in value for the test\n");
}, GIT_TEST_MS);

test("seeding never commits the credential, though the folder holds it beside the skills on the service's list", async () => {
  const w = world();
  const a = w.machine("alpha");
  a.edit("autonomous-skill-refinement/SKILL.md", "asr\n", T0 + 10);
  a.edit(CREDENTIAL, "a stand-in value for the test\n", T0 + 10);
  expect((await a.run()).pushed).toEqual(["autonomous-skill-refinement/SKILL.md"]);
  expect(w.everTouched()).not.toContain(CREDENTIAL);
  expect(a.read(CREDENTIAL)).toBe("a stand-in value for the test\n");
}, GIT_TEST_MS);

test("a commit carrying the credential is refused before any push, even one made in the clone by something else", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  const a = w.machine("alpha", {
    // Between the checkout and the push, something commits the credential in the clone.
    beforeCommit: () => {
      mkdirSync(join(a.clone, "autonomous-skill-refinement"), { recursive: true });
      writeFileSync(join(a.clone, CREDENTIAL), "a stand-in value for the test\n");
      git({ cwd: a.clone, args: ["add", "--force", "--", CREDENTIAL] });
      git({ cwd: a.clone, args: ["commit", "--quiet", "-m", "credential"] });
    },
  });
  a.edit("demo/SKILL.md", "an edit\n", T0 + 50);
  const failure = await a.run().catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(GitFailed);
  expect((failure as GitFailed).message).toBe(`refused to push ${CREDENTIAL}, which holds a credential`);
  expect(w.everTouched()).not.toContain(CREDENTIAL);
}, GIT_TEST_MS);

// Windows makes a symbolic link only with a privilege the test runner may lack.
test.skipIf(process.platform === "win32")("a symbolic link committed to the repository is never followed: nothing outside the clone is read into a folder or written through", async () => {
  const w = world();
  const outside = join(w.root, "outside.txt");
  writeFileSync(outside, "outside the clone\n");
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  symlinkSync(outside, join(w.seed, "demo", "link.md"));
  git({ cwd: w.seed, args: ["add", "--all"] });
  git({ cwd: w.seed, args: ["commit", "--quiet", "-m", "link"], author: { name: "seed", at: T0 + 20 } });
  git({ cwd: w.seed, args: ["push", "--quiet", "origin", "HEAD:main"] });
  const a = w.machine("alpha");
  const report = await a.run();
  expect(report.rejected).toEqual(["demo/link.md (not a regular file)"]);
  expect(a.read("demo/link.md")).toBeNull();
  // An earlier local edit cannot supersede the link. Neither copy may be removed in an attempt to restore it.
  const linkedHead = w.head();
  a.edit("demo/link.md", "earlier local edit\n", T0 + 15);
  expect(await a.run()).toEqual({ ...nothing, rejected: ["demo/link.md (not a regular file)"] });
  expect(a.read("demo/link.md")).toBe("earlier local edit\n");
  expect(w.head()).toBe(linkedHead);
  expect(lstatSync(join(a.clone, "demo", "link.md")).isSymbolicLink()).toBe(true);
  expect(readFileSync(outside, "utf-8")).toBe("outside the clone\n");
  // This machine's own later edit replaces the link in the repository; the file outside is never written.
  a.edit("demo/link.md", "alpha's file\n", T0 + 50);
  await a.run();
  expect(readFileSync(outside, "utf-8")).toBe("outside the clone\n");
  expect(w.remoteFile("demo/link.md")).toBe("alpha's file\n");
  expect(lstatSync(join(a.clone, "demo", "link.md")).isSymbolicLink()).toBe(false);
}, GIT_TEST_MS);

test("a file missing from the checkout but still tracked preserves the local copy and its agreement until retry", async () => {
  const w = world();
  const path = "demo/SKILL.md";
  w.commit({ [path]: "agreed\n" }, T0 + 10);
  const a = w.machine("alpha", {
    // Remove a different file from the checkout after the fetch, without staging its deletion.
    beforeCommit: () => rmSync(join(a.clone, path)),
  });
  await a.run();
  w.commit({ [path]: "new version\n" }, T0 + 20);
  w.now.ms += FETCH_INTERVAL_MS;
  a.edit("demo/trigger.md", "local edit\n", T0 + 30);
  const failure = await a.run().catch((cause: unknown) => cause);
  expect(failure).toMatchObject({ code: "ENOENT" });
  expect(a.read(path)).toBe("agreed\n");
  expect(a.state.repository).toEqual({ name: "owner/skills", known: { [path]: hash("agreed\n") } });
  expect(w.remoteFile(path)).toBe("new version\n");
  // Another machine reports the current head. A cached retry still has to restore the checkout, even offline.
  w.service.head = Option.some(w.head());
  renameSync(w.remote, join(w.root, "offline.git"));
  expect((await a.run()).pulled).toEqual([path]);
  expect(a.read(path)).toBe("new version\n");
  expect(a.read("demo/trigger.md")).toBe("local edit\n");
}, GIT_TEST_MS);

test("a local edit made during a sync survives a real deletion in Git", async () => {
  const w = world();
  const path = "demo/note.md";
  w.commit({ "demo/SKILL.md": "demo\n", [path]: "agreed\n" }, T0 + 10);
  const a = w.machine("alpha", { beforeCommit: () => { a.edit(path, "concurrent edit\n", T0 + 40); } });
  await a.run();
  git({ cwd: w.seed, args: ["rm", "--quiet", "--", path] });
  git({ cwd: w.seed, args: ["commit", "--quiet", "-m", "delete note"], author: { name: "seed", at: T0 + 20 } });
  git({ cwd: w.seed, args: ["push", "--quiet", "origin", "HEAD:main"] });
  w.now.ms += FETCH_INTERVAL_MS;
  a.edit("demo/trigger.md", "other edit\n", T0 + 30);
  expect((await a.run()).deletedLocally).toEqual([]);
  expect(a.read(path)).toBe("concurrent edit\n");
  expect((await a.run()).pushed).toEqual([path]);
  expect(w.remoteFile(path)).toBe("concurrent edit\n");
}, GIT_TEST_MS);

test.skipIf(process.platform === "win32")("a rejected tracked symlink preserves the agreed file until Git actually deletes the path", async () => {
  const w = world();
  const path = "demo/note.md";
  w.commit({ "demo/SKILL.md": "demo\n", [path]: "original\n" }, T0 + 10);
  const a = w.machine("alpha");
  await a.run();
  const outside = join(w.root, "outside.txt");
  writeFileSync(outside, "outside\n");
  rmSync(join(w.seed, path));
  symlinkSync(outside, join(w.seed, path));
  git({ cwd: w.seed, args: ["add", "--", path] });
  git({ cwd: w.seed, args: ["commit", "--quiet", "-m", "link"] });
  git({ cwd: w.seed, args: ["push", "--quiet", "origin", "HEAD:main"] });
  w.now.ms += FETCH_INTERVAL_MS;
  expect(await a.run()).toEqual({ ...nothing, rejected: [path + " (not a regular file)"] });
  expect(a.read(path)).toBe("original\n");
  expect(a.state.repository).toEqual({ name: "owner/skills", known: { "demo/SKILL.md": hash("demo\n"), [path]: hash("original\n") } });
  expect(readFileSync(outside, "utf-8")).toBe("outside\n");
  git({ cwd: w.seed, args: ["rm", "--quiet", "--", path] });
  git({ cwd: w.seed, args: ["commit", "--quiet", "-m", "remove link"] });
  git({ cwd: w.seed, args: ["push", "--quiet", "origin", "HEAD:main"] });
  w.now.ms += FETCH_INTERVAL_MS;
  expect((await a.run()).deletedLocally).toEqual([path]);
  expect(existsSync(join(a.folder, path))).toBe(false);
}, GIT_TEST_MS);

test("a failed fetch writes nothing to the folder and loses no edit; the next sync sends it", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "v1\n" }, T0 + 10);
  const a = w.machine("alpha");
  await a.run();
  a.edit("demo/SKILL.md", "alpha's edit\n", T0 + 100);
  const known = { ...a.state.repository!.known };
  renameSync(w.remote, `${w.remote}.away`);
  w.now.ms += FETCH_INTERVAL_MS;
  const failure = await a.run().catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(GitFailed);
  expect((failure as GitFailed).message).toStartWith("git fetch failed: ");
  expect((failure as GitFailed).message).not.toContain("\n");
  expect(a.read("demo/SKILL.md")).toBe("alpha's edit\n");
  expect(a.state.repository!.known).toEqual(known);
  renameSync(`${w.remote}.away`, w.remote);
  expect((await a.run()).pushed).toEqual(["demo/SKILL.md"]);
}, GIT_TEST_MS);

test("a Jive refusal on push affects only the remaining folders, and the next cycle sends the edit", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  const a = w.machine("alpha", { sshCommand: "printf 'not signed in to Jive\\n' >&2; exit 255; :" });
  const cycle = a.cycle();
  expect((await cycle.syncFolder(a)).pulled).toEqual(["demo/SKILL.md"]);
  // Reads still use the bare repository, but a push needs Jive.
  git({ cwd: a.clone, args: ["remote", "set-url", "--push", "origin", "git@github.invalid:example/skills.git"] });
  const edited = { folder: join(w.root, "edited"), state: { cursor: 0, known: {} }, serviceList: a.serviceList };
  mkdirSync(join(edited.folder, "demo"), { recursive: true });
  writeFileSync(join(edited.folder, "demo", "notes.md"), "local edit\n");
  const reason = "git push failed: not signed in to Jive";
  await expect(cycle.syncFolder(edited)).rejects.toThrow(reason);
  const other = { folder: join(w.root, "other"), state: { cursor: 0, known: {} }, serviceList: a.serviceList };
  await expect(cycle.syncFolder(other)).rejects.toThrow(reason);
  expect(w.service.lastSyncs).toEqual([`alpha:${a.folder}`, `alpha:${edited.folder}`]);
  expect(a.read("demo/SKILL.md")).toBe("demo\n");
  expect(w.remoteFile("demo/notes.md")).toBeNull();
  git({ cwd: a.clone, args: ["remote", "set-url", "--push", "origin", w.remote] });
  const recovered = a.cycle();
  expect((await recovered.syncFolder(edited)).pushed).toEqual(["demo/notes.md"]);
  await recovered.syncFolder(other);
  expect(readFileSync(join(other.folder, "demo", "notes.md"), "utf-8")).toBe("local edit\n");
}, GIT_TEST_MS);

test("a folder that cannot accept a file leaves the next folder free to sync in the same cycle", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  const a = w.machine("alpha");
  const cycle = a.cycle();
  // A directory at the target path prevents writing the pulled file after the fetch succeeds.
  mkdirSync(join(a.folder, "demo", "SKILL.md"), { recursive: true });
  const conflict = await cycle.syncFolder(a).catch((cause: unknown) => cause);
  expect(conflict).toBeInstanceOf(LocalFileConflict);
  const outage = new SyncOutage();
  const failed = outage.failed({ folder: a.folder, reason: conflict });
  expect(failed.recovery).toBe("manual");
  expect(failed.detail).toContain("A folder occupies the file path demo/SKILL.md.");
  expect(failed.detail).toContain("Back up its contents");
  expect(failed.detail).not.toContain(a.folder);
  expect(outage.failed({ folder: a.folder, reason: conflict }).maybeLogLine).toEqual(Option.none());
  const folder = join(w.root, "other");
  const report = await cycle.syncFolder({ folder, state: { cursor: 0, known: {} }, serviceList: a.serviceList });
  expect(report.pulled).toEqual(["demo/SKILL.md"]);
  expect(readFileSync(join(folder, "demo", "SKILL.md"), "utf-8")).toBe("demo\n");
  rmSync(join(a.folder, "demo", "SKILL.md"), { recursive: true });
  expect((await a.run()).pulled).toEqual(["demo/SKILL.md"]);
  expect(Option.isSome(outage.synced(a.folder))).toBe(true);
}, GIT_TEST_MS);

test("a directory replacing an agreed file neither deletes the repository file nor publishes the directory's contents", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  const a = w.machine("alpha");
  await a.run();
  const original = w.head();
  const target = join(a.folder, "demo", "SKILL.md");
  rmSync(target);
  mkdirSync(target);
  writeFileSync(join(target, "notes.md"), "keep local\n");
  await expect(a.run()).rejects.toThrow(LocalFileConflict);
  expect(w.head()).toBe(original);
  expect(w.remoteFile("demo/SKILL.md")).toBe("demo\n");
  expect(readFileSync(join(target, "notes.md"), "utf-8")).toBe("keep local\n");
  renameSync(target, join(w.root, "backup"));
  writeFileSync(target, "demo\n");
  expect((await a.run()).pushed).toEqual([]);
  expect(w.head()).toBe(original);
}, GIT_TEST_MS);

test("when Jive cannot sign, the sync fails with the SSH command's own line, not git's boilerplate, and writes nothing", async () => {
  const w = world();
  const a = w.machine("alpha", {
    remote: "git@github.invalid:example/skills.git",
    // Stands in for `jive org <organization> ssh` refusing: it prints its one-line cause and exits as ssh does.
    sshCommand: "printf 'jive: this machine is not signed in to ozyman42\\n' >&2; exit 255; :",
  });
  a.edit("demo/SKILL.md", "local only\n", T0 + 100);
  const cycle = a.cycle();
  const failure = await cycle.syncFolder(a).catch((cause: unknown) => cause);
  expect((failure as GitFailed).message).toBe("git clone failed: jive: this machine is not signed in to ozyman42");
  expect(a.read("demo/SKILL.md")).toBe("local only\n");
  // An unrecognized SSH line is not enough to skip another folder.
  const folder = join(w.root, "other");
  await expect(cycle.syncFolder({ folder, state: { cursor: 0, known: {} }, serviceList: a.serviceList })).rejects.toThrow("git clone failed");
  expect(w.service.lastSyncs).toEqual([`alpha:${a.folder}`, `alpha:${folder}`]);
}, GIT_TEST_MS);

test("a folder whose last sync through the service fails stays off the repository and is tried again", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  const a = w.machine("alpha");
  w.service.refuseLastSync = true;
  await expect(a.run()).rejects.toThrow("GET /files?since=0: HTTP 429");
  expect(a.state.repository).toBeUndefined();
  expect(a.read("demo/SKILL.md")).toBeNull();
  w.service.refuseLastSync = false;
  expect((await a.run()).pulled).toEqual(["demo/SKILL.md"]);
}, GIT_TEST_MS);

test("a folder whose last sync through the service finds its file routes retired (410) moves to the repository and commits its own files; a 429 keeps it on the service", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  // After the service's removal: it sends every folder an empty list, and its file routes answer 410.
  const a = w.machine("alpha", { serviceList: [], lastServiceSync: lastSyncThroughServiceAnswering(410) });
  a.edit("demo/SKILL.md", "demo\n", T0 + 10);
  a.edit("demo/only-alpha.md", "alpha's own\n", T0 + 50);
  a.edit("personal/SKILL.md", "local only\n", T0 + 51);
  const report = await a.run();
  expect(w.remoteFile("personal/SKILL.md")).toBeNull();
  expect(a.read("personal/SKILL.md")).toBe("local only\n");
  expect(report.pushed).toEqual(["demo/only-alpha.md"]);
  expect(w.remoteFile("demo/only-alpha.md")).toBe("alpha's own\n");
  expect(a.state.repository).toEqual({ name: "owner/skills", known: { "demo/SKILL.md": hash("demo\n"), "demo/only-alpha.md": hash("alpha's own\n") } });
  expect(a.state.skills).toEqual(["demo"]);

  const b = w.machine("bravo", { serviceList: [], lastServiceSync: lastSyncThroughServiceAnswering(429) });
  b.edit("demo/only-bravo.md", "bravo's own\n", T0 + 60);
  await expect(b.run()).rejects.toThrow("GET /files?since=0: HTTP 429");
  expect(b.state.repository).toBeUndefined();
  expect(w.remoteFile("demo/only-bravo.md")).toBeNull();
  expect(b.read("demo/only-bravo.md")).toBe("bravo's own\n");
}, GIT_TEST_MS);

test("after retirement a blocked Git target still reports a local conflict and preserves the previous list", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  const a = w.machine("alpha", { serviceList: [], lastServiceSync: lastSyncThroughServiceAnswering(410) });
  a.state.skills = ["demo"];
  a.edit("demo/SKILL.md/notes.md", "private\n", T0 + 50);
  const original = w.head();
  const failure = await a.run().catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(LocalFileConflict);
  expect(new SyncOutage().failed({ folder: a.folder, reason: failure }).recovery).toBe("manual");
  expect(w.head()).toBe(original);
  expect(a.read("demo/SKILL.md/notes.md")).toBe("private\n");
  expect(a.state.skills).toEqual(["demo"]);
}, GIT_TEST_MS);

test("skill-sync add commits a skill from the folder that holds it; one already in the repository is not added again", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "demo\n" }, T0 + 10);
  const a = w.machine("alpha");
  a.edit("fresh/SKILL.md", "fresh\n", T0 + 20);
  a.edit("fresh/examples/x.md", "x\n", T0 + 21);
  expect(await a.cycle().addSkill({ skill: "fresh", folder: a.folder })).toEqual({ added: true });
  expect(w.remoteFile("fresh/examples/x.md")).toBe("x\n");
  expect(Option.getOrNull(w.service.head)).toBe(w.head());
  expect(await a.cycle().addSkill({ skill: "demo", folder: a.folder })).toEqual({ added: false });
  await expect(a.cycle().addSkill({ skill: "absent", folder: a.folder })).rejects.toThrow(`${a.folder} holds no file of absent that can sync`);
}, GIT_TEST_MS);

test("skill-sync list: the repository's skills, with files, SKILL.md words and the latest edit by author date; never the credential", async () => {
  const w = world();
  w.commit({ "demo/SKILL.md": "one two  three\nfour\n", "demo/examples/a.md": "a\n", [CREDENTIAL]: "x\n", "autonomous-skill-refinement/SKILL.md": "asr\n" }, T0 + 10, "bravo");
  w.commit({ "demo/examples/a.md": "a2\n" }, T0 + 30, "charlie");
  // An older author date committed later: the latest edit is by author date, as the service took the latest edit time.
  w.commit({ "demo/SKILL.md": "one two three four five\n" }, T0 + 20, "delta");
  const a = w.machine("alpha");
  expect(await a.cycle().listSkills()).toEqual([
    { name: "autonomous-skill-refinement", files: 1, words: 1, editedAt: (T0 + 10) * 1000, editedBy: "bravo" },
    { name: "demo", files: 2, words: 5, editedAt: (T0 + 30) * 1000, editedBy: "charlie" },
  ]);
}, GIT_TEST_MS);

test("the address: a GitHub repository and a Jive organization, reached with `jive org <organization> ssh`, the path quoted", () => {
  expect(checkedAddress({ repository: "ozyman42/skills", organization: "ozyman42" })).toEqual(Option.some({ repository: "ozyman42/skills", organization: "ozyman42" }));
  for (const repository of ["", "skills", "a/b/c", "-a/b", "a/..", "a/.", "a b/c", "https://github.com/a/b"]) {
    expect(checkedAddress({ repository, organization: "ozyman42" })).toEqual(Option.none());
  }
  for (const organization of ["", "Ozyman42", "a; rm -rf ~", "a b"]) expect(checkedAddress({ repository: "a/b", organization })).toEqual(Option.none());
  expect(repositoryRemote({ repository: "ozyman42/skills", organization: "ozyman42" })).toBe("git@github.com:ozyman42/skills.git");
  expect(sshCommandFor({ jive: "/usr/local/bin/jive", organization: "ozyman42" })).toBe("'/usr/local/bin/jive' org ozyman42 ssh");
  expect(sshCommandFor({ jive: "/x/it's", organization: "a" })).toBe("'/x/it'\\''s' org a ssh");
});
