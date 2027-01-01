/**
 * What a person is told while folders fail to sync: once when a cause starts, in plain words, and once when every folder
 * syncs again, saying for how long they did not.
 *
 * Since 0.55.0 every sync fetches and pushes through the skills repository with `jive org <organization> ssh`, which asks
 * Jive's server to confirm this machine's session first. While Jive is down, every folder's sync fails the same way on
 * every cycle, each time with another request ID; logging each failure filled the log with the same line four times every
 * five minutes. The causes below are told apart by the line `jive org <organization> ssh`, ssh or GitHub prints (jive's
 * `signing-session.ts` and `extension-daemon/impl.ts` word Jive's), which git passes on (`GitFailed`).
 *
 * Nothing is lost while a known cause lasts: a sync that cannot fetch writes nothing to the folder and leaves every edit
 * there, and one that cannot push leaves the edit in the folder, which the next sync commits again.
 */
import { Option } from "effect";
import { compactDuration } from "./comment-watch/workflow/reply-timing";
import { LocalFileConflict } from "./file-sync";
import { RUN_JIVE_UPGRADE } from "./jive-daemon";
import type { FolderRecovery } from "./wire";

/** Why syncs fail: a cause known here, in plain words, or another, with the words the failure gave. */
export type SyncFailureCause =
  | {
    readonly kind: "known";
    /** The same for every failure with this cause, whatever the folder or the request. */
    readonly key: string;
    readonly recovery: Exclude<FolderRecovery, "unknown">;
    /** Why nothing syncs, to follow "not syncing:". */
    readonly why: string;
    /** What ends it, as a sentence: the daemon by itself, or what the person runs. */
    readonly resume: string;
  }
  | { readonly kind: "other"; readonly text: string };

/** Each known cause, first match wins: Jive's own lines before ssh's and GitHub's. */
type KnownCause = Omit<Extract<SyncFailureCause, { kind: "known" }>, "kind">;
const KNOWN_CAUSES: ReadonlyArray<KnownCause & { readonly pattern: RegExp }> = [
  {
    key: "jive-server-failing",
    recovery: "automatic",
    // jive-daemon's refusal when Jive's server answered its session check with an error (its `GetSession`).
    pattern: /Jive's server could not check this machine's session/,
    why: "Jive's server is failing, so this computer cannot reach the skills repository on GitHub",
    resume: "They sync by themselves once Jive's server is back.",
  },
  {
    key: "jive-server-unreachable",
    recovery: "automatic",
    pattern: /can't reach Jive's server/,
    why: "this computer cannot reach Jive's server, so it cannot reach the skills repository on GitHub",
    resume: "They sync by themselves once it can reach Jive's server again.",
  },
  {
    key: "signed-out-of-jive",
    recovery: "manual",
    pattern: /not signed in to Jive/,
    why: "this computer is signed out of Jive",
    resume: "To resume, run `jive user login` on it.",
  },
  {
    key: "jive-daemon-down",
    recovery: "manual",
    pattern: /jive's daemon is not running|jive's daemon did not answer/,
    why: "jive-daemon is not answering on this computer, so it cannot reach the skills repository on GitHub",
    resume: `To resume, ${RUN_JIVE_UPGRADE}.`,
  },
  {
    key: "github-refused-key",
    recovery: "manual",
    pattern: /Permission denied \(publickey\)/,
    why: "GitHub refused the organization's Jive key for the skills repository",
    resume: "To resume, the organization's Jive key must be on a GitHub account that can write to the skills repository.",
  },
  {
    key: "repository-not-found",
    recovery: "manual",
    pattern: /Repository not found/i,
    why: "GitHub says the skills repository does not exist, or the organization's Jive key cannot open it",
    resume: "To resume, give the organization's Jive key access to the skills repository the Skill Sync service names.",
  },
  {
    key: "github-unreachable",
    recovery: "automatic",
    pattern: /Could not resolve hostname|Connection timed out|Connection refused|Network is unreachable|Operation timed out/,
    why: "this computer cannot reach GitHub",
    resume: "They sync by themselves once it can reach GitHub again.",
  },
];

/** A request's ID changes on every try, so it never makes two failures different causes. */
const REQUEST_ID = /\[Request ID: [^\]]*\] ?/g;

/** The cause of one failed sync, from its one-line reason. Pure. */
export const syncFailureCause = (reason: string): SyncFailureCause => {
  const known = KNOWN_CAUSES.find(({ pattern }) => pattern.test(reason));
  return known === undefined
    ? { kind: "other", text: reason.replace(REQUEST_ID, "") }
    : { kind: "known", key: known.key, recovery: known.recovery, why: known.why, resume: known.resume };
};

