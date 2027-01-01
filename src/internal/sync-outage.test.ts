import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import { stateFor, type States } from "./config";
import { emptyReport } from "./file-sync";
import { completedSync, FolderReports, serviceWait } from "./folder-reports";
import { GitSkillsRepository } from "./git-sync";
import { RUN_JIVE_UPGRADE } from "./jive-daemon";
import { SyncOutage, syncFailureCause } from "./sync-outage";

/** 2027-01-01 00:43 UTC, when Jive's server went off. */
const START = Date.parse("2027-01-01T00:43:00Z");
const FIVE_MINUTES = 5 * 60_000;

/** The reason a folder's sync failed with on 2027-01-01, as the daemon logged it, with the request ID `id`. */
const serverFailing = (id: string): string =>
  `git fetch failed: jive org ozyman42 ssh: jive's daemon could not check your session: Jive's server could not check this machine's session: [Request ID: ${id}] Server Error; run the command again`;
const SIGNED_OUT = "git fetch failed: jive org ozyman42 ssh: not signed in to Jive; run `jive user login`";

const FOLDERS = ["/home/a/.agents/skills", "/home/a/.claude/skills", "/home/a/.codex/skills", "/home/a/.grok/skills"];

const SERVER_FAILING_BODY = "Jive's server is failing, so this computer cannot reach the skills repository on GitHub. Nothing is lost: edits stay on this "
  + "computer. They sync by themselves once Jive's server is back.";

/** A cycle as the daemon runs it (`runCycle`): each folder fails with `reason(folder)`, or syncs when it answers null. Answers the lines logged. */
function cycle(outage: SyncOutage, reason: (folder: string) => string | null): { readonly lines: ReadonlyArray<string>; readonly details: ReadonlyArray<string> } {
  const lines: string[] = [];
  const details: string[] = [];
  for (const folder of FOLDERS) {
    const maybeReason = reason(folder);
    if (maybeReason === null) {
      const maybeLine = outage.synced(folder);
      if (Option.isSome(maybeLine)) lines.push(maybeLine.value);
      continue;
    }
    const failure = outage.failed({ folder, reason: maybeReason });
    if (Option.isSome(failure.maybeLogLine)) lines.push(failure.maybeLogLine.value);
    details.push(failure.detail);
  }
  return { lines, details };
}

test("Jive's server failing for hours: one line when it starts, one when every folder syncs again, and the dashboard told each folder once", () => {
  let clock = START;
  const outage = new SyncOutage(() => clock);
  let request = 0;
  const first = cycle(outage, () => serverFailing(`c819698de83e08a${request++}`));
  expect(first.lines).toEqual([
    `Skills are not syncing between your computers since 2027-01-01 00:43:00 UTC: ${SERVER_FAILING_BODY} Cause: ${serverFailing("c819698de83e08a0")}`,
  ]);
  expect(first.details).toEqual(FOLDERS.map(() => `Not syncing since 2027-01-01 00:43:00 UTC: ${SERVER_FAILING_BODY}`));

  // Every later cycle, each request with an ID of its own, logs nothing and tells the dashboard the same as before.
  for (let later = 0; later < 26; later++) {
    clock += FIVE_MINUTES;
    const again = cycle(outage, () => serverFailing(`2223829fbd916f5${request++}`));
    expect(again.lines).toEqual([]);
    expect(again.details).toEqual(first.details);
  }

  clock = Date.parse("2027-01-01T02:57:00Z");
  expect(cycle(outage, () => null).lines).toEqual([
    "Skills are syncing between your computers again; they had not synced for 2h 14m. Edits made meanwhile have been sent.",
  ]);
  // Syncing on, nothing more is said.
  clock += FIVE_MINUTES;
  expect(cycle(outage, () => null).lines).toEqual([]);
});

test("a different cause starts a new report, with what to do; the same cause again, in another folder, does not", () => {
  let clock = START;
  const outage = new SyncOutage(() => clock);
  expect(cycle(outage, () => serverFailing("1")).lines).toHaveLength(1);
  clock += FIVE_MINUTES;
  // The first folder is signed out now, the others still fail as before; then all of them are signed out.
  expect(cycle(outage, (folder) => (folder === FOLDERS[0] ? SIGNED_OUT : serverFailing("2"))).lines).toEqual([
    "Skills are not syncing between your computers since 2027-01-01 00:43:00 UTC: this computer is signed out of Jive. Nothing is lost: edits stay on "
      + `this computer. To resume, run \`jive user login\` on it. Cause: ${SIGNED_OUT}`,
  ]);
  clock += FIVE_MINUTES;
  const again = cycle(outage, () => SIGNED_OUT);
  expect(again.lines).toEqual([]);
  expect(again.details).toEqual(FOLDERS.map(() => "Not syncing since 2027-01-01 00:43:00 UTC: this computer is signed out of Jive. Nothing is lost: "
    + "edits stay on this computer. To resume, run `jive user login` on it."));
});

