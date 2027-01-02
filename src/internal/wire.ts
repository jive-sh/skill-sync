/**
 * The shapes the daemon and the service exchange.
 *
 * Declared in the library and imported by the service so there is one definition rather than two that
 * drift. The service depends on the library; nothing goes the other way.
 */
import { Array as EffectArray, Option, Predicate } from 'effect';
import { BOT_PERMISSIONS } from './discord/permissions';

export interface RemoteFile {
  readonly path: string;
  /** Null when the file is deleted; the row stays, so the deletion reaches every machine. */
  readonly hash: string | null;
  /** When this version was edited, in milliseconds since the epoch. The latest edit wins. */
  readonly editedAt: number;
  /** The ID of the machine the edit came from. */
  readonly updatedBy: string;
}

export interface ListFilesResponse {
  /** Highest sequence number in this page; the caller sends it back as `since`. */
  readonly cursor: number;
  readonly files: ReadonlyArray<RemoteFile>;
}

/**
 * Taken only when `editedAt` is later than the edit the server holds; refused with 409 otherwise. The edit is
 * recorded as the token's machine's, so the request does not name one.
 */
export interface PutFileRequest {
  readonly path: string;
  /** When the file was edited: its modification time, or for a deletion, when it was noticed. */
  readonly editedAt: number;
  /** Null to delete. */
  readonly hash: string | null;
  /** Base64, absent for a delete. */
  readonly content: string | null;
}

/**
 * A machine's permanent identity: the public half of its Jive machine key, which jive-daemon keeps in the Secure
 * Enclave on a Mac, a TPM on Linux, else an owner-only file, and hands out with its `DescribeMachine` request. It is
 * base64url of the raw uncompressed P-256 point, 65 bytes whose first is 0x04, so 87 characters starting with `B`.
 * Everything the service stores about a machine is stored under this key. People never see it: they see the ID.
 */
export const isMachineKey = (value: string): boolean => /^B[A-Za-z0-9_-]{86}$/.test(value);

/**
 * The key skill-sync 0.32 and 0.33 made for themselves: an Ed25519 public key, 32 bytes in base64url. A machine still
 * stored under one moves to its Jive machine key the first time an upgraded daemon starts a session, proving both.
 */
export const isRetiredMachineKey = (value: string): boolean => /^[A-Za-z0-9_-]{43}$/.test(value);

/**
 * What jive-daemon's `SignAsMachine` signs for skill-sync when asked to sign `message`: jive's `programSignedMessage`,
 * which keeps the signature from counting for Jive or any other program. The service checks every machine signature
 * over this text.
 */
export const jiveSignedMessage = (message: string): string => `jive-program-signature\nskill-sync\n${message}`;

/** What a machine ID may be, in words, for every error that refuses one. */
export const MACHINE_ID_RULE = "lowercase letters and digits in words joined by single hyphens, at most 63 characters";

/**
 * A machine's ID: the only name it has, shown on the dashboard and typed in every workflow ID. The service keeps one
 * per machine key, unique among machines, and it can be renamed on the dashboard, so nothing stores it in place of the key.
 */
export const isMachineId = (value: string): boolean => value.length <= 63 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);

/** Text as ID words: lowercased, with each run of other characters made one hyphen. A workflow's slug is its declared name so made. */
export const slugOf = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const isWorkflowSlug = (value: string): boolean => value.length <= 128 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);

/**
 * A workflow as people see and type it: `<machine ID>.<workflow slug>`, such as `panda.pr-watch`. Neither part can
 * hold a dot, so every ID has exactly one reading.
 */
export interface WorkflowAddress {
  readonly machineId: string;
  readonly workflow: string;
}
export const formatWorkflowId = (address: WorkflowAddress): string => `${address.machineId}.${address.workflow}`;
export function parseWorkflowIdOption(id: string): Option.Option<WorkflowAddress> {
  const dot = id.indexOf(".");
  if (dot === -1) return Option.none();
  const machineId = id.slice(0, dot);
  const workflow = id.slice(dot + 1);
  return isMachineId(machineId) && isWorkflowSlug(workflow) ? Option.some({ machineId, workflow }) : Option.none();
}
export const parseWorkflowId = (id: string): WorkflowAddress | undefined =>
  Option.getOrUndefined(parseWorkflowIdOption(id));

