import { mkdirSync, type FSWatcher } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { autoUpgrade, exitWhenUninstalled } from "jive-abstract-library";
import { Effect, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { workflowDirectory, workflowReply } from "../internal/workflows";
import { name, version } from "../../package.json";
import {
  CONFIG_PATH, RETIRED_MACHINE_KEY_PATH, SKILLS_REPOSITORY_CLONES, TOKEN_PATH, deleteToken, loadSettings, loadStates, loadToken, saveStates, saveToken,
  settingsProblem, stateFor, type Config, type Settings,
} from "../internal/config";
import { deleteRetiredMachineKey, readRetiredMachineKey } from "../internal/machine";
import { jiveMachine, type JiveMachine } from "../internal/jive-daemon";
import { serve, type ControlRequest, type Reply } from "../internal/control";
import { runWhileSettingsRefused } from "../internal/settings-refusal";
import { describe, register } from "../internal/folders";
import {
  authHeaders, claimSignInRequest, describeNoSession, fetchServer, isServiceWait, openSignInRequest, ServiceRefused, SessionEnded, signInClaimSignature,
  SessionRefused, startMachineSession, TokenOfAnotherMachine, TokenRejected, WaitingForService, type SessionStartFailure,
} from "../internal/server";
import { describeWait, ServiceBackoff } from "../internal/service-backoff";
import { describeListFailure, SyncOutage } from "../internal/sync-outage";
import { describeActivity, isQuiet, type FileSync, type Report } from "../internal/file-sync";
import { lastSyncThroughService, serviceFileSync } from "../internal/sync";
import { checkedAddress, GitSkillsRepository, RemoteGitFailed, repositoryRemote, sshCommandFor } from "../internal/git-sync";
import { readSkillsRepository, reportSkillsRepositoryHead } from "../internal/skills-repository";
import { watchSyncedFiles } from "../internal/synced-files-watch";
import { settingsReload, watchSettingsFile } from "../internal/settings-file-watch";
import { checkSkillToAdd } from "../internal/skill-check";
import { writeGlobalInstructions } from "../internal/global-instructions";
import { detectFolders, readUsage } from "../internal/agents";
import { findCommand } from "../internal/agents/command";
import { claude } from "../internal/agents/claude";
import { extensionBinaries } from "../internal/agents/codex";
import { locateSkillCopy } from "../internal/skill-refinement/paths";
import { describeSubscriptions, ensureInferenceSubscriptions, orderBeforeTheSetting } from "../internal/writer/subscriptions";
import { startSkillRefinement, type NotRunning, type SkillRefinementRunner } from "../internal/skill-refinement/service";
import { describeRetraction, RetractionRefused } from "../internal/skill-refinement/feedback/retraction";
import { managedDaemon } from "../internal/skill-refinement/managed-daemon";
import { GoogleDocs } from "../internal/comment-watch/google-docs";
import { FlagChange } from "../internal/comment-watch/flags/interface";
import { readWatchSettings, type WatchChange } from "../internal/comment-watch/settings";
import { changeWatchSettings, readPrSettings } from "../internal/watch-settings";
import { startHarnessCommands, type HarnessCommands } from "../internal/harness-commands/host";
import { startPrWatch, type PrWatch } from "../internal/pr-watch/host";
import { CommentNotice } from "../internal/comment-watch/notice";
import { Schema as WireSchema } from "effect";
import { startCommentWatch, startedCommentWatch, type CommentWatch } from "../internal/comment-watch/service";
import { replaceSlackTokens, slackBotOf } from "../internal/slack/bot";
import { slackTokenFile } from "../internal/slack/app";
import { discordBotOf, saveBotToken } from "../internal/discord/bot";
import { botTokenFile } from "../internal/discord/token-file";
import { FigmaSignIns, figmaGrantFile } from "../internal/comment-watch/source/figma-file/oauth";
import {
  DAEMON_VERSION_HEADER, isMachineId, type DaemonMessage, type FolderPrefs, type FolderState, type HubToDaemon, type ListedSkill,
  type Refinement, type SlackTokens,
} from "../internal/wire";

/**
 * Keeps every enabled skills folder on this machine identical to every other machine's.
 *
 * Folders are detected: the skills folders each agent reads (`AGENT_SKILLS`, `detectFolders`). Which of them sync, and the one list of skills that syncs in all of them, are
 * held by the server and changed from the dashboard, so they survive a reinstall and apply the moment
 * they change. A skill not on the list is never pushed or pulled.
 *
 * The daemon holds a WebSocket to the service's hub. That connection is how the dashboard knows this
 * machine is running, how a preference change arrives, and how a write from another machine triggers a
 * cycle here at once. Polling stays as the fallback: every 5 minutes while connected, every 30 seconds
 * while not, so a dropped connection costs latency and never correctness.
 *
 * `skill-sync login` asks the daemon, over the control socket, to sign in (`login`); once a passkey approves it, this
 * process claims the token from the server and keeps it in `~/.jive/skill-sync-token.json` (`TOKEN_PATH`). A
 * daemon that starts and finds that file is signed in, so a restart, a reboot or an upgrade needs no
 * sign-in. Signing out, or the server rejecting the token, deletes the file.
 *
 * Every minute it also reads each Claude, Codex and Grok account on the machine (`readUsage`): who it is
 * and its plan limits, asked of the tool's own CLI at most every five minutes, and this machine's use of
 * it, from the files the tool writes. It sends them over the same connection when they change, for the
 * dashboard. No credential is read or sent: the CLIs make the authenticated calls.
 *
 * It runs this machine's skill refinement workflow (`startSkillRefinement`): Alex's feedback, handed over with
 * `skill-sync feedback`, becomes tested changes to the synced skills. It reports the workflow's queue and runs to the hub for
 * the dashboard's Skill refinement tab, and takes that tab's limit changes.
 *
 * On a machine whose settings name somewhere to watch (`commentWatch` in `~/.jive/skill-sync.jsonc`), it also runs the comment
 * watch (`startCommentWatch`): each new comment left there is queued once, and each reply to one is posted once. Where the
 * settings hold a `pullRequestWatch` rule, it runs PR Watch beside it (`startPrWatch`), a workflow of its own. Where
 * they define a Slack harness, it answers the commands that harness's agent posts in its channel (`startHarnessCommands`).
 *
 * It keeps itself on the latest published version (`autoUpgrade`): every 5 minutes it asks the package
 * manager that installed it whether a newer one is out, installs it the same way, and is restarted on it.
 */

const POLL_CONNECTED_MS = 5 * 60_000;
const POLL_DISCONNECTED_MS = 30_000;
/** Long enough that an editor's write-rename-write lands as one cycle, short enough to feel immediate. */
const SETTLE_MS = 1_000;
const PING_MS = 30_000;
/** No pong for this long means the connection is dead even if the socket has not noticed. */
const PONG_TIMEOUT_MS = 75_000;
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;
/** How often this machine's use is read from local files; account limits are asked of the CLIs less often (`ACCOUNT_READ_MS`). */
const USAGE_READ_MS = 60_000;
/** How often a sign-in asks the server whether a passkey has approved it; the server says when it expired. */
const SIGN_IN_CLAIM_MS = 2_000;
/** How often the skill refinement workflow's runs and limits are read for the dashboard; sent only when they changed. */
const REFINEMENT_REPORT_MS = 60_000;
/** A hub message over this is refused by the platform (1 MiB); the dashboard is told the figures are too big instead. */
const MAX_REFINEMENT_MESSAGE_BYTES = 900_000;

exitWhenUninstalled();

/** How often a daemon refused for its settings checks whether they were fixed. */
const SETTINGS_RECHECK_MS = 10_000;

// A settings file the daemon cannot use never stops upgrades: it keeps upgrading, answers every request with what to fix,
// and exits with 1 once the file is fixed, so the service manager starts it again on the fixed file.
const settingsRefusal = settingsProblem();
if (settingsRefusal !== undefined) {
  const serving = await runWhileSettingsRefused({
    refusal: settingsRefusal, serve, upgrade: () => autoUpgrade({ packageName: name, maybeCommandPath: Option.none() }), recheck: settingsProblem,
    restart: () => process.exit(1), recheckMs: SETTINGS_RECHECK_MS,
  });
  if (!serving) {
    console.log("another skill-sync daemon is already running for this user; standing down");
    process.exit(0);
  }
  await new Promise<never>(() => undefined);
}
const settings: Settings = loadSettings()!;
const states = loadStates();
/**
 * This machine's identity on the service: its Jive machine key, which jive-daemon keeps and signs with. Asked for when
 * the first session starts, not at boot, so a missing or old jive-daemon is reported where a person looks: the sign-in.
 */
let machine: JiveMachine | undefined;
async function machineKey(): Promise<JiveMachine> {
  machine ??= await jiveMachine(homedir());
  return machine;
}
/**
 * The machine's ID as the service said it when the session started, or as the hub said after a rename on the dashboard:
 * for log lines and the skill refinement worker's label, so people never see the key in its place.
 */
let machineId: string | undefined;

/**
 * A rename on the dashboard. The skill refinement worker reads the ID at every turn, so its next turn already runs as
 * the new ID; a turn in progress finishes under the old one.
 */
function renamed(id: string): void {
  if (id === machineId) return;
  console.log(`renamed on the dashboard from ${machineId ?? "no ID"} to ${id}: skill refinement's next turn runs as ${id}`);
  machineId = id;
}

/** Every request to the service, from any session, waits on this after the service refused one for its load or its fault. */
const serviceBackoff = new ServiceBackoff();

/** The folders whose syncs fail, so a cause is logged once when it starts and once when every folder syncs again. */
const syncOutage = new SyncOutage();

/** The device token a sign-in gave, while signed in: it only starts sessions (`MachineSessionRequest`). */
let deviceToken: string | undefined;
/** Set while a session runs: its token, never the device token. Everything that talks to the server reads it; signing out clears it. */
let session: Config | undefined;
/** The signed-in config, for code that only runs during a session. */
function current(): Config {
  if (session === undefined) throw new Error("not signed in");
  return session;
}

/** What was last registered, so registration is repeated only when a folder or skill appears or goes. */
let registered = "";
/** The enabled folders, each with the synced list. */
let prefs = new Map<string, ReadonlySet<string>>();
const watchers = new Map<string, FSWatcher>();

// ── Folders ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Reports this machine's folders and skills, and adopts the server's answer for what syncs. The server takes it
 * only from a token issued to the machine this one is configured as, so the session's first registration is
 * where that is known.
 */
async function registerFolders(): Promise<void> {
  const config = current();
  const request = describe(config);
  const folders = await register(config, request);
  applyPrefs(folders);
  registered = JSON.stringify(request);
}

/** True when a folder or a skill has appeared or gone since the last registration. */
const registrationStale = (): boolean => JSON.stringify(describe(current())) !== registered;

function applyPrefs(folders: ReadonlyArray<FolderPrefs>): void {
  // Only folders this machine still has. The hub can hold a stale list — it answers a reconnect before
  // the next registration — and creating a listed folder whose agent home is gone would bring it back.
  const present = new Set(detectFolders());
  const next = new Map(folders.filter((folder) => present.has(folder.path))
    .map((folder) => [folder.path, new Set(folder.skills)] as const));
  for (const [folder, watcher] of watchers) {
    if (!next.has(folder)) {
      watcher.close();
      watchers.delete(folder);
    }
  }
  // An unticked folder leaves no trace of syncing: its state goes, so the state file lists only folders
  // that sync, and ticking it again starts it fresh.
  // Covers folders with state from an earlier run too, not only ones this run was syncing.
  const stopped = [...new Set([...prefs.keys(), ...Object.keys(states)])].filter((folder) => !next.has(folder));
  for (const folder of stopped) {
    delete states[folder];
    syncOutage.stopped(folder);
    console.log(`stopped syncing ${folder}`);
  }
  if (stopped.length > 0) saveStates(states);
  for (const folder of next.keys()) {
    if (watchers.has(folder)) continue;
    mkdirSync(folder, { recursive: true });
    watchers.set(folder, watchSyncedFiles({ folder, exclude: settings.exclude, settleMs: SETTLE_MS, onSettled: () => void runCycle() }));
  }
  const changed = JSON.stringify([...next].map(([path, skills]) => [path, [...skills].sort()]))
    !== JSON.stringify([...prefs].map(([path, skills]) => [path, [...skills].sort()]));
  prefs = next;
  if (!changed) return;
  for (const [folder, skills] of prefs) console.log(`syncing ${folder}: ${[...skills].sort().join(", ") || "no skills"}`);
  if (prefs.size === 0) console.log("syncing no folders");
  void runCycle();
}

// ── Hub connection ──────────────────────────────────────────────────────────────────────────────────

let socket: WebSocket | undefined;
let reportingSession = new AbortController();
reportingSession.abort();
let lastPong = 0;
let reconnectDelay = RECONNECT_MIN_MS;
/** What the hub was last told about each folder (state and detail), so only changes are sent. */
const reported = new Map<string, string>();

function connect(): void {
  if (session === undefined) return;
  const config = session;
  const url = `${config.endpoint.replace(/^http/, "ws")}/daemon`;
  // Bun's WebSocket takes headers; the browser's does not, which is why the token can travel this way.
  // The version goes with it: an upgrade restarts the daemon, so each connection runs exactly one version.
  const ws = new WebSocket(url, { headers: authHeaders(config, { [DAEMON_VERSION_HEADER]: version }) } as unknown as string[]);
  ws.onopen = () => {
    if (session !== config) { ws.close(); return; }
    reportingSession.abort();
    reportingSession = new AbortController();
    socket = ws;
    lastPong = Date.now();
    reconnectDelay = RECONNECT_MIN_MS;
    console.log("connected to the hub");
    // Whatever the hub last heard from a previous connection is stale until re-sent.
    reported.clear();
    // A folder whose syncs are failing stays so on the dashboard until one succeeds.
    for (const folder of prefs.keys()) {
      const maybeDetail = syncOutage.detailFor(folder);
      if (Option.isSome(maybeDetail)) report(folder, "attention", maybeDetail.value);
      else report(folder, "idle");
    }
    reportedUsage = "";
    reportUsage();
    reportedRefinement = "";
    void reportRefinement();
    reportWorkflows();
    reportSlackBot();
    void reportDiscordBot().catch((cause) => console.error(`discord: the bot could not be checked: ${describeError(cause)}`));
  };
  ws.onmessage = (event) => {
    const data = String(event.data);
    if (data === "pong") {
      lastPong = Date.now();
      return;
    }
    const message = JSON.parse(data) as HubToDaemon;
    if (message.type === "workflowActivityRequest" && socket === ws && session === config) {
      void useWatch(async watch => {
        if (socket !== ws || session !== config || ws.readyState !== WebSocket.OPEN) return;
        const directory = await directoryFor(config, watch);
        const frame = await directory.activityMessage(message, (await currentHarnessCommands).platform);
        if (frame && socket === ws && session === config && ws.readyState === WebSocket.OPEN) ws.send(frame);
      }).catch(() => console.error("Workflow activity could not be read."));
      return;
    }
    if (message.type === "workflowRequest" && socket === ws && session === config) {
      void useWatch(async watch => {
        if (socket !== ws || session !== config || ws.readyState !== WebSocket.OPEN) return;
        const result = await workflowReply(await directoryFor(config, watch), message);
        if (result && socket === ws && session === config && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(result));
        }
      }).catch(() => console.error("Workflow request could not be confirmed."));
      return;
    }
    if (message.type === "commentEvent" && socket === ws && session === config && WireSchema.is(CommentNotice)(message)) {
      void useWatch(async watch => {
        if (!watch.receive) return;
        await watch.receive(message);
        if (socket === ws && session === config && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "commentAck", id: message.id } satisfies DaemonMessage));
        }
      }).catch(() => console.error("A comment notification could not be processed. The hub will retry it."));
    }
    if (message.type === "prefs") applyPrefs(message.folders);
    if (message.type === "changed") void runCycle();
    if (message.type === "setLimit") setRefinementLimit(message);
    if (message.type === "setSlackTokens") setSlackTokens(message);
    if (message.type === "setDiscordBotToken") setDiscordBotToken(message.token);
    if (message.type === "renamed" && socket === ws && session === config && isMachineId(message.id)) renamed(message.id);
    if (message.type === "figmaAuthorized" && socket === ws && session === config && typeof message.state === "string" && typeof message.code === "string") {
      answerFigmaAuthorized(ws, message);
    }
  };
  ws.onclose = () => {
    if (socket === ws) {
      reportingSession.abort();
      socket = undefined;
    }
    // Only the session that opened it reconnects: after a sign-out, or a sign-in with a new token, this
    // socket belongs to nobody.
    if (session !== config) return;
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  };
  ws.onerror = () => {
    // `onclose` follows and schedules the reconnect.
  };
}