test("syncing again is said only once no folder fails, timed from the first failure, and never for a folder that stopped syncing", () => {
  let clock = START;
  const outage = new SyncOutage(() => clock);
  cycle(outage, () => serverFailing("1"));
  clock += 10 * 60_000;
  // Half the folders sync; the rest still fail.
  expect(cycle(outage, (folder) => (FOLDERS.indexOf(folder) < 2 ? null : serverFailing("2"))).lines).toEqual([]);
  // A failing folder no longer syncs: it is forgotten, and the last one failing ends the pause.
  outage.stopped(FOLDERS[3]!);
  clock += 10 * 60_000;
  expect(cycle(outage, () => null).lines).toEqual([
    "Skills are syncing between your computers again; they had not synced for 20m. Edits made meanwhile have been sent.",
  ]);

  // The only failing folder stops syncing: the pause ends with no line, and the next failure starts a new one.
  cycle(outage, (folder) => (folder === FOLDERS[0] ? serverFailing("3") : null));
  outage.stopped(FOLDERS[0]!);
  clock += 60_000;
  expect(cycle(outage, (folder) => (folder === FOLDERS[1] ? serverFailing("4") : null)).lines).toHaveLength(1);
  clock += 45_000;
  expect(cycle(outage, () => null).lines).toEqual([
    "Skills are syncing between your computers again; they had not synced for 45s. Edits made meanwhile have been sent.",
  ]);
});

test.each([
  { name: "Jive's server failing", reason: serverFailing("ab52fa2836f1956b"), key: "jive-server-failing" },
  {
    name: "Jive's server out of reach",
    reason: "git fetch failed: jive org ozyman42 ssh: your computer can't reach Jive's server (https://jive.sh) to confirm the session for alex; reconnect and run the command again",
    key: "jive-server-unreachable",
  },
  { name: "signed out of Jive", reason: SIGNED_OUT, key: "signed-out-of-jive" },
  {
    name: "jive-daemon not running",
    reason: "git push failed: jive org ozyman42 ssh: jive's daemon is not running; run `jive daemons` to see why; `jive upgrade` registers and starts it again, and so does logging in again",
    key: "jive-daemon-down",
  },
  { name: "jive-daemon not answering", reason: "git fetch failed: jive org ozyman42 ssh: jive's daemon did not answer (timed out); run `jive daemons` to find its log", key: "jive-daemon-down" },
  { name: "GitHub refusing the key", reason: "git fetch failed: git@github.com: Permission denied (publickey).", key: "github-refused-key" },
  { name: "the repository missing", reason: "git clone failed: ERROR: Repository not found.", key: "repository-not-found" },
  { name: "GitHub out of reach", reason: "git fetch failed: ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known", key: "github-unreachable" },
])("a sync failing with $name is that cause", ({ reason, key }) => {
  expect(syncFailureCause(reason)).toMatchObject({ kind: "known", key });
  const recovery = ["jive-server-failing", "jive-server-unreachable", "github-unreachable"].includes(key) ? "automatic" : "manual";
  const outage = new SyncOutage(() => START);
  for (const folder of FOLDERS) expect(outage.failed({ folder, reason }).recovery).toBe(recovery);
});

test("a recovery change reaches the hub even with identical detail, and reconnects never replay activity", () => {
  const reports = new FolderReports();
  const folder = "/skills";
  const idle = { type: "status", folder, state: "idle" } as const;
  const retry = { folder, ...serviceWait };
  expect(reports.current(folder)).toEqual(idle);
  expect(reports.changed(retry)).toEqual(Option.some({ type: "status", ...retry }));
  expect(reports.changed(retry)).toEqual(Option.none());
  expect(reports.current(folder)).toEqual({ type: "status", ...retry });
  const manual = { ...retry, recovery: "manual" } as const;
  expect(reports.changed(manual)).toEqual(Option.some({ type: "status", ...manual }));
  const result = emptyReport();
  result.rejected.push("demo/bad (not a regular file)");
  result.pulled.push("demo/SKILL.md");
  const rejection = completedSync({ folder, result });
  const status = { type: "status", folder, state: "attention", recovery: "manual", detail: "demo/bad (not a regular file)" } as const;
  expect(reports.changed(rejection)).toEqual(Option.some({ ...status, activity: "pulled 1 file: demo 1" }));
  expect(reports.current(folder)).toEqual(status);
  expect(reports.changed(rejection)).toEqual(Option.some({ ...status, activity: "pulled 1 file: demo 1" }));
  expect(reports.changed(completedSync({ folder, result: emptyReport() }))).toEqual(Option.some(idle));
  expect(reports.current(folder)).toEqual(idle);
  reports.changed(retry);
  reports.stopped(folder);
  expect(reports.current(folder)).toEqual(idle);
});

