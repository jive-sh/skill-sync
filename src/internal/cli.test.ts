import { expect, test } from "bun:test";
import { Effect, Exit, Layer, Logger, Option, Sink, Stdio, pipe } from "effect";
import { Cli } from "jive-abstract-library";
import { runSkillSync } from "./cli";
import type { FlagChange, ShownFlag } from "./comment-watch/flags/interface";
import type { Watching } from "./comment-watch/watching";
import { DaemonFailed, DaemonNotRunning } from "./control";
import { DaemonControl, type IDaemonControl } from "./daemon-control/interface";
import { RetractionRefused } from "./skill-refinement/feedback/retraction";
import type { ListedSkill } from "./wire";

/**
 * The CLI against a fake daemon. The live daemon, real Tab in zsh, and `show` and `add` reading the real skills
 * folders are not covered here; their disk logic is tested in `local-skills.test.ts`.
 */

const NONE = Option.getOrNull(Option.none());

const listed: ReadonlyArray<ListedSkill> = [
  { name: "jive", files: 0, words: NONE, editedAt: NONE, editedBy: NONE },
  { name: "senior-swe", files: 1, words: 17196, editedAt: Date.UTC(2026, 10, 1), editedBy: "rose" },
];

const dispatchRule: ShownFlag = {
  flag: "skill-sync-dispatch-v1", on: true, changedAt: Date.UTC(2026, 11, 17) / 1000,
  split: [{ variant: "t3", percent: 100 }, { variant: "native", percent: 0 }, { variant: "custom", percent: 0 }],
  unavailable: [{ variant: "custom", reason: "no configured inference subscription can run on this machine" }],
};

function fakeDaemon(overrides: Partial<IDaemonControl> = {}): IDaemonControl {
  return {
    *login() { return "rose"; },
    *figmaLogin({ openSignInPage }) {
      yield* openSignInPage("https://skill-sync.example/figma/sign-in?state=s&code_challenge=c");
      return "The owner";
    },
    *logout() { return true; },
    *listSyncedSkills() { return listed; },
    *addSkill() { return { added: true, folders: ["/home/.claude/skills"], syncingFolders: [] }; },
    *addFeedback() { return "2026-11-17T11-30-00-reply-first"; },
    *retractFeedback(item) { return { outcome: "alreadyRetracted", item, at: 0 }; },
    *watching() { return { comments: { state: "nothing set up" }, prWatch: { state: "nothing set up" } }; },
    *changeWatch() { return { changed: true, unavailable: Option.none() }; },
    *reply() { return { posted: "https://example.invalid/1" }; },
    *flags() { return [dispatchRule]; },
    *changeFlag() { return { flag: dispatchRule }; },
    *startDaemon() {},
    ...overrides,
  };
}

async function invoke(args: ReadonlyArray<string>, daemon: IDaemonControl = fakeDaemon()) {
  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  const collect = (into: Array<string>) => () =>
    Sink.forEach((chunk: string | Uint8Array) => Effect.sync(() => { into.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)); }));
  // Stands in for Cli.terminalLogger, which prints an info line as the message alone on stdout.
  const logger = Logger.layer([Logger.make(({ message }) => {
    stdout.push(`${(Array.isArray(message) ? message : [message]).join(" ")}\n`);
  })]);
  const exit = await Effect.runPromise(pipe(
    runSkillSync(),
    Effect.provide(Layer.mergeAll(
      Stdio.layerTest({ args: Effect.succeed(args), stdout: collect(stdout), stderr: collect(stderr) }),
      Layer.succeed(DaemonControl, daemon),
      logger,
    )),
    Effect.exit,
  ));
  return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode: exitCodeOf(exit) };
}

const exitCodeOf = (exit: Exit.Exit<void, unknown>) =>
  Exit.isSuccess(exit) ? 0 : Option.match(Exit.findErrorOption(exit), {
    onNone: () => -1,
    onSome: (error) => error instanceof Cli.CliError ? error.exitCode : 1,
  });

test("login prints the machine that signed in", async () => {
  expect(await invoke(["login"])).toEqual({
    stdout: "Signed in. rose is syncing; choose what syncs at https://skill-sync.jive.sh/\n",
    stderr: "",
    exitCode: 0,
  });
});