const explanation = (cause: SyncFailureCause): string => cause.kind === "known"
  ? `${cause.why}. Nothing is lost: edits stay on this computer. ${cause.resume}`
  : `${cause.text}. The daemon tries again by itself.`;

const outageLine = (input: { readonly maybeSince: Option.Option<string>; readonly body: string; readonly reason: string }): string => {
  const since = Option.isSome(input.maybeSince) ? ` since ${input.maybeSince.value}` : "";
  return `Skills are not syncing between your computers${since}: ${input.body} Cause: ${input.reason}`;
};

/** A list request observes a failure independently of the daemon's cycles, so it cannot date the outage. */
export const describeListFailure = (reason: string): string => {
  const cause = syncFailureCause(reason);
  return cause.kind === "known" ? outageLine({ maybeSince: Option.none(), body: explanation(cause), reason }) : cause.text;
};

/** A time as the daemon's other lines say one (`describeNoSession`). Pure. */
const utcTime = (ms: number): string => `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;

/** How long, in hours and minutes, or seconds under one minute. Pure. */
const describeDuration = (ms: number): string => compactDuration(ms < 60_000 ? ms / 1000 : Math.round(ms / 60_000) * 60);

/** What one failed sync tells the person: the line to log when it starts a report, and the folder's state for the dashboard. */
export interface FailureReport {
  readonly maybeLogLine: Option.Option<string>;
  readonly recovery: FolderRecovery;
  /** The same on every failure with the same cause in a row, so the hub is told once (`report` sends only changes). */
  readonly detail: string;
}

/** The daemon's one record of the folders whose last sync failed, kept for its life. */
export class SyncOutage {
  private readonly failing = new Map<string, { readonly key: string; readonly since: number }>();
  /** Since when some folder has not synced; none while every folder syncs. */
  private maybePausedSince = Option.none<number>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** A sync of `folder` failed for `reason`. Only the first failure with a cause no failing folder already has is logged. */
  failed(input: { readonly folder: string; readonly reason: unknown }): FailureReport {
    const now = this.clock();
    const reason = input.reason instanceof Error ? input.reason.message : String(input.reason);
    // A local path can itself contain words from an SSH diagnostic. Only the typed conflict is safe to show.
    const conflict = input.reason instanceof LocalFileConflict;
    const cause: SyncFailureCause = conflict ? { kind: "other", text: reason } : syncFailureCause(reason);
    // A cause of its own is told per folder: nothing says it is the same on the others.
    const key = cause.kind === "known" ? cause.key : `${input.folder}\0${cause.text}`;
    const since = this.failing.get(input.folder)?.since ?? now;
    if (Option.isNone(this.maybePausedSince)) this.maybePausedSince = Option.some(since);
    const at = utcTime(since);
    const body = conflict ? reason : explanation(cause);
    const detail = conflict || cause.kind === "known"
      ? `Not syncing since ${at}: ${body}`
      : `Not syncing since ${at}. The cause is unknown. This computer will try again automatically.`;
    const told = [...this.failing.values()].some((failure) => failure.key === key);
    this.failing.set(input.folder, { key, since });
    const recovery = conflict ? "manual" : cause.kind === "known" ? cause.recovery : "unknown";
    if (told) return { maybeLogLine: Option.none(), detail, recovery };
    return {
      maybeLogLine: Option.some(cause.kind === "known"
        ? outageLine({ maybeSince: Option.some(at), body, reason })
        : `${input.folder}: not syncing since ${at}: ${body}`),
      detail,
      recovery,
    };
  }

  /** A sync of `folder` succeeded. Answers the line to log when it was the last folder failing. */
  synced(folder: string): Option.Option<string> {
    if (!this.failing.delete(folder) || this.failing.size > 0 || Option.isNone(this.maybePausedSince)) return Option.none();
    const pausedFor = this.clock() - this.maybePausedSince.value;
    this.maybePausedSince = Option.none();
    return Option.some(`Skills are syncing between your computers again; they had not synced for ${describeDuration(pausedFor)}. Edits made meanwhile have been sent.`);
  }

  /** `folder` no longer syncs: its failures are forgotten, and no line says it syncs again. */
  stopped(folder: string): void {
    this.failing.delete(folder);
    if (this.failing.size === 0) this.maybePausedSince = Option.none();
  }
}