/**
 * `POST /cli/sign-in-requests`: a request to sign this machine in, approved with the passkey on the page at `url`,
 * from this computer or any other. `key` is the machine's key. `id` is the ID the person chose with
 * `skill-sync login --id`: required when the service does not know the key yet, or knows it without an ID, and
 * refused when invalid or another machine's. A machine the service knows by an ID keeps it and must leave `id` out: sending one is refused.
 * The daemon keeps `claimSecret` in memory and claims the request with it (`SignInClaimRequest`); `url` carries only
 * the request's id, so whoever sees the page cannot claim it.
 */
export interface SignInRequest {
  readonly key: string;
  readonly id?: string;
}
export interface SignInRequestCreated {
  readonly url: string;
  readonly claimSecret: string;
  readonly expiresAt: number;
}

/**
 * `POST /cli/sign-in-requests/claim`. `signature` is the machine key's signature of `jiveSignedMessage(signInClaimMessage)`,
 * from jive-daemon: only the machine holding the key can collect the token, and each signature names one request's
 * secret, which the service made, so it cannot be replayed on another.
 */
export interface SignInClaimRequest {
  readonly claimSecret: string;
  readonly signature: string;
}
export const signInClaimMessage = (claimSecret: string): string => `skill-sync sign-in claim\n${claimSecret}`;

/** The machine's token, once, after the passkey approved it, with the ID the machine has. */
export type SignInClaim =
  | { readonly state: "pending" }
  | { readonly state: "approved"; readonly token: string; readonly id: string }
  /** Expired, already claimed, or never created. */
  | { readonly state: "expired" }
  /** Approved, but no token can be issued: the reason says what to do. */
  | { readonly state: "refused"; readonly reason: string };

/**
 * A session: what a daemon's requests carry between its start and its end. The token a sign-in gives (the device
 * token, kept in `~/.jive/skill-sync-token.json`) does nothing by itself but start one. To start one, the daemon asks
 * for a challenge with the device token (`POST /cli/session-challenges`, answered with `SessionChallenge`), has
 * jive-daemon sign `jiveSignedMessage(machineSessionMessage(challenge))` with the machine key, and sends the signature
 * (`POST /cli/sessions`, `MachineSessionRequest`). The answer's `sessionToken` lives only in the daemon's memory and
 * authorizes every other request. So a copied token file is useless on any computer but the one whose key signed it
 * in, and each session proves the key again. Starting a session ends the device token's earlier one.
 */
export interface SessionChallenge {
  /** Good once, for minutes. */
  readonly challenge: string;
}
export const machineSessionMessage = (challenge: string): string => `skill-sync session\n${challenge}`;
export interface MachineSessionRequest {
  readonly challenge: string;
  readonly signature: string;
  /**
   * The key skill-sync 0.32 and 0.33 made (`isRetiredMachineKey`), while it is on this computer, and its Ed25519
   * signature of `machineSessionMessage(challenge)`. When the device token's machine is stored under that key, the
   * service moves the machine and everything stored under it to the Jive machine key; the daemon then deletes it.
   */
  readonly retiredKey?: { readonly key: string; readonly signature: string };
}
export interface MachineSession {
  readonly id: string;
  readonly sessionToken: string;
}

/**
 * The `error` of a 401 for a session token the service no longer holds, because a newer session of the same sign-in
 * started. The device token still works: the daemon starts another session. Every other 401 means the sign-in itself
 * was revoked or never existed.
 */
export const SESSION_ENDED_ERROR = "this session ended: start another with the device token";

/**
 * The header every daemon request names its machine key in. The service names a machine only from its token's row,
 * and refuses a request whose header names another key (`MachineMismatch`), so a token copied from one machine onto
 * another cannot write as the first. A request without it, or naming a key that is not a Jive machine key, comes
 * from a daemon older than this one, and is refused with `UPGRADE_REQUIRED_STATUS`.
 */
export const MACHINE_KEY_HEADER = "x-skill-sync-machine-key";

/** The status, and the error, that refuse a daemon that predates Jive machine keys. */
export const UPGRADE_REQUIRED_STATUS = 426;
export const UPGRADE_REQUIRED_ERROR = "this skill-sync predates Jive machine keys and is no longer accepted: run `skill-sync upgrade`";

/** The 409 `error` for a machine the service knows without an ID: one invented for it was taken away. */
export const MACHINE_NEEDS_ID_ERROR = `this computer has no ID: sign in with \`skill-sync login --id <id>\`, where the ID is ${MACHINE_ID_RULE}`;