test("figma-login prints the link to approve, then the Figma account the watch now uses; a refusal says why on stderr", async () => {
  expect(await invoke(["figma-login"])).toEqual({
    stdout: "Approve Figma access for the comment watch at https://skill-sync.example/figma/sign-in?state=s&code_challenge=c "
      + "(in a browser on this computer or any other, such as your phone). The link works once, for 10 minutes. Waiting…\n"
      + "Signed in to Figma as The owner. The comment watch reads and answers comments on the Figma files this computer watches; "
      + "`skill-sync watching` lists them.\n",
    stderr: "",
    exitCode: 0,
  });
  const expired = "The link expired before Figma answered. Run `skill-sync figma-login` again.";
  expect(await invoke(["figma-login"], fakeDaemon({ *figmaLogin() { return yield* new DaemonFailed({ message: expired }); } }))).toMatchObject({
    stderr: `${expired}\n`,
    exitCode: 1,
  });
});

test("logout says whether the server revoked the token", async () => {
  expect((await invoke(["logout"])).stdout).toBe("Signed out; the token is revoked.\n");
  expect((await invoke(["logout"], fakeDaemon({ *logout() { return false; } }))).stdout)
    .toBe("Signed out locally; the server could not be reached to revoke the token.\n");
});

test("list lines up the names and says when a skill has no files yet", async () => {
  const { stdout } = await invoke(["list"]);
  const [first, second] = stdout.split("\n");
  expect(first).toBe("jive        no files yet");
  expect(second).toStartWith(`senior-swe  ${(17196).toLocaleString()} words, 1 file, last edited `);
  expect(second).toEndWith(" on rose");
  const older = (await invoke(["list"], fakeDaemon({ *listSyncedSkills() { return [{ name: "effect", files: 2, editedAt: 1, editedBy: "rose" }]; } }))).stdout;
  expect(older).toStartWith("effect  2 files, last edited ");
  expect((await invoke(["list"], fakeDaemon({ *listSyncedSkills() { return []; } }))).stdout)
    .toBe("No skills sync yet; tick them at https://skill-sync.jive.sh/\n");
});

test("add says what changed, and when no folder holding the skill is ticked", async () => {
  expect((await invoke(["add", "release-notes"])).stdout).toBe(
    "Added release-notes to the synced list.\n"
    + "None of the folders holding it on this machine (/home/.claude/skills) is ticked at https://skill-sync.jive.sh/, so its files upload once one is.\n",
  );
  const already = fakeDaemon({ *addSkill() { return { added: false, folders: ["/a"], syncingFolders: ["/a"] }; } });
  expect((await invoke(["add", "jive"], already)).stdout).toBe("jive was already on the synced list.\n");
});

test("a request the daemon refuses prints its reason alone on stderr and exits 1", async () => {
  const refusing = fakeDaemon({
    *addSkill() { return yield* new DaemonFailed({ message: "this machine is signed out; run `skill-sync login` first" }); },
  });
  expect(await invoke(["add", "jive"], refusing)).toEqual({
    stdout: "",
    stderr: "this machine is signed out; run `skill-sync login` first\n",
    exitCode: 1,
  });
});

test("a command starts the daemon when none is running and asks again until it answers", async () => {
  let started = 0;
  let asked = 0;
  const starting = fakeDaemon({
    *startDaemon() { started++; },
    *listSyncedSkills() {
      asked++;
      if (asked < 3) return yield* new DaemonNotRunning({ message: "the skill-sync daemon is not running" });
      return listed;
    },
  });
  const { stdout, exitCode } = await invoke(["list"], starting);
  expect({ started, asked, exitCode }).toEqual({ started: 1, asked: 3, exitCode: 0 });
  expect(stdout).toStartWith("jive ");
});

test("Tab after show lists the synced skills, filtered by what is typed", async () => {
  expect((await invoke(["--compgen", "show", ""])).stdout).toBe("jive\nsenior-swe\n");
  expect((await invoke(["--compgen", "show", "s"])).stdout).toBe("senior-swe\n");
});

test("Tab never starts the daemon: with none running it shows why, and offers nothing", async () => {
  let started = 0;
  const stopped = fakeDaemon({
    *startDaemon() { started++; },
    *listSyncedSkills() { return yield* new DaemonNotRunning({ message: "the skill-sync daemon is not running (ENOENT)" }); },
  });
  const { stdout, stderr, exitCode } = await invoke(["--compgen", "show", ""], stopped);
  expect({ stdout, stderr, exitCode, started }).toEqual({
    stdout: "",
    stderr: "\nskill-sync: could not list choices: the skill-sync daemon is not running (ENOENT)\n",
    exitCode: 0,
    started: 0,
  });
});