setInterval(() => {
  if (socket === undefined) return;
  if (Date.now() - lastPong > PONG_TIMEOUT_MS) {
    console.error("hub connection went quiet; reconnecting");
    socket.close();
    return;
  }
  socket.send("ping");
}, PING_MS);

function report(folder: string, state: FolderState, detail?: string, activity?: string): void {
  const key = `${state}|${detail ?? ""}`;
  if (reported.get(folder) === key && activity === undefined) return;
  if (socket === undefined) return;
  const message: DaemonMessage = {
    type: "status",
    folder,
    state,
    ...(detail === undefined ? {} : { detail }),
    ...(activity === undefined ? {} : { activity }),
  };
  socket.send(JSON.stringify(message));
  reported.set(folder, key);
}

/** The usage the hub last heard, so it is sent again only when a number changes. */
let reportedUsage = "";

/** True while a reading runs: a CLI can take seconds to answer, and two readings at once would ask it twice. */
let readingUsage = false;

/** Sends every account's usage to the hub when it differs from what was last sent. */
async function reportUsage(): Promise<void> {
  if (socket === undefined || readingUsage) return;
  readingUsage = true;
  let message: DaemonMessage;
  try {
    message = { type: "usage", accounts: await readUsage() };
  } catch (cause) {
    // Only an unreadable home directory gets here; each account's own failure is reported as `unknown`.
    console.error(`could not read account usage: ${cause instanceof Error ? cause.message : String(cause)}`);
    return;
  } finally {
    readingUsage = false;
  }
  const text = JSON.stringify(message);
  // The socket can have closed, or been replaced, while the CLIs ran.
  if (text === reportedUsage || socket === undefined) return;
  socket.send(text);
  reportedUsage = text;
}