/**
 * The service's answer, with status 403, to a request whose `MACHINE_KEY_HEADER` is not the key its token was
 * issued to. `tokenMachine` is the ID of the machine the token belongs to.
 */
export interface MachineMismatch {
  readonly error: string;
  readonly tokenMachine: string;
}
export const MACHINE_MISMATCH_STATUS = 403;

/** Where a folder's sync stands, as the dashboard shows it. `attention` means a cycle failed; `detail` says why. */
export type FolderState = "idle" | "attention";

/**
 * A skill is a top-level entry of a skills folder — usually a directory like `jive/` holding `SKILL.md`
 * and its files — and it is the unit of opting in: all of its files sync, or none do, so a skill never
 * arrives half-present on another machine.
 */
export const skillOf = (path: string): string =>
  Option.getOrElse(EffectArray.head(path.split("/")), () => "");

/** A file and the SHA-256 of its content — the same hash the server stores, so copies can be compared. */
export interface FileHash {
  readonly path: string;
  readonly hash: string;
}

/** One skill as a folder holds it. */
export interface LocalSkill {
  readonly name: string;
  readonly files: ReadonlyArray<FileHash>;
}

/**
 * `POST /folders`: every folder this machine found, with the skills in each, for the dashboard. Answered
 * with the enabled folders, each with the synced list: the daemon pushes and pulls exactly those skills,
 * and never touches any other.
 */
export interface FoldersRequest {
  readonly folders: ReadonlyArray<{ readonly path: string; readonly skills: ReadonlyArray<LocalSkill> }>;
}
export interface FolderPrefs {
  readonly path: string;
  readonly skills: ReadonlyArray<string>;
}
export interface FoldersResponse {
  readonly folders: ReadonlyArray<FolderPrefs>;
}

/**
 * Whether a name can be a skill's: lowercase letters and digits in hyphen-joined words, at most 64
 * characters, which is what Claude, Codex and Grok accept as a skill name. The daemon checks it before
 * asking, and the service again before writing, so both judge a name by this one rule.
 */
export const isSkillName = (name: string): boolean => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);

/** `PUT /skills/<name>`: puts a skill on the synced list. `added` is false when it was already on it. */
export interface AddSkillResponse {
  readonly added: boolean;
}

/** `GET /skills`: the synced list, as `skill-sync list` shows it. Deleted skills are not on it. */
export interface ListSkillsResponse {
  readonly skills: ReadonlyArray<ListedSkill>;
}
export interface ListedSkill {
  readonly name: string;
  /** Live files on the server; zero for a skill ticked before any machine has pushed it. */
  readonly files: number;
  /**
   * Words in its SKILL.md as the server holds it, the part an agent loads; null before a machine has pushed one.
   * Absent from a service that predates the count, so a daemon released first still lists.
   */
  readonly words?: number | null;
  /** The latest edit of any of its files, and the ID of the machine it came from; null with no files. */
  readonly editedAt: number | null;
  readonly editedBy: string | null;
}

/** The latest commit on a skills repository's default branch, as daemons reported it, and when it moved there (milliseconds). */
export interface SkillsRepositoryHead {
  readonly sha: string;
  readonly reportedAt: number;
}

/**
 * `GET /skills-repository`: the GitHub repository (`<owner>/<name>`) skill files sync through, the Jive organization whose
 * key reaches it over SSH, and its latest commit, null before the first report. A service that names none answers 404,
 * and files sync through the service.
 */
export interface SkillsRepositoryState {
  readonly repository: string;
  readonly organization: string;
  readonly head: SkillsRepositoryHead | null;
}

/**
 * `PUT /skills-repository/head`: a daemon saw `to` on the repository, having read `from` here (null before any head). The
 * head moves only while it is still `from`, and the hub then sends every daemon `changed`.
 */
export interface HeadReport {
  readonly from: string | null;
  readonly to: string;
}
/** Whether the report moved the head, and the head after it. */
export interface HeadReported {
  readonly moved: boolean;
  readonly head: SkillsRepositoryHead | null;
}

/**
 * The header a daemon names its own version in when it opens its WebSocket to the hub, so the dashboard
 * can show which version each machine runs. Daemons before 0.4.6 do not send it.
 */
export const DAEMON_VERSION_HEADER = "x-skill-sync-version";