test("Tab gives up on a daemon that does not answer within 3 seconds", async () => {
  const silent = fakeDaemon({ *listSyncedSkills() { return yield* Effect.never; } });
  const started = Date.now();
  const { stderr } = await invoke(["--compgen", "show", ""], silent);
  expect(stderr).toBe("\nskill-sync: could not list choices: the skill-sync daemon did not answer within 3 seconds\n");
  expect(Date.now() - started).toBeLessThan(5_000);
}, 10_000);

test("feedback hands the file's text to the daemon under its slug and prints the item's id", async () => {
  const file = `${import.meta.dir}/../../.synctest/feedback-item.md`;
  await Bun.write(file, "His words: \"reply first\". What drew it: a tool call came first.");
  const handed: Array<{ readonly slug: string; readonly text: string }> = [];
  const result = await invoke(["feedback", "reply-first", file], fakeDaemon({ *addFeedback(item) { handed.push(item); return "2026-11-17T11-30-00-reply-first"; } }));
  expect(handed).toEqual([{ slug: "reply-first", text: "His words: \"reply first\". What drew it: a tool call came first." }]);
  expect(result).toEqual({ stdout: "Added 2026-11-17T11-30-00-reply-first to the skill refinement queue; see it at https://skill-sync.jive.sh/#refinement\n", stderr: "", exitCode: 0 });
});

test("feedback reports a refusal from an older daemon that sends an empty message", async () => {
  const file = `${import.meta.dir}/../../.synctest/feedback-refusal.md`;
  await Bun.write(file, "feedback text");
  const result = await invoke(["feedback", "reply-first", file], fakeDaemon({
    *addFeedback() { return yield* new DaemonFailed({ message: "" }); },
  }));
  expect(result).toEqual({
    stdout: "", stderr: "the skill-sync daemon could not add feedback and returned no reason; check the intake before retrying\n", exitCode: 1,
  });
});

test("retract asks the daemon to retract the item and prints what it did", async () => {
  const asked: string[] = [];
  const result = await invoke(["retract", "2026-12-26T20-38-46-verify-routing"], fakeDaemon({
    *retractFeedback(item) { asked.push(item); return { outcome: "retracted", item, task: "task-1" }; },
  }));
  expect(asked).toEqual(["2026-12-26T20-38-46-verify-routing"]);
  expect(result).toEqual({
    stdout: "Retracted 2026-12-26T20-38-46-verify-routing: the organization withdrew its task task-1 to Skill refinement's retracted end; no step will start for it and nothing was installed.\n",
    stderr: "", exitCode: 0,
  });
});

test("retract prints a refusal's words and fails, and without an item says how to call it", async () => {
  const refused = await invoke(["retract", "never-added"], fakeDaemon({
    *retractFeedback() { return new RetractionRefused({ reason: "notFound", message: "No feedback item never-added was handed over from this machine" }); },
  }));
  expect(refused).toEqual({ stdout: "", stderr: "No feedback item never-added was handed over from this machine\n", exitCode: 1 });
  let asked = 0;
  const usage = await invoke(["retract"], fakeDaemon({ *retractFeedback(item) { asked++; return { outcome: "retracted", item, task: "x" }; } }));
  expect(usage).toMatchObject({ stderr: "usage: skill-sync retract <item>, the id `skill-sync feedback` printed for it\n", exitCode: 1 });
  expect(asked).toBe(0);
});

test("feedback without a slug and a file says how to call it, and asks nothing of the daemon", async () => {
  let asked = 0;
  const result = await invoke(["feedback", "reply-first"], fakeDaemon({ *addFeedback() { asked++; return "x"; } }));
  expect(asked).toBe(0);
  expect(result).toEqual({ stdout: "", stderr: "usage: skill-sync feedback <slug> <file>, a few words naming the item and the file holding it\n", exitCode: 1 });
});

const doc: Watching = {
  state: "watching",
  places: [{
    kind: "google-doc", title: "A Doc", link: "https://example.invalid/d", lastRead: "2026-01-05T09:00:00.000Z", failing: NONE,
    subtabs: [{ path: "Plans › Questions", link: "https://example.invalid/d?tab=a", lastRead: "2026-01-05T09:00:00.000Z", failing: NONE, coveredBy: NONE }],
  }],
};