setInterval(reportUsage, USAGE_READ_MS);

// ── Skill refinement ────────────────────────────────────────────────────────────────────────────────

/** The workflow running here, or why it is not; it runs whether or not the machine is signed in. */
let refinement: SkillRefinementRunner | NotRunning = { notRunning: "starting" };
/** What the hub last heard about it, so it is sent again only when something the dashboard draws changed. */
let reportedRefinement = "";

/** Sends the workflow's state and figures to the hub when they differ from what was last sent. */
async function reportRefinement(): Promise<void> {
  if (socket === undefined) return;
  const runner = refinement;
  let state: Refinement;
  try {
    state = "notRunning" in runner ? { state: "notRunning", reason: runner.notRunning } : { state: "running", data: await runner.pageData() };
  } catch (cause) {
    console.error(`skill refinement: could not read its runs and limits: ${describeError(cause)}`);
    return;
  }
  let text = JSON.stringify({ type: "refinement", refinement: state } satisfies DaemonMessage);
  if (text.length > MAX_REFINEMENT_MESSAGE_BYTES) {
    console.error(`skill refinement: its report for the dashboard is ${text.length} bytes, over the hub's limit; sending only that it is too big`);
    text = JSON.stringify({ type: "refinement", refinement: { state: "notRunning", reason: `its report for the dashboard (${text.length} bytes) is too big to send` } } satisfies DaemonMessage);
  }
  if (text === reportedRefinement || socket === undefined) return;
  socket.send(text);
  reportedRefinement = text;
}

setInterval(reportRefinement, REFINEMENT_REPORT_MS);

/** A limit set on the dashboard's Skill refinement tab for this machine. */
function setRefinementLimit(change: Extract<HubToDaemon, { type: "setLimit" }>): void {
  const runner = refinement;
  if ("notRunning" in runner) {
    console.error(`skill refinement: a ${change.limit} limit came from the dashboard, but the workflow is not running here: ${runner.notRunning}`);
    return;
  }
  runner.setLimit({ workflow: change.workflow, limit: change.limit, value: change.value }).then(
    () => reportRefinement(),
    (cause) => console.error(`skill refinement: the dashboard's ${change.limit} limit for ${change.workflow} was not set: ${describeError(cause)}`),
  );
}

/** The synced list, for the workflow's install guard: the same answer `skill-sync list` gives, from this process. */
async function syncedSkills(): Promise<ReadonlyArray<ListedSkill>> {
  const config = session;
  if (config === undefined) throw new Error(signedOutMessage());
  return await (await currentFileSync(config)).listSkills();
}

/** Hands a feedback item to the workflow, for `skill-sync feedback`. */
function addFeedback(item: { readonly slug: string; readonly text: string }, reply: Reply): void {
  const runner = refinement;
  if ("notRunning" in runner) {
    reply.send({ type: "error", message: `skill refinement is not running on this machine: ${runner.notRunning}` });
    return;
  }
  runner.addFeedback(item).then(
    (id) => {
      console.log(`skill refinement: feedback ${id} added`);
      reply.send({ type: "feedbackAdded", id });
    },
    (cause) => reply.send({ type: "error", message: describeError(cause) }),
  );
}

/** Retracts a feedback item handed over by mistake, for `skill-sync retract`, recorded as this machine's. */
function retractFeedback(item: string, reply: Reply): void {
  const runner = refinement;
  if ("notRunning" in runner) {
    reply.send({ type: "error", message: `skill refinement is not running on this machine, so nothing was retracted: ${runner.notRunning}` });
    return;
  }
  runner.retractFeedback({ item, by: machineId ?? hostname() }).then(
    (done) => {
      if (done instanceof RetractionRefused) {
        console.log(`skill refinement: feedback ${item} not retracted: ${done.message}`);
        reply.send({ type: "retractionRefused", reason: done.reason, message: done.message });
        return;
      }
      console.log(`skill refinement: ${describeRetraction(done)}`);
      reply.send({ type: "feedbackRetracted", outcome: done });
    },
    (cause) => reply.send({ type: "error", message: `${item} was not retracted: ${describeError(cause)}` }),
  );
}

// ── The watches ───────────────────────────────────────────────────────────────────────────────────

/** A request to the service as this machine, in the session running when it is sent. */
const skillSyncService = async (path: string, init: RequestInit = {}): Promise<Response> => {
  if (session === undefined) throw new Error(signedOutMessage());
  return await fetchServer(session, path, init);
};