/** One usage limit of an account: how much of it is used and when it starts over. */
export interface UsageWindow {
  /**
   * The limit's name, the same for every tool and machine so the dashboard gives each one a column:
   * `5-hour`, `weekly`, or a limit on one model, such as `weekly Fable`.
   */
  readonly name: string;
  /** How long the window is, in minutes (300 for five hours, 10080 for a week); null when the tool does not say. */
  readonly minutes: number | null;
  /** Percent of the limit used, from 0 to 100. */
  readonly usedPercent: number;
  /** When the window starts over, in milliseconds since the epoch; null when no window is running. */
  readonly resetsAt: number | null;
}

/** Money as the tool records it: an amount in the currency's smallest unit, so 1234 with exponent 2 is 12.34. */
export interface Money {
  readonly amountMinor: number;
  readonly currency: string;
  readonly exponent: number;
}

/**
 * Which account a tool is signed in to, as its own CLI reports it (`claude auth status`, Codex's
 * `account/read`). The same account signed in on several machines has the same `id`, so the dashboard
 * shows it once.
 */
export interface AccountIdentity {
  /** Claude's organization id; Codex's email. */
  readonly id: string;
  /** The email the account is signed in with. */
  readonly email: string;
  /** The plan as the tool names it (`max`, `pro`); null when it does not say. */
  readonly plan: string | null;
}

/**
 * The account's plan limits, which its provider counts across every machine it is used on.
 *
 * `reading`: `asOf` is when they were read. `source` says from where: `account` when the tool's CLI fetched
 * them from its service for this reading (`claude /usage`, Codex's `account/rateLimits/read`), `saved`
 * when the CLI could not be run and they come from the tool's own record of its last fetch, which is as
 * old as the tool's last use of the account. `none`: the account has no plan limits, or the tool offers
 * no way to read them; `reason` says which. `unknown`: reading them failed; `reason` says why.
 */
export type AccountLimits =
  | {
    readonly state: "reading";
    readonly asOf: number;
    readonly source: "account" | "saved";
    /** With `saved`: why the CLI was not asked, or failed. */
    readonly cliFailure?: string;
    readonly windows: ReadonlyArray<UsageWindow>;
    /** Spent beyond the plan, when the account pays for usage past its limits; absent when it does not. */
    readonly spent?: { readonly used: Money; readonly limit: Money | null };
  }
  | { readonly state: "none"; readonly reason: string }
  | { readonly state: "unknown"; readonly reason: string };

/**
 * One session's use as one machine's files record it, keyed by the session id its tool gives it. The same
 * session can be on several machines, when session files are copied or synced between them; the service
 * counts it once (`LocalUseTotal`).
 */
export interface SessionUse {
  readonly id: string;
  /** Cost in the currency's smallest unit for `spend`, tokens for `tokens`. */
  readonly amount: number;
  /** When the session was last active, in milliseconds since the epoch. */
  readonly lastActiveAt: number;
}

/**
 * Each session of the account this machine's files show as active over the last `periodDays` days.
 *
 * `spend`: the tool's own cost figure for each session: Claude Code's estimate at list price, which it saves
 * when a session ends, is cleared, resumed or forked, so a running session counts as of its last save; Grok's,
 * from `grok usage`. `tokens`: the tokens Codex counted, cached input included.
 */
export type LocalUse =
  | {
    readonly state: "spend";
    readonly periodDays: number;
    readonly currency: string;
    readonly exponent: number;
    readonly sessions: ReadonlyArray<SessionUse>;
    /** Claude Code could not price a model in at least one session, so the true cost is higher. */
    readonly partial: boolean;
    /** `bedrock` when the account's settings or the model IDs its sessions used say so; null when nothing says. */
    readonly provider: "bedrock" | null;
  }
  | {
    readonly state: "tokens";
    readonly periodDays: number;
    readonly sessions: ReadonlyArray<SessionUse>;
  }
  | { readonly state: "none" }
  | { readonly state: "unknown"; readonly reason: string };

/**
 * Use added up over sessions, each session counted once, as the dashboard shows it: for one machine, the
 * sessions counted on it; for an account, every machine's. A session found on several machines counts on the
 * one where it was last active, and on a tie on the machine that reported it first (`groupAccounts`).
 */
export type LocalUseTotal =
  | {
    readonly state: "spend";
    /** When the newest session counted was last active. */
    readonly asOf: number;
    readonly periodDays: number;
    readonly spent: Money;
    readonly sessions: number;
    /** Claude Code could not price a model in at least one session, so the true cost is higher. */
    readonly partial: boolean;
    /** `bedrock` when the account's settings or the model IDs its sessions used say so; null when nothing says. */
    readonly provider: "bedrock" | null;
  }
  | {
    readonly state: "tokens";
    readonly periodDays: number;
    readonly count: number;
    readonly sessions: number;
    /** In a total over machines: one machine's could not be read, so the true count is higher. */
    readonly partial?: true;
  }
  | { readonly state: "none" }
  | { readonly state: "unknown"; readonly reason: string };