test("watching prints what the daemon says it watches, a line each", async () => {
  const { stdout, stderr, exitCode } = await invoke(["watching"], fakeDaemon({ *watching() { return { comments: doc, prWatch: { state: "not watching", reason: "no such channel" } }; } }));
  const read = new Date("2026-01-05T09:00:00.000Z").toLocaleString();
  expect({ stdout, stderr, exitCode }).toEqual({
    stdout: `A Doc  read ${read}  https://example.invalid/d\n  Plans › Questions  read ${read}  https://example.invalid/d?tab=a\nPR Watch is not running: no such channel\n`, stderr: "", exitCode: 0,
  });
});

test("watching --json prints the same as JSON", async () => {
  const { stdout, exitCode } = await invoke(["watching", "--json"], fakeDaemon({ *watching() { return { comments: doc, prWatch: { state: "not watching", reason: "no such channel" } }; } }));
  expect(JSON.parse(stdout)).toEqual({ ...doc, prWatch: { state: "not watching", reason: "no such channel" } });
  expect(exitCode).toBe(0);
  expect(JSON.parse((await invoke(["watching", "--json"])).stdout)).toEqual({ state: "nothing set up", prWatch: { state: "nothing set up" } });
});

test("watching says when nothing is set up", async () => {
  expect(await invoke(["watching"])).toEqual({ stdout: "nothing is set up to watch\n", stderr: "", exitCode: 0 });
});

test("watching with no daemon says so, exits 1, and starts none", async () => {
  let started = 0;
  const stopped = fakeDaemon({
    *startDaemon() { started++; },
    *watching() { return yield* new DaemonNotRunning({ message: "ENOENT on the socket" }); },
  });
  for (const args of [["watching"], ["watching", "--json"]]) expect(await invoke(args, stopped)).toEqual({ stdout: "", stderr: "the skill-sync daemon is not running\n", exitCode: 1 });
  expect(started).toBe(0);
});

test.each([
  { name: "posted", replied: { posted: "https://example.invalid/1" }, says: { stdout: "Posted: https://example.invalid/1\n", stderr: "", exitCode: 0 } },
  { name: "still waiting", replied: { waiting: "it is kept" }, says: { stdout: "Not posted yet: it is kept.\n", stderr: "", exitCode: 0 } },
  { name: "refused", replied: { refused: "the plan was rejected" }, says: { stdout: "", stderr: "not posted: the plan was rejected\n", exitCode: 1 } },
])("reply hands the file's words to the daemon, and says when they are $name", async ({ replied, says }) => {
  const handed: Array<{ readonly key: string; readonly text: string }> = [];
  const file = `${import.meta.dir}/../../.synctest/reply-${crypto.randomUUID()}.md`;
  const text = "- **Discord**\n  - I received your message.\n  - The test passed.\n";
  await Bun.write(file, text);
  try {
    expect(await invoke(["reply", "a1", file], fakeDaemon({ *reply(input) { handed.push(input); return replied; } }))).toEqual(says);
    expect(handed).toEqual([{ key: "a1", text }]);
  } finally {
    await Bun.file(file).delete();
  }
});

test.each([
  { name: "no file", args: ["reply", "a1"] },
  { name: "nothing", args: ["reply"] },
  { name: "words in place of a file", args: ["reply", "a1", "some", "words"] },
  { name: "a file that is not there", args: ["reply", "a1", "/not/there"] },
])("reply with $name asks nothing of the daemon and exits 1", async ({ args }) => {
  let asked = 0;
  const { stdout, stderr, exitCode } = await invoke(args, fakeDaemon({ *reply() { asked++; return { posted: "" }; } }));
  expect({ asked, stdout, exitCode }).toEqual({ asked: 0, stdout: "", exitCode: 1 });
  expect(stderr).toMatch(/^(usage: skill-sync reply <comment> <file>|could not read \/not\/there)/);
});


test("watch and unwatch send the selected repository-author pair or Doc to the daemon", async () => {
  const changes: unknown[] = [];
  const daemon = fakeDaemon({ *changeWatch(change) { changes.push(change); return { changed: true, unavailable: Option.none() }; } });
  expect((await invoke(["watch", "pr", "owner/repo", "alice"], daemon)).stdout).toBe("Added watch for owner/repo by alice\n");
  expect((await invoke(["unwatch", "pr", "owner/repo", "alice"], daemon)).stdout).toBe("Removed watch for owner/repo by alice\n");
  expect((await invoke(["unwatch", "doc", "doc-id"], daemon)).stdout).toBe("Removed watch for doc-id\n");
  // With no author named it lists what Tab would offer, and changes nothing.
  await invoke(["watch", "pr", "owner/repo"], daemon);
  expect((await invoke(["watch", "pr", "owner/repo", "alice", "extra"], daemon)).exitCode).toBe(2);
  expect(changes).toEqual([
    { kind: "pr", action: "watch", repository: "owner/repo", author: "alice" },
    { kind: "pr", action: "unwatch", repository: "owner/repo", author: "alice" },
    { kind: "doc", action: "unwatch", document: "doc-id" },
  ]);
});