const watchOptions = {
  skillSync: skillSyncService,
  home: homedir(), settingsFile: CONFIG_PATH,
  claudeCommand: findCommand({ name: "claude", home: homedir(), also: [join(homedir(), ".claude", "local", "claude")] }),
  /** Comment watch hands the feedback a comment gives to this machine's skill refinement, as `skill-sync feedback` does. */
  handOverFeedback: async (item: { readonly arrived: Date; readonly slug: string; readonly text: string }): Promise<string> => {
    const runner = refinement;
    if ("notRunning" in runner) throw new Error(`skill refinement is not running on this machine: ${runner.notRunning}`);
    return await runner.addFeedback(item);
  },
};
const googleDocs = new GoogleDocs(watchOptions);

function answerGoogleRequest(event: Effect.Effect<Parameters<Reply["send"]>[0], string, HttpClient.HttpClient>, reply: Reply): void {
  void Effect.runPromise(Effect.provide(Effect.result(event), FetchHttpClient.layer)).then(
    (result) => reply.send(result._tag === "Success" ? result.success : { type: "error", message: result.failure }),
    (cause) => reply.send({ type: "error", message: describeError(cause) }),
  );
}

let startWatches: () => void = () => undefined;
const mayStart = new Promise<void>((resolve) => { startWatches = resolve; });
let currentWatch = startedCommentWatch(mayStart.then(() => startCommentWatch(watchOptions))).started;
/** PR Watch runs beside comment watch: neither knows of the other, and one that cannot start leaves the other running. */
const runPrWatch = (): Promise<PrWatch> => startPrWatch({ ...watchOptions, settings: readPrSettings(CONFIG_PATH) });
let currentPrWatch = mayStart.then(runPrWatch);
/** What an agent in Slack posts to its harness's channel reaches the workflows as an MCP client's requests do. */
const runHarnessCommands = (): Promise<HarnessCommands> => startHarnessCommands({
  home: watchOptions.home, settingsFile: CONFIG_PATH,
  workflows: () => {
    const config = session;
    return config === undefined || machineId === undefined ? undefined
      : { machineId, use: (work) => useWatch(async (watch) => work(await directoryFor(config, watch))) };
  },
});
let currentHarnessCommands = mayStart.then(runHarnessCommands);
let edited: Promise<void> = Promise.resolve();
const activeWatchRequests = new Set<Promise<unknown>>();

async function useWatch<A>(use: (watch: CommentWatch) => Promise<A>): Promise<A> {
  await edited;
  const request = currentWatch.then(use);
  activeWatchRequests.add(request);
  try {
    return await request;
  } finally {
    activeWatchRequests.delete(request);
  }
}

/** Collect declarations from the running platform instances, including after a settings reload. */
async function directoryFor(config: Config, watch: CommentWatch) {
  const prWatch = await currentPrWatch;
  return workflowDirectory(config.machineKey, [
    ...(watch.workflows ? [watch.workflows] : []),
    ...(prWatch.workflows ? [prWatch.workflows] : []),
    ...("notRunning" in refinement ? [] : [refinement.workflows]),
  ]);
}

function reportWorkflows(): void {
  const config = session;
  const ws = socket;
  if (!config || ws?.readyState !== WebSocket.OPEN) return;
  void useWatch(async watch => {
    const directory = await directoryFor(config, watch);
    const harness = await currentHarnessCommands;
    if (socket !== ws || session !== config || ws.readyState !== WebSocket.OPEN) return;
    ws.send(directory.catalogMessage(harness.declaredWorkflows));
  }).catch(() => console.error("Could not announce the workflows on this machine."));
}

/**
 * Stops both watches once what they are doing is done, and starts them again on what the settings and credentials say now. The
 * harness commands stop first: one in progress may wait for this very restart, and is run again after it.
 */
async function restartWatches(previous: CommentWatch): Promise<void> {
  await Effect.runPromise(readWatchSettings(CONFIG_PATH));
  settingsFileReload.restarted();
  await (await currentHarnessCommands).stop();
  await Promise.allSettled(activeWatchRequests);
  await Promise.all([previous.stop?.(), (await currentPrWatch).stop?.()]);
  currentWatch = startedCommentWatch(startCommentWatch(watchOptions)).started;
  currentPrWatch = runPrWatch();
  currentHarnessCommands = runHarnessCommands();
  reportWorkflows();
}

/** A hand edit to the settings file applies as a watch command's does. */
const settingsFileReload = settingsReload({ file: CONFIG_PATH, startProblem: settingsProblem, restartWatches: async () => restartWatches(await currentWatch) });

function changeWatch(change: WatchChange, reply: Reply): void {
  const edit = edited.then(async () => {
    const previous = await currentWatch;
    const changed = await Effect.runPromise(changeWatchSettings(CONFIG_PATH, change));
    // A repeat also retries a reload that previously failed.
    const reload = changed || previous.notWatching !== null || (await currentPrWatch).watching().state === "not watching";
    if (reload) await restartWatches(previous);
    const state = await currentWatch;
    const unavailable = state.notWatching !== null && (await state.watching()).state === "not watching" ? state.notWatching : null;
    reply.send({ type: "watchChanged", changed, unavailable });
  });
  edited = edit.catch((cause) => {
    reply.send({ type: "error", message: describeError(cause) });
  });
}

let slackReport = 0;

function reportSlackBot(): void {
  const report = ++slackReport;
  void Effect.runPromise(Effect.provide(
    Effect.gen(function* () {
      const { comments: { slack } } = yield* readWatchSettings(CONFIG_PATH);
      return yield* slackBotOf({ client: yield* HttpClient.HttpClient, slack, tokenFile: slackTokenFile(watchOptions.home, slack) });
    }),
    FetchHttpClient.layer,
  )).then((bot) => {
    if (report === slackReport) socket?.send(JSON.stringify({ type: "slackBot", bot } satisfies DaemonMessage));
  }).catch(() => console.error("Slack could not verify the tokens"));
}

function setSlackTokens(tokens: SlackTokens): void {
  edited = edited.then(async () => {
    const bot = await Effect.runPromise(Effect.provide(
      Effect.gen(function* () {
        const { comments: { slack } } = yield* readWatchSettings(CONFIG_PATH);
        return yield* replaceSlackTokens({
          client: yield* HttpClient.HttpClient, slack, file: slackTokenFile(watchOptions.home, slack),
          tokens, restart: async () => restartWatches(await currentWatch),
        });
      }),
      FetchHttpClient.layer,
    ));
    slackReport++;
    socket?.send(JSON.stringify({ type: "slackBot", bot } satisfies DaemonMessage));
  }).catch(() => console.error("Slack could not update the comment watch"));
}

const discordTokenFile = botTokenFile(watchOptions.home);

/** Tells the hub who the kept Discord bot token belongs to, as Discord says now; never the token. */
async function reportDiscordBot(): Promise<void> {
  const bot = await Effect.runPromise(Effect.provide(
    Effect.gen(function* () { return yield* discordBotOf({ client: yield* HttpClient.HttpClient, tokenFile: discordTokenFile }); }),
    FetchHttpClient.layer,
  ));
  if (bot.state === "invalid") console.error(`discord: the kept bot token does not work: ${bot.reason}`);
  socket?.send(JSON.stringify({ type: "discordBot", bot } satisfies DaemonMessage));
}