/**
 * One Claude, Codex or Grok account on a machine. Never a credential: the CLIs make the authenticated
 * calls, and only these numbers and the account's email leave the machine.
 */
export interface AccountUsage {
  readonly tool: "claude" | "codex" | "grok";
  /** The account's folder in the home directory, such as `.claude-work` or `.codex`. */
  readonly home: string;
  /** Null when the tool is signed out, or cannot say who is signed in (Grok). */
  readonly identity: AccountIdentity | null;
  readonly limits: AccountLimits;
  readonly local: LocalUse;
}

/** Workflow declarations for the dashboard. A step that runs another workflow names it exactly as declared. */
export interface WorkflowGraph {
  readonly name: string;
  readonly description: string;
  readonly steps: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly kind: "agentic" | "code";
    readonly workflow: string | null;
  }>;
  readonly edges: ReadonlyArray<{ readonly from: string; readonly to: string; readonly when: string }>;
}

/** Daemon → hub, over the daemon's WebSocket. */
export type DaemonMessage =
  | {
    readonly type: "workflowCatalog";
    /** Only these workflows are addressable by clients. The hub prefixes each slug with the machine ID. */
    readonly workflows: ReadonlyArray<{ workflow: string; name: string; description: string }>;
    readonly graphs?: ReadonlyArray<WorkflowGraph>;
    readonly workflowActivity?: true;
  }
  /** The platform owns the portable definition and measurements. The hub forwards them to the requesting owner. */
  | { readonly type: "workflowActivity"; readonly id: string; readonly workflow: object; readonly runtime: object }
  | { readonly type: "workflowActivityUnavailable"; readonly id: string }
  | { readonly type: "workflowResult"; readonly id: string; readonly ok: true; readonly value: unknown }
  | { readonly type: "workflowResult"; readonly id: string; readonly ok: false; readonly error: string }
  | { readonly type: "commentAck"; readonly id: string }
  | {
    readonly type: "status";
    readonly folder: string;
    readonly state: FolderState;
    readonly detail?: string;
    /** A one-line summary of what the last cycle changed, when it changed anything. */
    readonly activity?: string;
  }
  /** Every account on the machine, sent on connecting and whenever a number changes. The hub drops entries in the shape daemons before 0.5.0 sent. */
  | { readonly type: "usage"; readonly accounts: ReadonlyArray<AccountUsage> }
  /** The machine's skill refinement workflow, sent on connecting and whenever what the dashboard draws changes. */
  | { readonly type: "refinement"; readonly refinement: Refinement }
  /** The Discord bot the comment watch reads and answers as, sent on connecting and after the dashboard sets its token. */
  | { readonly type: "discordBot"; readonly bot: DiscordBot }
  | { readonly type: "slackBot"; readonly bot: SlackBot }
  /** What became of the `figmaAuthorized` code for `state`, for the page the person sees after approving in Figma. */
  | { readonly type: "figmaSignInResult"; readonly state: string; readonly result: FigmaSignInResult };

/**
 * Signing the comment watch in to Figma with one link, on a computer with no browser. Figma's OAuth app needs its client
 * secret to turn a code into tokens and to refresh them (https://developers.figma.com/docs/rest-api/oauth-apps/), so only
 * the service holds it, and the service holds no token:
 * 1. `skill-sync figma-login` has the daemon make a PKCE verifier it keeps in memory, and a `state` naming this machine's key
 *    (`figmaSignInState`). It prints `FIGMA_SIGN_IN_PATH` on the service with the state and the verifier's S256 challenge.
 * 2. That page sends the browser to Figma with the app's client ID. Approved, Figma sends it to `FIGMA_CALLBACK_PATH`.
 * 3. The service hands the code to the one daemon connected with the key the state names (`figmaAuthorized`) and shows
 *    the person that daemon's `figmaSignInResult`.
 * 4. The daemon takes a code only for the state it is waiting on, once, and exchanges it with its verifier at
 *    `FIGMA_TOKEN_PATH`, signed in as itself. The tokens come back in that answer only, and it keeps them in one private file.
 */