test("Tab uses the running watch's repository and author pairs and Doc IDs", async () => {
  const read = { lastRead: NONE, failing: NONE };
  const daemon = fakeDaemon({
    *watching() {
      return { prWatch: { state: "nothing set up" }, comments: { state: "watching", places: [
        { kind: "google-doc", title: "A Doc", link: "https://docs.google.com/document/d/doc-id/edit", subtabs: [], ...read },
        { kind: "github-pull-requests", repository: "owner/repo", link: "https://github.com/owner/repo", ...read, authors: [
          { author: "alice", link: "https://github.com/alice", openPullRequests: [], ...read },
          { author: "bob", link: "https://github.com/bob", openPullRequests: [], ...read },
        ] },
      ] } };
    },
  });
  for (const action of ["watch", "unwatch"]) {
    expect((await invoke(["--compgen", action, "pr", "own"], daemon)).stdout).toBe("owner/repo\n");
    expect((await invoke(["--compgen", action, "pr", "OWNER/REPO", "b"], daemon)).stdout).toBe("bob\n");
    expect((await invoke(["--compgen", action, "pr", "owner/elsewhere", ""], daemon)).stdout).toBe("");
  }
  expect((await invoke(["--compgen", "unwatch", "doc", "doc"], daemon)).stdout).toBe("doc-id\n");
});

test("watch and unwatch slack send the channel ID to the daemon", async () => {
  const changes: unknown[] = [];
  const daemon = fakeDaemon({ *changeWatch(change) { changes.push(change); return { changed: true, unavailable: Option.none() }; } });
  expect((await invoke(["watch", "slack", "https://workspace.slack.com/archives/C123"], daemon)).stdout)
    .toBe("Added watch for Slack channel C123\n");
  expect((await invoke(["unwatch", "slack", "C123"], daemon)).stdout).toBe("Removed watch for Slack channel C123\n");
  expect((await invoke(["watch", "slack", "D123"], daemon)).exitCode).toBe(2);
  expect((await invoke(["watch", "slack", "C123", "project"], daemon)).exitCode).toBe(2);
  expect(changes).toEqual([
    { action: "watch", kind: "slack", channel: "C123" },
    { action: "unwatch", kind: "slack", channel: "C123" },
  ]);
});

test("watch harness sends the name of the harness that answers from then on", async () => {
  const changes: unknown[] = [];
  const daemon = fakeDaemon({ *changeWatch(change) { changes.push(change); return { changed: changes.length === 1, unavailable: Option.none() }; } });
  expect((await invoke(["watch", "harness", "reviewer"], daemon)).stdout).toBe("New conversations now go to harness reviewer\n");
  expect((await invoke(["watch", "harness", "reviewer"], daemon)).stdout).toBe("New conversations already go to harness reviewer\n");
  for (const args of [["watch", "harness"], ["watch", "harness", "a", "b"]]) expect((await invoke(args, daemon)).exitCode).toBe(2);
  expect(changes).toEqual(Array.from({ length: 2 }, () => ({ action: "watch", kind: "harness", harness: "reviewer" })));
});

const since = new Date(dispatchRule.changedAt * 1000).toLocaleString();

test("flag show prints each rule, whether it is on, each variant's share, and why a variant cannot run here", async () => {
  expect(await invoke(["flag", "show"])).toEqual({
    stdout: `skill-sync-dispatch-v1  on since ${since}\n`
      + "  t3      100%\n"
      + "  native    0%\n"
      + "  custom    0%  cannot run here, so its share goes to t3: no configured inference subscription can run on this machine\n",
    stderr: "",
    exitCode: 0,
  });
  expect((await invoke(["flag", "show"], fakeDaemon({ *flags() { return []; } }))).stdout)
    .toBe("No flag rules: this machine's comment watch is not running, or it runs no experiment\n");
});