/** A Discord bot token from the dashboard: kept beside the other credentials, checked, and read by a restarted comment watch. */
function setDiscordBotToken(token: string): void {
  const saved = Effect.runSync(Effect.result(saveBotToken({ file: discordTokenFile, token })));
  if (saved._tag === "Failure") {
    console.error(`discord: the bot token from the dashboard was not kept: ${saved.failure}`);
    socket?.send(JSON.stringify({ type: "discordBot", bot: { state: "invalid", reason: saved.failure } } satisfies DaemonMessage));
    return;
  }
  console.log(`discord: kept the bot token from the dashboard in ${discordTokenFile}`);
  void reportDiscordBot().catch((cause) => console.error(`discord: the bot could not be checked: ${describeError(cause)}`));
  // The watch reads which bot it is as it starts.
  edited = edited.then(async () => restartWatches(await currentWatch)).catch((cause) => console.error(`discord: the comment watch did not restart: ${describeError(cause)}`));
}

const figmaFile = figmaGrantFile(watchOptions.home);
/** The Figma sign-in `skill-sync figma-login` waits on, whose code Figma's answer brings over the hub connection. */
const figmaSignIns = new FigmaSignIns({ file: figmaFile, skillSync: skillSyncService, now: Date.now });

/** `skill-sync figma-login`: the link to approve, then the Figma account once its approval reaches this daemon. */
function figmaLogin(reply: Reply): void {
  const config = session;
  if (config === undefined) {
    reply.send({ type: "error", message: signedOutMessage() });
    return;
  }
  void Effect.runPromise(Effect.gen(function* () {
    const { link, signedIn } = yield* figmaSignIns.open({ endpoint: config.endpoint, machineKey: config.machineKey });
    reply.send({ type: "open", url: link });
    return yield* Effect.result(signedIn);
  })).then(
    (result) => {
      if (result._tag === "Failure") {
        reply.send({ type: "error", message: result.failure.message });
        return;
      }
      console.log(`figma: signed in as ${result.success}; the sign-in is kept in ${figmaFile}`);
      reply.send({ type: "figmaSignedIn", account: result.success });
      // Each Figma file's source reads which account it is as it starts.
      edited = edited.then(async () => restartWatches(await currentWatch)).catch((cause) => console.error(`figma: the comment watch did not restart: ${describeError(cause)}`));
    },
    (cause) => reply.send({ type: "error", message: `could not start a Figma sign-in: ${describeError(cause)}` }),
  );
}

/** Figma's code for a sign-in, from the hub: what became of it goes back for the page the person sees. Neither carries a token. */
function answerFigmaAuthorized(ws: WebSocket, authorized: { readonly state: string; readonly code: string }): void {
  void Effect.runPromise(Effect.provide(Effect.gen(() => figmaSignIns.authorized(authorized)), FetchHttpClient.layer)).then((result) => {
    if (!result.ok) console.error(`figma: a sign-in was not kept: ${result.reason}`);
    if (socket === ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "figmaSignInResult", state: authorized.state, result } satisfies DaemonMessage));
    }
  });
}

/** What it is watching, for the CLI and its completion. */
function watching(reply: Reply): void {
  useWatch(async (watch) => ({ comments: await watch.watching(), prWatch: (await currentPrWatch).watching() })).then(
    (found) => reply.send({ type: "watching", ...found }),
    (cause) => reply.send({ type: "error", message: "what is watched could not be read: " + describeError(cause) }),
  );
}

/** Posts an agent's words for a comment, for skill-sync reply. */
function postReply(words: { readonly key: string; readonly text: string }, reply: Reply): void {
  useWatch((watch) => watch.reply({ key: words.key, text: words.text })).then(
    (replied) => reply.send({ type: "replied", replied }),
    (cause) => reply.send({ type: "error", message: "the reply could not be taken: " + describeError(cause) }),
  );
}

/** The comment watch's flag rules, for `skill-sync flag show`. */
function showFlags(reply: Reply): void {
  useWatch((watch) => watch.flags()).then(
    (flags) => reply.send({ type: "flags", flags }),
    (cause) => reply.send({ type: "error", message: "the flag rules could not be read: " + describeError(cause) }),
  );
}

/** A change to a flag rule, for `skill-sync flag on`, `off` and `split`; the running watch's next evaluation follows it. */
function changeFlag(input: unknown, reply: Reply): void {
  const decoded = Schema.decodeUnknownOption(FlagChange)(input);
  if (Option.isNone(decoded)) {
    reply.send({ type: "error", message: `not a flag change: ${JSON.stringify(input)}` });
    return;
  }
  useWatch((watch) => watch.changeFlag(decoded.value)).then(
    (changed) => reply.send({ type: "flagChanged", changed }),
    (cause) => reply.send({ type: "error", message: "the flag rule could not be changed: " + describeError(cause) }),
  );
}

// ── Sync cycles ─────────────────────────────────────────────────────────────────────────────────────

/** The daemon's clone of the skills repository the service names, kept across cycles; replaced if the service names another. */
let skillsRepository: { readonly key: string; readonly repository: GitSkillsRepository } | undefined;

/**
 * How files sync now: through the GitHub repository the service names (`GET /skills-repository`), with git over
 * `jive org <organization> ssh`, or, while it names none, through the service's file routes. Asked once per cycle, so a
 * service release that names a repository moves every folder to it at its next cycle.
 */
async function currentFileSync(config: Config): Promise<FileSync> {
  const maybeState = await readSkillsRepository(config);
  if (Option.isNone(maybeState)) return serviceFileSync(config);
  const state = maybeState.value;
  const maybeAddress = checkedAddress(state);
  if (Option.isNone(maybeAddress)) {
    throw new Error(`the service names ${JSON.stringify(state.repository)} in organization ${JSON.stringify(state.organization)} as the skills repository, which is not a GitHub repository and a Jive organization`);
  }
  const address = maybeAddress.value;
  const key = `${address.organization} ${address.repository}`;
  if (skillsRepository?.key !== key) {
    skillsRepository = {
      key,
      repository: new GitSkillsRepository({
        remote: repositoryRemote(address),
        clone: join(SKILLS_REPOSITORY_CLONES, ...address.repository.split("/")),
        name: address.repository,
        git: findCommand({ name: "git", home: homedir() }) ?? "git",
        sshCommand: sshCommandFor({ jive: findCommand({ name: "jive", home: homedir() }) ?? "jive", organization: address.organization }),
        exclude: config.exclude,
        machineId: () => machineId ?? hostname(),
        now: Date.now,
      }),
    };
  }
  return skillsRepository.repository.fileSync({
    tracked: {
      maybeHead: Option.fromNullOr(state.head?.sha ?? null),
      // A service that cannot be told only delays the other daemons until their next fetch, so it never fails a sync.
      report: async ({ from, to }) => {
        try {
          const reported = await reportSkillsRepositoryHead(config, { from: Option.getOrNull(from), to });
          return Option.fromNullOr(reported.head?.sha ?? null);
        } catch (cause) {
          console.error(`could not tell the service the skills repository is at ${to}: ${describeError(cause)}`);
          return from;
        }
      },
    },
    lastServiceSync: ({ folder, state, serviceList }) => lastSyncThroughService(config, folder, state, serviceList),
  });
}

let running = false;
let cycleQueued = false;
let serviceWaitTimer: ReturnType<typeof setTimeout> | undefined;

/** True while the wait after a refusal (`serviceBackoff`) runs; one cycle is then due when it ends, whatever asked for this one. */
function waitingForService(): boolean {
  const waitMs = serviceBackoff.waitMs();
  if (waitMs === 0) return false;
  serviceWaitTimer ??= setTimeout(() => {
    serviceWaitTimer = undefined;
    void runCycle();
  }, waitMs);
  return true;
}