export const FIGMA_SIGN_IN_PATH = "/figma/sign-in";
export const FIGMA_CALLBACK_PATH = "/figma/callback";
export const FIGMA_TOKEN_PATH = "/figma/token";

/** `<machine key>.<nonce>`: the machine the code goes to, and 32 random bytes in base64url that only its daemon knows. */
export const figmaSignInState = (input: { readonly machineKey: string; readonly nonce: string }): string => `${input.machineKey}.${input.nonce}`;
const FIGMA_SIGN_IN_STATE = /^(B[A-Za-z0-9_-]{86})\.[A-Za-z0-9_-]{43}$/;
/** The machine key a state names, or none for text that is not a state. Pure. */
export const machineKeyOfFigmaSignInStateOption = (state: string): Option.Option<string> =>
  Option.flatMap(
    Option.fromNullOr(FIGMA_SIGN_IN_STATE.exec(state)),
    (match) => Option.filter(EffectArray.get(match, 1), Predicate.isString),
  );
/** The machine key a state names, or null for text that is not a state. Pure. */
export const machineKeyOfFigmaSignInState = (state: string): string | null =>
  Option.getOrNull(machineKeyOfFigmaSignInStateOption(state));

/** `POST FIGMA_TOKEN_PATH`, by a signed-in daemon. The service adds the app's client ID and secret and asks Figma. */
export type FigmaTokenRequest =
  | { readonly grantType: "authorization_code"; readonly code: string; readonly codeVerifier: string }
  | { readonly grantType: "refresh_token"; readonly refreshToken: string };

/**
 * The service's answer to a `FigmaTokenRequest` it sent on, with HTTP 200: Figma's status and JSON body as Figma gave them,
 * or why Figma gave none. Figma's 429 or 5xx never reaches the daemon as the service's own, which would hold back every
 * other request it makes to the service (`isServiceOverloaded`). A request the service sends nowhere is answered 400 or 404
 * with its `error`.
 */
export type FigmaTokenAnswer =
  | { readonly answered: true; readonly status: number; readonly body: unknown }
  | { readonly answered: false; readonly reason: string };

/** The Figma account now signed in, by its handle, or why no sign-in was kept, in words for the person. */
export type FigmaSignInResult = { readonly ok: true; readonly account: string } | { readonly ok: false; readonly reason: string };

/** Both credentials are replaced together. Only SlackBot may appear in a snapshot. */
export interface SlackTokens { readonly botToken: string; readonly userToken: string }
export type SlackBot =
  | { readonly state: "none" }
  | { readonly state: "valid"; readonly name: string; readonly teamId: string }
  | { readonly state: "invalid"; readonly reason: string };

export const isSlackTokens = (value: unknown): value is SlackTokens => {
  if (!Predicate.isObject(value)) return false;
  const maybeBot = Option.filter(
    "botToken" in value ? Option.fromUndefinedOr(value["botToken"]) : Option.none(),
    Predicate.isString,
  );
  const maybeUser = Option.filter(
    "userToken" in value ? Option.fromUndefinedOr(value["userToken"]) : Option.none(),
    Predicate.isString,
  );
  return Option.isSome(maybeBot) && /^xoxb-[A-Za-z0-9_-]{20,500}$/.test(maybeBot.value)
    && Option.isSome(maybeUser) && /^xoxp-[A-Za-z0-9_-]{20,500}$/.test(maybeUser.value);
};

/**
 * The machine's Discord bot, as Discord says it is now: none set, the bot its token belongs to (with the application id an
 * invite link names), or why Discord refuses it. Never the token.
 */
export type DiscordBot =
  | { readonly state: "none" }
  | { readonly state: "valid"; readonly name: string; readonly applicationId: string }
  | { readonly state: "invalid"; readonly reason: string };

/** Whether text has the shape of a Discord bot token: what the dashboard sends and the daemon keeps. */
export const isDiscordBotToken = (token: string): boolean => /^[A-Za-z0-9._-]{50,200}$/.test(token);

/**
 * The invite includes Manage Threads for the bot's thread and Manage Messages for the person's original channel
 * message. The watch can read and reply without either permission.
 */
export const DISCORD_BOT_PERMISSIONS = Number(BOT_PERMISSIONS);

/** The link that adds a bot to a Discord server with what the watch needs; the person picks the server. */
export const discordInviteLink = (applicationId: string): string =>
  `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&scope=bot&permissions=${DISCORD_BOT_PERMISSIONS}`;