test("an unfamiliar cause says the daemon retries without promising recovery", () => {
  const failure = new SyncOutage(() => START).failed({ folder: "/skills", reason: "unexpected disconnect" });
  expect(failure.recovery).toBe("unknown");
  expect(failure.detail).toBe("Not syncing since 2027-01-01 00:43:00 UTC. The cause is unknown. This computer will try again automatically.");
});

test("jive-daemon down says to run what starts it, as the daemon's sign-in does", () => {
  expect(syncFailureCause("git fetch failed: jive org ozyman42 ssh: jive's daemon is not running; run `jive daemons` to see why"))
    .toMatchObject({ kind: "known", resume: `To resume, ${RUN_JIVE_UPGRADE}.` });
});

test("a cause not known here is told per folder, in the failure's own words without its request ID, once while it lasts", () => {
  let clock = START;
  const outage = new SyncOutage(() => clock);
  const reason = (id: string) => `git fetch failed: [Request ID: ${id}] did not finish within 120 s`;
  const first = cycle(outage, (folder) => (FOLDERS.indexOf(folder) < 2 ? reason("1") : null));
  expect(first.lines).toEqual(FOLDERS.slice(0, 2).map((folder) =>
    `${folder}: not syncing since 2027-01-01 00:43:00 UTC: git fetch failed: did not finish within 120 s. The daemon tries again by itself.`));
  clock += FIVE_MINUTES;
  expect(cycle(outage, (folder) => (FOLDERS.indexOf(folder) < 2 ? reason("2") : null)).lines).toEqual([]);
});