async function runCycle(): Promise<void> {
  if (session === undefined) return;
  if (running) {
    cycleQueued = true;
    return;
  }
  if (waitingForService()) return;
  running = true;
  try {
    const fileSync = await currentFileSync(current()).catch((cause: unknown) => cause instanceof Error ? cause : new Error(String(cause)));
    // Folders sync one after another against the same server, so a change pushed from one folder is
    // pulled into the others on the follow-up pass this triggers.
    for (const [folder, skills] of [...prefs]) {
      try {
        if (fileSync instanceof Error) throw fileSync;
        const result = await fileSync.syncFolder({ folder, state: stateFor(states, folder), serviceList: skills });
        saveStates(states);
        log(folder, result);
        const maybeSyncingAgain = syncOutage.synced(folder);
        if (Option.isSome(maybeSyncingAgain)) console.log(maybeSyncingAgain.value);
        if (result.rejected.length > 0) report(folder, "attention", result.rejected.join("; "), describeActivity(result) || undefined);
        else report(folder, "idle", undefined, isQuiet(result) ? undefined : describeActivity(result));
        // What this folder pushed is pulled into the machine's other folders on the follow-up pass.
        if (result.pushed.length > 0) cycleQueued = true;
      } catch (cause) {
        if (endRefusedSession(cause)) return;
        const reason = cause instanceof Error ? cause.message : String(cause);
        if (isServiceWait(cause)) {
          // The service is refusing for its load or its fault: no folder asks it again until the wait ends. Only a request
          // actually refused is logged, once.
          if (cause instanceof ServiceRefused) console.error(`${folder}: sync failed: ${reason}`);
          for (const waiting of prefs.keys()) report(waiting, "attention", `sync failed: ${reason}`);
          waitingForService();
          break;
        }
        // One failed folder must not end the daemon or the other folders: the usual cause is the network. A cause is logged
        // once, when it starts, not on every folder every cycle (`SyncOutage`).
        const failure = syncOutage.failed({ folder, reason });
        if (Option.isSome(failure.maybeLogLine)) console.error(failure.maybeLogLine.value);
        report(folder, "attention", failure.detail);
      }
    }
    keepGlobalInstructions();
    // A skill created or removed locally changes what the dashboard should list.
    if (registrationStale()) {
      await registerFolders().catch((cause: unknown) => {
        endRefusedSession(cause);
      });
    }
  } finally {
    running = false;
    if (cycleQueued) {
      cycleQueued = false;
      setTimeout(runCycle, SETTLE_MS);
    }
  }
}