/** Hub → daemon. `prefs` replaces what syncs; `changed` means another write landed on the server; `setLimit` comes from the dashboard. */
export type HubToDaemon =
  | { readonly type: "workflowActivityRequest"; readonly id: string; readonly workflow: string }
  | { readonly type: "workflowRequest"; readonly id: string; readonly clientId: string; /** The workflow's slug: the hub has already chosen this daemon by its key. */ readonly workflow: string;
      readonly operation: "describe" | "listTasks" | "getTask" | "submitEvent"; readonly args: Record<string, unknown>; readonly direct?: true }
  | import("./comment-watch/notice-schema").CommentNotice
  | { readonly type: "prefs"; readonly folders: ReadonlyArray<FolderPrefs> }
  | { readonly type: "changed" }
  | ({ readonly type: "setLimit" } & LimitChange)
  /** A Discord bot token from the dashboard: the daemon keeps it with its other credentials, checks it, and reports `discordBot`. */
  | { readonly type: "setDiscordBotToken"; readonly token: string }
  | ({ readonly type: "setSlackTokens" } & SlackTokens)
  /** The machine's new ID (`isMachineId`) after a rename on the dashboard: the daemon names itself by it from now on. */
  | { readonly type: "renamed"; readonly id: string }
  /** The code Figma sent to `FIGMA_CALLBACK_PATH` with a state naming this machine; answered with `figmaSignInResult`. */
  | { readonly type: "figmaAuthorized"; readonly state: string; readonly code: string };

/** Which of a workflow's two limits a dashboard control sets: how many runs it keeps going, or how many may be on an agent at once. */
export type LimitName = "runs" | "agents";

/** One limit of one workflow on one machine, set from the dashboard: a whole number, or none for the run limit's default. */
export interface LimitChange {
  readonly workflow: string;
  readonly limit: LimitName;
  readonly value: number | null;
}

/**
 * Everything `@jive-sh/workflow-platform`'s `WorkflowsDashboard` draws for one machine: its `WorkflowsPageData` (every
 * workflow with its queue and limits, and its runs now), and each workflow's figures over the last day, which the dashboard
 * reads from the service's figures route when a workflow is opened, all read when the daemon reports. The platform defines
 * each part; only the daemon builds them and only the dashboard reads them, so here they are objects the hub stores as
 * they are. The machine has no CPU limit, so `cpu.use` is none.
 */
export interface RefinementPageData {
  readonly view: object;
  readonly runsNow: ReadonlyArray<object>;
  readonly cpu: { readonly limit: number; readonly use: null };
  /** Each workflow's `WorkflowFigures`, by its name. */
  readonly figures: Readonly<Record<string, object>>;
  /** Why no step can draft on this machine while the workflow still admits work; absent while an account is bound. */
  readonly draftingNotRunning?: string;
}

/** A machine's skill refinement workflow: running, with what the dashboard draws, or why not. */
export type Refinement =
  | { readonly state: "running"; readonly data: RefinementPageData }
  | { readonly state: "notRunning"; readonly reason: string };

/** Hub → dashboard, beside the snapshot: one machine's refinement as it last reported it, which outlives its connection. */
export interface MachineRefinement {
  readonly type: "refinement";
  readonly machineKey: string;
  readonly reportedAt: number;
  readonly refinement: Refinement;
}

export interface SkillView {
  readonly name: string;
  /** On the list of synced skills, which every enabled folder sends and receives. */
  readonly synced: boolean;
  /** The folder has a copy on disk. */
  readonly local: boolean;
  readonly files: ReadonlyArray<FileHash>;
}

export interface FolderView {
  readonly path: string;
  readonly enabled: boolean;
  readonly state: FolderState;
  readonly detail: string | null;
  readonly lastActivityAt: number | null;
  readonly lastActivity: string | null;
  readonly skills: ReadonlyArray<SkillView>;
}

export interface MachineView {
  /** The machine's key (`isMachineKey`): it identifies the machine and never changes. */
  readonly key: string;
  /**
   * The machine's ID (`isMachineId`), its only name, which the dashboard renames. Null for a machine known only
   * from before machine IDs whose ID was invented for it: it has none until a person picks one.
   */
  readonly id: string | null;
  /** True while this machine's daemon holds a connection to the hub. */
  readonly online: boolean;
  /** The version its connected daemon runs; null while offline, or when the daemon is too old to say. */
  readonly daemonVersion: string | null;
  readonly lastSeen: number | null;
  readonly folders: ReadonlyArray<FolderView>;
  /** Its daemon's Discord bot as it last reported it; null while offline, or when the daemon is too old to say. */
  readonly discordBot: DiscordBot | null;
  readonly slackBot?: SlackBot | null;
}