test("only a split can change dispatch, and switchable flags still accept on and off", async () => {
  const changes: FlagChange[] = [];
  const daemon = fakeDaemon({
    *changeFlag(change) {
      changes.push(change);
      return { flag: { ...dispatchRule, on: change.kind === "turn" ? change.on : dispatchRule.on, split: change.kind === "split" ? [...change.split, { variant: "native", percent: 0 }] : dispatchRule.split, unavailable: [] } };
    },
  });
  for (const action of ["on", "off"]) {
    const refused = await invoke(["flag", action, "skill-sync-dispatch-v1"], daemon);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("always on");
    expect((await invoke(["flag", action, "other"], daemon)).exitCode).toBe(0);
  }
  expect(await invoke(["flag", "split", "skill-sync-dispatch-v1", "t3=50", "custom=50"], daemon)).toEqual({
    stdout: `skill-sync-dispatch-v1  on since ${since}\n  t3       50%\n  custom   50%\n  native    0%\n`, stderr: "", exitCode: 0,
  });
  expect(changes).toEqual([
    { kind: "turn", flag: "other", on: true },
    { kind: "turn", flag: "other", on: false },
    { kind: "split", flag: "skill-sync-dispatch-v1", split: [{ variant: "t3", percent: 50 }, { variant: "custom", percent: 50 }] },
  ]);
});

test("a flag change the daemon refuses prints why alone on stderr and exits 1", async () => {
  const refusing = fakeDaemon({ *changeFlag() { return { refused: "the shares add up to 90%, not 100%" }; } });
  expect(await invoke(["flag", "split", "skill-sync-dispatch-v1", "t3=60", "native=30"], refusing)).toEqual({
    stdout: "", stderr: "not changed: the shares add up to 90%, not 100%\n", exitCode: 1,
  });
});

test.each([
  { name: "no shares", args: ["flag", "split", "skill-sync-dispatch-v1"] },
  { name: "a share with no percent", args: ["flag", "split", "skill-sync-dispatch-v1", "t3"] },
  { name: "a share that is not a number", args: ["flag", "split", "skill-sync-dispatch-v1", "t3=half"] },
  { name: "words after the flag", args: ["flag", "on", "skill-sync-dispatch-v1", "now"] },
])("a flag command with $name says how to call it, asks nothing of the daemon and exits 2", async ({ args }) => {
  let asked = 0;
  const result = await invoke(args, fakeDaemon({ *changeFlag() { asked++; return { flag: dispatchRule }; } }));
  expect({ asked, exitCode: result.exitCode }).toEqual({ asked: 0, exitCode: 2 });
});

test("Tab offers dispatch only for split", async () => {
  expect((await invoke(["--compgen", "flag", "split", "skill"])).stdout).toBe("skill-sync-dispatch-v1\n");
  for (const action of ["on", "off"]) expect((await invoke(["--compgen", "flag", action, "skill"])).stdout).toBe("");
  expect((await invoke(["--compgen", "flag", ""])).stdout.split("\n").filter((line) => line !== "").map((line) => line.split("\t")[0])).toEqual(["off", "on", "show", "split"]);
});

test.each([
  { kind: "jira", given: "https://ORG.atlassian.net/browse/APP", link: "https://org.atlassian.net/projects/APP", other: "https://github.com/orgs/org/projects/3" },
  { kind: "linear", given: "https://linear.app/team/project/name-abcdef123456/issues", link: "https://linear.app/team/project/abcdef123456", other: "https://org.atlassian.net/projects/APP" },
  { kind: "github-projects", given: "https://github.com/orgs/org/projects/3/views/9", link: "https://github.com/orgs/org/projects/3", other: "https://github.com/org/repo" },
  { kind: "figma", given: "https://figma.com/design/AbCdEf123456/Checkout-flow?node-id=1-2&t=x", link: "https://www.figma.com/design/AbCdEf123456", other: "https://www.figma.com/design/AbCdEf123456/branch/GhIj789/Checkout-flow" },
])("watch $kind and unwatch $kind send a normalized link to the daemon, and refuse any other", async ({ kind, given, link, other }) => {
  const changes: unknown[] = [];
  const daemon = fakeDaemon({ *changeWatch(change) { changes.push(change); return { changed: true, unavailable: Option.none() }; } });
  expect((await invoke(["watch", kind, given], daemon)).exitCode).toBe(0);
  expect((await invoke(["unwatch", kind, given], daemon)).exitCode).toBe(0);
  for (const args of [["watch", kind, other], ["watch", kind, given, "p"], ["unwatch", kind, other]]) expect((await invoke(args, daemon)).exitCode).toBe(2);
  expect(changes).toEqual([{ action: "watch", kind, link }, { action: "unwatch", kind, link }]);
});