/** Points each Codex account's global instructions at the skills now synced, and says when Codex would not read them. */
function keepGlobalInstructions(): void {
  try {
    for (const { file, change, overriddenBy } of writeGlobalInstructions({ synced: prefs })) {
      if (change === "unchanged") continue;
      console.log(`${file}: ${change === "written" ? "pointed at the synced skills" : "took out the pointers to the synced skills"}`);
      for (const override of overriddenBy) console.error(`${file}: Codex does not read it while ${override} is not empty`);
    }
  } catch (cause) {
    console.error(`global instructions: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

function log(folder: string, result: Report): void {
  for (const path of result.pulled) console.log(`${folder}: pulled ${path}`);
  for (const path of result.pushed) console.log(`${folder}: pushed ${path}`);
  for (const path of result.deletedLocally) console.log(`${folder}: deleted ${path}`);
  for (const path of result.rejected) console.error(`${folder}: refused a path the server sent: ${path}`);
}

let pollTimer: ReturnType<typeof setTimeout> | undefined;

/** Re-detects folders each poll: an agent home created since the last one should join without a restart. */
async function poll(): Promise<void> {
  if (session === undefined) return;
  try {
    if (registered === "" || registrationStale()) await registerFolders();
  } catch (cause) {
    if (endRefusedSession(cause)) return;
    if (!(cause instanceof WaitingForService)) console.error(`could not register folders: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  await runCycle();
  if (session !== undefined) pollTimer = setTimeout(poll, socket === undefined ? POLL_DISCONNECTED_MS : POLL_CONNECTED_MS);
}

// ── Signing in and out ──────────────────────────────────────────────────────────────────────────────

/**
 * Starts a session with `token`, the device token (`startMachineSession`): jive-daemon signs the service's challenge
 * with this machine's key, and the session token that comes back authorizes everything else. With the key skill-sync
 * 0.32 and 0.33 made still here, the service moves the machine from it to the Jive key, and the file is deleted.
 */
async function beginSession(token: string): Promise<void> {
  // Set before jive-daemon is asked: a resume that fails because it is not running yet is retried for this token.
  deviceToken = token;
  const key = await machineKey();
  const device: Config = { ...settings!, token, machineKey: key.publicKey, serviceBackoff };
  const retiredKey = readRetiredMachineKey(RETIRED_MACHINE_KEY_PATH);
  const started = await startMachineSession({ config: device, machine: key, retiredKey });
  if (deviceToken !== token) return;
  if (retiredKey !== undefined) {
    deleteRetiredMachineKey(RETIRED_MACHINE_KEY_PATH);
    console.log(`deleted ${RETIRED_MACHINE_KEY_PATH}: this machine is now named by its Jive machine key`);
  }
  machineId = started.id;
  sessionRefusal = undefined;
  sessionStartFailure = undefined;
  tokenOfAnotherMachine = undefined;
  session = { ...device, token: started.sessionToken };
  console.log(`signed in as ${machineId}: the server checked this machine's key's signature; syncing with ${device.endpoint}`);
  connect();
  void poll();
}

/**
 * Starts a session with a token just claimed from a sign-in: a failure leaves the daemon signed out, not half-running,
 * and the token unsaved.
 */
async function signIn(token: string): Promise<void> {
  if (deviceToken !== undefined) await signOut();
  tokenOfAnotherMachine = undefined;
  try {
    await beginSession(token);
  } catch (cause) {
    stopSession();
    deviceToken = undefined;
    throw cause;
  }
  saveToken(token);
}

let sessionRetry: ReturnType<typeof setTimeout> | undefined;

/**
 * Starts a session with the token saved by an earlier sign-in, again and again until one starts: at boot the network
 * may not be up yet, and a failure for that reason must not sign the machine out. A refused session (`SessionRefused`),
 * such as a machine with no ID, is asked for again too, and so is one refused because the token was issued to another
 * machine, while nothing syncs. A rejected token signs out (`endRefusedSession`).
 */
function resume(token: string): void {
  const retrying = sessionRetry !== undefined;
  if (retrying) clearTimeout(sessionRetry);
  sessionRetry = undefined;
  if (!retrying) console.log(`resuming with the sign-in in ${TOKEN_PATH}; starting a session with ${settings!.endpoint}`);
  beginSession(token).catch((cause: unknown) => {
    // After a refusal for the service's load or its fault, the next try is when that wait ends.
    const retryMs = Math.max(POLL_DISCONNECTED_MS, serviceBackoff.waitMs());
    if (cause instanceof SessionRefused) {
      // Such as a machine with no ID: giving it one on the dashboard lifts the refusal, so the daemon keeps asking.
      if (sessionRefusal !== cause.message) console.error(`${cause.message}; asking again every ${POLL_DISCONNECTED_MS / 1000} seconds`);
      sessionRefusal = cause.message;
    } else if (cause instanceof TokenOfAnotherMachine && cause.token === token) {
      // Nothing syncs or reports without a session, and asking for one writes nothing, so the daemon keeps asking: a
      // service deployed after this daemon upgraded refuses its first sessions this way, and then accepts them.
      if (tokenOfAnotherMachine === undefined) console.error(`${describeTokenOfAnotherMachine(cause)} Asking again every ${POLL_DISCONNECTED_MS / 1000} seconds.`);
      tokenOfAnotherMachine = cause;
    } else {
      if (endRefusedSession(cause)) return;
      if (!(cause instanceof WaitingForService)) console.error(`could not start a session: ${describeError(cause)}; trying again in ${describeWait(retryMs)}`);
      // A start held by the wait after an earlier refusal keeps that refusal as the reason: it is why no session runs.
      if (deviceToken === token) sessionStartFailure = {
        cause: cause instanceof WaitingForService && sessionStartFailure !== undefined ? sessionStartFailure.cause : cause,
        nextTryAt: Date.now() + retryMs,
      };
    }
    if (deviceToken === token) sessionRetry = setTimeout(() => resume(token), retryMs);
  });
}

/**
 * Stops syncing and reporting. The token file stays: `endSession` deletes it, and a token found to be another
 * machine's is left for that machine's sake. Returns the session that stopped.
 */
function stopSession(): Config | undefined {
  if (sessionRetry !== undefined) clearTimeout(sessionRetry);
  sessionRetry = undefined;
  const config = session;
  if (config === undefined) return undefined;
  session = undefined;
  reportingSession.abort();
  if (pollTimer !== undefined) clearTimeout(pollTimer);
  socket?.close();
  socket = undefined;
  for (const watcher of watchers.values()) watcher.close();
  watchers.clear();
  prefs = new Map();
  registered = "";
  return config;
}

/** Stops syncing and forgets the device token, here and in `TOKEN_PATH`. Returns the device token, if signed in. */
function endSession(): string | undefined {
  stopSession();
  const token = deviceToken;
  deviceToken = undefined;
  if (token !== undefined) deleteToken();
  return token;
}

/** Why the service refused this machine a session (`SessionRefused`), such as a machine with no ID; until a sign-in. */
let sessionRefusal: string | undefined;
/** Why the last start with the saved sign-in failed otherwise, such as the service over its daily limit; until a session starts or a sign-out. */
let sessionStartFailure: SessionStartFailure | undefined;

/**
 * Set when the server said the saved token was issued to another machine. The session is stopped and the
 * token file kept; the CLI's requests are answered with `describeTokenOfAnotherMachine` until a sign-in.
 */
let tokenOfAnotherMachine: TokenOfAnotherMachine | undefined;

/** What to tell a person about a token issued to another machine, and the one command that fixes it. */
const describeTokenOfAnotherMachine = (cause: TokenOfAnotherMachine): string =>
  `The token in ${TOKEN_PATH} was issued to "${cause.tokenMachine}", not to this computer's Jive machine key, `
  + `most likely copied from it. skill-sync stopped syncing and reporting here so this machine does not write as "${cause.tokenMachine}". `
  + `Run \`skill-sync login\` to sign this machine in as itself. `
  + `Do not run \`skill-sync logout\` here: it would revoke "${cause.tokenMachine}"'s token and sign that machine out.`;

/**
 * Ends the session when the server refused its token: revoked or unknown (`TokenRejected`), it is deleted; issued
 * to another machine (`TokenOfAnotherMachine`), syncing and reporting stop and the file is kept. Returns whether
 * `cause` was such a refusal. Only for this session's token: a request still in flight from before a new
 * sign-in may be refused too.
 */
function endRefusedSession(cause: unknown): boolean {
  const ours = (token: string) => token === session?.token || token === deviceToken;
  if (cause instanceof SessionEnded) {
    if (session?.token !== cause.token || deviceToken === undefined) return true;
    // A newer session of this sign-in ended this one; the device token still starts another.
    console.error(`${cause.message}; starting another`);
    const token = deviceToken;
    stopSession();
    resume(token);
    return true;
  }
  if (cause instanceof TokenRejected) {
    if (!ours(cause.token)) return true;
    endSession();
    console.error(`${cause.message}; signed out and deleted ${TOKEN_PATH}. Run \`skill-sync login\` to sign in again.`);
    return true;
  }
  if (cause instanceof TokenOfAnotherMachine) {
    if (!ours(cause.token)) return true;
    stopSession();
    tokenOfAnotherMachine = cause;
    console.error(describeTokenOfAnotherMachine(cause));
    return true;
  }
  return false;
}

/** Why a request that needs the server cannot be made: no session, or a token that is another machine's. */
const signedOutMessage = (): string => describeNoSession({
  tokenOfAnotherMachine: tokenOfAnotherMachine === undefined ? undefined : describeTokenOfAnotherMachine(tokenOfAnotherMachine),
  sessionRefusal, holdsSignIn: deviceToken !== undefined, sessionStartFailure, now: Date.now(),
});

/** Revokes the token on the server, forgets it, and stops syncing. Returns whether the revoke succeeded. */
async function signOut(): Promise<boolean> {
  const token = endSession();
  sessionRefusal = undefined;
  sessionStartFailure = undefined;
  if (token === undefined) return false;
  // Revoked, not just forgotten: a token copied while it was live would otherwise keep working. The device token
  // revokes itself, and every session it started with it, so this works while no session runs.
  // A token the server already rejects is as revoked as it can be. The revocation is sent even while syncing waits after
  // a refusal (`serviceBackoff`): one request a person asked for costs less than a token left working.
  const revoked = await fetchServer({ ...settings!, token, machineKey: machine?.publicKey ?? "", serviceBackoff: new ServiceBackoff() }, "/cli/token", { method: "DELETE" })
    .then((response) => response.ok, (cause: unknown) => cause instanceof TokenRejected);
  console.log(`signed out${revoked ? "" : " (the server could not be reached to revoke the token)"}`);
  return revoked;
}

let loginInProgress = false;

/**
 * One sign-in: open a sign-in request on the server, tell the CLI the page that approves it, and claim the
 * request every few seconds until a passkey has approved it, on this computer or any other, or it expires.
 * The claim secret stays in this process, so only this daemon can collect the token.
 */
function login(reply: Reply, requestedId: string | null): void {
  if (loginInProgress) {
    reply.send({ type: "error", message: "a sign-in is already in progress" });
    return;
  }
  loginInProgress = true;
  const fail = (message: string): void => {
    loginInProgress = false;
    reply.send({ type: "error", message });
  };
  const opened = machineKey().then(async (key) => {
    const request = await openSignInRequest({ endpoint: settings!.endpoint, key: key.publicKey, ...(requestedId === null ? {} : { id: requestedId }) });
    // One signature serves every claim of this request: it signs the request's secret, which never changes.
    return { ...request, signature: await signInClaimSignature({ machine: key, claimSecret: request.claimSecret }) };
  });
  opened.then(
    ({ url, claimSecret, expiresAt, signature }) => {
      reply.send({ type: "open", url });
      const claim = (): void => {
        claimSignInRequest({ endpoint: settings!.endpoint, claimSecret, signature }).then(
          (answer) => {
            if (answer.state === "pending") return void setTimeout(claim, SIGN_IN_CLAIM_MS);
            if (answer.state === "expired") return fail("the sign-in expired before it was approved; run `skill-sync login` again");
            if (answer.state === "refused") return fail(answer.reason);
            loginInProgress = false;
            signIn(answer.token).then(
              () => reply.send({ type: "signedIn", machine: answer.id }),
              (cause) => reply.send({ type: "error", message: `the server refused the sign-in: ${describeError(cause)}` }),
            );
          },
          // The network can drop for a moment while someone fetches their phone; the request outlives it, until it expires.
          (cause) => Date.now() > expiresAt
            ? fail(`could not reach the server before the sign-in expired: ${describeError(cause)}`)
            : void setTimeout(claim, SIGN_IN_CLAIM_MS),
        );
      };
      claim();
    },
    (cause) => fail(`could not start a sign-in: ${describeError(cause)}`),
  );
}

const describeError = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

/** The synced list, from the skills repository or the service: the CLI has no token to ask with, so it asks this daemon. */
function list(reply: Reply): void {
  if (session === undefined) {
    reply.send({ type: "error", message: signedOutMessage() });
    return;
  }
  syncedSkills()
    .then((skills) => reply.send({ type: "list", skills }))
    .catch((cause: unknown) => {
      if (endRefusedSession(cause)) {
        reply.send({ type: "error", message: signedOutMessage() });
        return;
      }
      const message = cause instanceof RemoteGitFailed
        ? describeListFailure(cause.message)
        : `could not reach the server: ${describeError(cause)}`;
      reply.send({ type: "error", message });
    });
}

/**
 * Puts a skill from this machine on the synced list, for an agent that has just written it (`skill-sync add`) or the skill
 * refinement workflow that has just created it. The files are checked here, where they are; the server only adds the
 * name, and every daemon then syncs the skill.
 */
async function addToSyncedList(skill: string): Promise<{ readonly added: boolean; readonly folders: ReadonlyArray<string>; readonly syncingFolders: ReadonlyArray<string> }> {
  const config = session;
  if (config === undefined) throw new Error(signedOutMessage());
  const check = checkSkillToAdd({ skill, folders: detectFolders(), exclude: config.exclude });
  if (!check.ok) throw new SkillRefused(check.reason);
  const syncingFolders = check.folders.filter((folder) => prefs.has(folder));
  // Through the skills repository, the skill's files are committed from a folder that holds it, one that syncs first.
  const { added } = await (await currentFileSync(config)).addSkill({ skill, folder: syncingFolders[0] ?? check.folders[0]! });
  return { added, folders: check.folders, syncingFolders };
}

/** A skill `checkSkillToAdd` refused, with its reason as the message. */
class SkillRefused extends Error {}

function add(skill: string, reply: Reply): void {
  addToSyncedList(skill)
    .then((result) => reply.send({ type: "added", skill, ...result, folders: [...result.folders], syncingFolders: [...result.syncingFolders] }))
    .catch((cause: unknown) => {
      if (cause instanceof SkillRefused) {
        reply.send({ type: "error", message: cause.message });
        return;
      }
      if (session === undefined || endRefusedSession(cause)) {
        reply.send({ type: "error", message: signedOutMessage() });
        return;
      }
      reply.send({ type: "error", message: `could not reach the server: ${cause instanceof Error ? cause.message : String(cause)}` });
    });
}

function handleControl(message: ControlRequest, reply: Reply): void {
  if (message.type === "login") login(reply, message.id);
  else if (message.type === "figmaLogin") figmaLogin(reply);
  // A token issued to another machine is that machine's sign-in: revoking it would sign that machine out.
  else if (message.type === "logout" && tokenOfAnotherMachine !== undefined) reply.send({ type: "error", message: signedOutMessage() });
  else if (message.type === "logout") void signOut().then((revoked) => reply.send({ type: "signedOut", revoked }));
  else if (message.type === "list") list(reply);
  else if (message.type === "add") add(message.skill, reply);
  else if (message.type === "feedback") addFeedback(message, reply);
  else if (message.type === "retract") retractFeedback(message.item, reply);
  else if (message.type === "watching") watching(reply);
  else if (message.type === "listWatchDocs") answerGoogleRequest(Effect.gen(function* () {
    const docs = yield* googleDocs.list();
    return { type: "watchDocs", docs };
  }), reply);
  else if (message.type === "readWatchDoc") {
    if (typeof message.document !== "string" || !/^[A-Za-z0-9_-]+$/.test(message.document)) {
      reply.send({ type: "error", message: "give a Google Doc ID" });
    } else answerGoogleRequest(Effect.gen(function* () {
      const doc = yield* googleDocs.read(message.document);
      return { type: "watchDocRead", doc };
    }), reply);
  }
  else if (message.type === "changeWatch") changeWatch(message.change, reply);
  else if (message.type === "reply") postReply(message, reply);
  else if (message.type === "flags") showFlags(reply);
  else if (message.type === "changeFlag") changeFlag(message.change, reply);
  else reply.send({ type: "error", message: `unknown request ${JSON.stringify(message)}` });
}

if (await serve(handleControl) === false) {
  console.log("another skill-sync daemon is already running for this user; standing down");
  // Zero: a second install's daemon is not a failure, and the service manager must not keep retrying it.
  process.exit(0);
}
// Only after taking the control socket: a daemon that stands down must not sync, or upgrade, too.
autoUpgrade({ packageName: name, maybeCommandPath: Option.none() });
// Before anything that runs an agent step reads them, and before any settings edit a request makes can run beside it.
const ensured = Effect.runSync(Effect.result(ensureInferenceSubscriptions({
  file: CONFIG_PATH,
  discovered: () => {
    const home = homedir();
    const configured = process.env["SKILL_REFINEMENT_CLAUDE_CONFIG_DIR"];
    return orderBeforeTheSetting({
      home,
      firstClaudeAccount: configured ?? locateSkillCopy({ home, claudeConfigDir: undefined })?.accountFolder ?? null,
      claudeAccounts: claude.accounts(home),
      codexInstalled: findCommand({ name: "codex", home, also: extensionBinaries(home) }) !== undefined,
    });
  },
})));
if (ensured._tag === "Failure") console.error(`inference subscriptions: ${ensured.failure}`);
else if (ensured.success.written) console.log(`inference subscriptions: none were set, so ${CONFIG_PATH} now names the order this machine ran in: ${describeSubscriptions(ensured.success.subscriptions)}`);
else if (ensured.success.subscriptions.length === 0) console.log(`inference subscriptions: ${CONFIG_PATH} names none, and this machine has no Claude or Codex account: every agent step waits for one`);
startSkillRefinement({
  home: homedir(),
  settingsFile: CONFIG_PATH,
  managed: managedDaemon({
    home: homedir(), machineId: () => machineId, serviceBackoff, signal: new AbortController().signal,
    reportingSession: () => reportingSession.signal,
    skillSync: skillSyncService,
  }),
  claudeCommand: findCommand({ name: "claude", home: homedir(), also: [join(homedir(), ".claude", "local", "claude")] }),
  syncedSkills,
  addToSynced: async (skill) => { await addToSyncedList(skill); },
  // The names this machine's folders synced last cycle, through the repository or the service; every folder syncs the same list.
  syncedNames: () => (prefs.size === 0 ? null : new Set([...prefs.keys()].flatMap((folder) => states[folder]?.skills ?? [...prefs.get(folder) ?? []]))),
  onState: (state) => {
    refinement = state;
    reportWorkflows();
    if ("notRunning" in state) console.log(`skill refinement: ${state.notRunning}`);
    void reportRefinement();
  },
}).catch((cause: unknown) => {
  refinement = { notRunning: `it could not start: ${describeError(cause)}` };
  reportWorkflows();
  console.error(`skill refinement: ${refinement.notRunning}`);
  void reportRefinement();
});
startWatches();
settingsFileReload.started();
watchSettingsFile({
  file: CONFIG_PATH, settleMs: SETTLE_MS,
  onSettled: () => {
    edited = edited.then(() => settingsFileReload.reload())
      .catch((cause) => console.error(`${CONFIG_PATH} changed, but it was not applied: ${describeError(cause)}`));
  },
});
// Each watch validates its settings before polling. A bad one must leave the other, sync and upgrades running.
void currentWatch.then(async (watch) => {
  if (watch.notWatching !== null && (await watch.watching()).state === "not watching") {
    console.error(`comment watch: ${CONFIG_PATH}: ${watch.notWatching}`);
  } else {
    console.log("comment watch: " + (watch.notWatching ?? "watching"));
  }
});
void currentPrWatch.then((prWatch) => {
  const found = prWatch.watching();
  if (found.state === "not watching") console.error(`PR Watch: ${CONFIG_PATH}: ${found.reason}`);
  else console.log(`PR Watch: ${found.state}`);
});
const savedToken = loadToken();
if (savedToken !== undefined) resume(savedToken);
else console.log("skill-sync daemon: waiting for `skill-sync login --id <id>`");