// ── The daemon's cycle against a skills repository reached through a stand-in for `jive org <organization> ssh` ──────

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "seed", GIT_AUTHOR_EMAIL: "seed@skill-sync.invalid", GIT_COMMITTER_NAME: "seed", GIT_COMMITTER_EMAIL: "seed@skill-sync.invalid" };
function git(cwd: string, args: ReadonlyArray<string>): void {
  const result = Bun.spawnSync(["git", "-C", cwd, "-c", "commit.gpgSign=false", ...args], { env: gitEnv });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

/** Each test runs git dozens of times, in processes of its own. */
const GIT_TEST_MS = 30_000;

test.skipIf(process.platform === "win32")("a Jive outage makes one SSH request per cycle, reports every folder and sends edits on the first good cycle", async () => {
  const root = mkdtempSync(join(tmpdir(), "sync-outage-"));
  roots.push(root);
  // GitHub's `example/skills`, here a bare repository with one skill.
  const remote = join(root, "example", "skills.git");
  mkdirSync(remote, { recursive: true });
  git(remote, ["init", "--quiet", "--bare", "--initial-branch=main"]);
  const seed = join(root, "seed");
  git(root, ["clone", "--quiet", remote, seed]);
  mkdirSync(join(seed, "demo"));
  writeFileSync(join(seed, "demo", "SKILL.md"), "demo\n");
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "seed"]);
  git(seed, ["push", "--quiet", "origin", "HEAD:main"]);

  // Stands in for `jive org ozyman42 ssh`: while `jive-down` exists it prints jive's line, with a request ID of its own, and
  // exits as ssh does; otherwise it runs git's command against the bare repository above, as GitHub would.
  const down = join(root, "jive-down");
  const failures = join(root, "failed-requests");
  const ssh = join(root, "jive-org-ssh");
  writeFileSync(ssh, [
    "#!/bin/sh",
    "if [ \"$1\" = \"-G\" ]; then exit 0; fi",
    `if [ -e '${down}' ]; then`,
    `  echo failed >> '${failures}'`,
    "  echo \"jive org ozyman42 ssh: jive's daemon could not check your session: Jive's server could not check this machine's session: [Request ID: $$] Server Error; run the command again\" >&2",
    "  exit 255",
    "fi",
    "for last; do :; done",
    `cd '${root}' && exec sh -c "$last"`,
    "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(down, "");

  let clock = START;
  const folders = FOLDERS.map((path) => join(root, path));
  const states: States = {};
  const repository = new GitSkillsRepository({
    remote: "git@github.invalid:example/skills.git", clone: join(root, "alpha", "clone"), name: "example/skills", git: "git", sshCommand: `'${ssh}'`,
    exclude: [], machineId: () => "alpha", now: () => clock,
  });
  const outage = new SyncOutage(() => clock);
  const reports = new FolderReports();
  /** The daemon makes one FileSync per cycle and reports every folder through the same outage record. */
  const runCycle = async () => {
    const fileSync = repository.fileSync({
      tracked: { maybeHead: Option.none(), report: async ({ to }) => Option.some(to) },
      lastServiceSync: async () => new Map(),
    });
    const lines: string[] = [];
    for (const folder of folders) {
      try {
        const result = await fileSync.syncFolder({ folder, state: stateFor(states, folder), serviceList: new Set() });
        reports.changed(completedSync({ folder, result }));
        lines.push(...Option.toArray(outage.synced(folder)));
      } catch (cause) {
        const failure = outage.failed({ folder, reason: cause instanceof Error ? cause.message : String(cause) });
        lines.push(...Option.toArray(failure.maybeLogLine));
        reports.changed({ folder, state: "attention", recovery: failure.recovery, detail: failure.detail });
      }
    }
    return { lines, details: folders.map((folder) => Option.fromUndefinedOr(reports.current(folder).detail)) };
  };

  const notes = join(folders[0]!, "demo", "notes.md");
  mkdirSync(join(folders[0]!, "demo"), { recursive: true });
  writeFileSync(notes, "written while Jive was down\n");
  const failed = await runCycle();
  expect(readFileSync(failures, "utf-8")).toBe("failed\n");
  expect(failed.lines).toHaveLength(1);
  for (const folder of folders) expect(reports.current(folder)).toMatchObject({ type: "status", folder, state: "attention", recovery: "automatic" });
  expect(failed.lines[0]).toStartWith(`Skills are not syncing between your computers since 2027-01-01 00:43:00 UTC: ${SERVER_FAILING_BODY} Cause: git clone failed: `
    + "jive org ozyman42 ssh: jive's daemon could not check your session: Jive's server could not check this machine's session: [Request ID: ");
  expect(failed.details).toEqual(folders.map(() => Option.some(`Not syncing since 2027-01-01 00:43:00 UTC: ${SERVER_FAILING_BODY}`)));
  clock += FIVE_MINUTES;
  expect(await runCycle()).toEqual({ lines: [], details: failed.details });
  expect(readFileSync(failures, "utf-8")).toBe("failed\nfailed\n");
  expect(readFileSync(notes, "utf-8")).toBe("written while Jive was down\n");

  rmSync(down);
  clock += FIVE_MINUTES;
  expect(await runCycle()).toEqual({
    lines: ["Skills are syncing between your computers again; they had not synced for 10m. Edits made meanwhile have been sent."],
    details: folders.map(() => Option.none()),
  });
  for (const folder of folders) {
    expect(readFileSync(join(folder, "demo", "SKILL.md"), "utf-8")).toBe("demo\n");
    expect(readFileSync(join(folder, "demo", "notes.md"), "utf-8")).toBe("written while Jive was down\n");
  }
  for (const folder of folders) expect(reports.current(folder)).toEqual({ type: "status", folder, state: "idle" });
  git(seed, ["pull", "--quiet", "--ff-only", "origin", "main"]);
  expect(existsSync(join(seed, "demo", "notes.md"))).toBe(true);
  expect(readFileSync(join(seed, "demo", "notes.md"), "utf-8")).toBe("written while Jive was down\n");

  // Once the clone exists, the next outage starts at fetch.
  writeFileSync(down, "");
  clock += FIVE_MINUTES;
  const fetchFailed = await runCycle();
  expect(fetchFailed.lines).toHaveLength(1);
  expect(fetchFailed.lines[0]).toContain("Cause: git fetch failed:");
  expect(fetchFailed.details).toEqual(folders.map(() => Option.some(`Not syncing since 2027-01-01 00:58:00 UTC: ${SERVER_FAILING_BODY}`)));
  expect(readFileSync(failures, "utf-8")).toBe("failed\nfailed\nfailed\n");
}, GIT_TEST_MS);