/** A skill on the synced list, as the server holds it: the version every enabled folder converges on. */
export interface SyncedSkill {
  readonly name: string;
  /** `updatedByKey` is the key of the machine each file was last edited on. */
  readonly files: ReadonlyArray<FileHash & { readonly updatedByKey: string; readonly editedAt: number }>;
}

/** Hub → dashboard: the whole picture, resent on every change. It is small, and a diff protocol is not. */
export interface Snapshot {
  readonly type: "snapshot";
  /** The deployed service version. A dashboard built by another version reloads itself. */
  readonly version: string;
  /** The `latest` version of this package on npm, which every daemon upgrades to; null if npm could not be reached. */
  readonly publishedVersion: string | null;
  /**
   * The ID of every machine key that appears anywhere in the snapshot, including the machine each file was last edited
   * on; null for a machine with no ID (`MachineView.id`). Every name the dashboard shows for a machine comes from here
   * or `MachineView.id`, never from its key.
   */
  readonly machineIds: Readonly<Record<string, string | null>>;
  readonly skills: ReadonlyArray<SyncedSkill>;
  readonly machines: ReadonlyArray<MachineView>;
  readonly accounts: ReadonlyArray<AccountView>;
}

/** One machine's latest reading of one account folder, as the service keeps it, offline machines included. */
export interface MachineAccountReading {
  readonly machineKey: string;
  /** When the machine's daemon last sent this account. */
  readonly reportedAt: number;
  readonly usage: AccountUsage;
}

/** One machine's reading as the dashboard shows it: its local use is the sessions counted on this machine. */
export interface MachineAccountView {
  readonly machineKey: string;
  readonly reportedAt: number;
  readonly usage: Omit<AccountUsage, "local"> & { readonly local: LocalUseTotal };
}

/**
 * Which account a dashboard row is: its email, else the id its tool gives, else one folder on one machine,
 * for an account its tool cannot name (Grok, Amazon Bedrock, signed out).
 */
export type AccountKey =
  | { readonly kind: "email"; readonly email: string }
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "unidentified"; readonly machineKey: string; readonly home: string };

/** One account across every machine that has reported it. */
export interface AccountView {
  readonly tool: AccountUsage["tool"];
  readonly key: AccountKey;
  readonly identity: AccountIdentity | null;
  /** From the freshest reading any machine sent: the provider counts every machine's use against one limit. */
  readonly limits: AccountLimits;
  /** Every machine's sessions added up, each session once; `partial` when a machine's could not be read. */
  readonly localTotal: LocalUseTotal;
  /** Each machine's latest reading, by machine key. */
  readonly machines: ReadonlyArray<MachineAccountView>;
}

/** Dashboard → hub. */
export type DashboardMessage =
  | { readonly type: "setFolder"; readonly machineKey: string; readonly path: string; readonly enabled: boolean }
  /** Adds a skill to the synced list, or removes it: one list for every machine and folder. */
  | { readonly type: "setSkill"; readonly skill: string; readonly synced: boolean }
  /** Gives the machine a new ID; refused with `MachineRenameRefused` when the ID is taken or not `isMachineId`. */
  | { readonly type: "renameMachine"; readonly machineKey: string; readonly id: string }
  /** A limit of a machine's workflow, passed to that machine's daemon. */
  | ({ readonly type: "setLimit"; readonly machineKey: string } & LimitChange)
  /** A Discord bot token for one machine, passed to its daemon and kept nowhere on the way. */
  | { readonly type: "setDiscordBotToken"; readonly machineKey: string; readonly token: string }
  | ({ readonly type: "setSlackTokens"; readonly machineKey: string } & SlackTokens);

/** Hub → the dashboard that asked for a rename: why the machine keeps its ID. */
export interface MachineRenameRefused {
  readonly type: "machineRenameRefused";
  readonly machineKey: string;
  readonly reason: string;
}

export interface SlackTokensNotDelivered {
  readonly type: "slackTokensNotDelivered";
  readonly machineKey: string;
  readonly reason: string;
}

/** Hub → the dashboard that sent a token: it reached no daemon, and nothing kept it. */
export interface DiscordBotTokenNotDelivered {
  readonly type: "discordBotTokenNotDelivered";
  readonly machineKey: string;
  readonly reason: string;
}
