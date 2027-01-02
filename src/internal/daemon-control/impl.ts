import { spawnSync } from "node:child_process";
import { Effect, Layer, Option, Stream, String as EffectString, pipe } from "effect";
import { daemonStatuses } from "jive-abstract-library";
import { name } from "../../../package.json";
import { DaemonFailed, requestEvents, type ControlEvent, type ControlRequest } from "../control";
import type { FlagChange, ShownFlag } from "../comment-watch/flags/interface";
import type { WatchChange } from "../comment-watch/settings";
import type { ChangedFlag, Replied } from "../comment-watch/service";
import type { Watching } from "../comment-watch/watching";
import type { PrWatching } from "../pr-watch/watching";
import { RetractionRefused, type RetractionOutcome } from "../skill-refinement/feedback/retraction";
import type { ListedSkill } from "../wire";
import { DaemonControl, type AddedSkill, type DaemonError, type IDaemonControl } from "./interface";

class DaemonControlImpl implements IDaemonControl {
  *login({ id, openSignInPage }: { readonly id: Option.Option<string>; readonly openSignInPage: (url: string) => Effect.Effect<void> }): Effect.fn.Return<string, DaemonError> {
    const event = yield* finalEvent({ type: "login", id: Option.getOrNull(id) }, (event) => event.type === "open" ? openSignInPage(event.url) : Effect.void);
    if (event.type !== "signedIn") return yield* unexpected(event);
    return event.machine;
  }

  *figmaLogin({ openSignInPage }: { readonly openSignInPage: (url: string) => Effect.Effect<void> }): Effect.fn.Return<string, DaemonError> {
    const event = yield* finalEvent({ type: "figmaLogin" }, (event) => event.type === "open" ? openSignInPage(event.url) : Effect.void);
    if (event.type !== "figmaSignedIn") return yield* unexpected(event);
    return event.account;
  }

  *logout(): Effect.fn.Return<boolean, DaemonError> {
    const event = yield* finalEvent({ type: "logout" });
    if (event.type !== "signedOut") return yield* unexpected(event);
    return event.revoked;
  }

  *listSyncedSkills(): Effect.fn.Return<ReadonlyArray<ListedSkill>, DaemonError> {
    const event = yield* finalEvent({ type: "list" });
    if (event.type !== "list") return yield* unexpected(event);
    return event.skills;
  }

  *addSkill(skill: string): Effect.fn.Return<AddedSkill, DaemonError> {
    const event = yield* finalEvent({ type: "add", skill });
    if (event.type !== "added") return yield* unexpected(event);
    return { added: event.added, folders: event.folders, syncingFolders: event.syncingFolders };
  }

  *addFeedback(item: { readonly slug: string; readonly text: string }): Effect.fn.Return<string, DaemonError> {
    const event = yield* finalEvent({ type: "feedback", slug: item.slug, text: item.text });
    if (event.type !== "feedbackAdded") return yield* unexpected(event);
    return event.id;
  }

  *retractFeedback(item: string): Effect.fn.Return<RetractionOutcome | RetractionRefused, DaemonError> {
    const event = yield* finalEvent({ type: "retract", item });
    if (event.type === "retractionRefused") return new RetractionRefused({ reason: event.reason, message: event.message });
    if (event.type !== "feedbackRetracted") return yield* unexpected(event);
    return event.outcome;
  }

  *watching(): Effect.fn.Return<{ readonly comments: Watching; readonly prWatch: PrWatching }, DaemonError> {
    const event = yield* finalEvent({ type: "watching" });
    if (event.type !== "watching") return yield* unexpected(event);
    return { comments: event.comments, prWatch: event.prWatch };
  }

  *changeWatch(change: WatchChange) {
    const event = yield* finalEvent({ type: "changeWatch", change });
    if (event.type !== "watchChanged") return yield* unexpected(event);
    return { changed: event.changed, unavailable: Option.fromNullOr(event.unavailable) };
  }

  *reply(words: { readonly key: string; readonly text: string }): Effect.fn.Return<Replied, DaemonError> {
    const event = yield* finalEvent({ type: "reply", ...words });
    if (event.type !== "replied") return yield* unexpected(event);
    return event.replied;
  }

  *flags(): Effect.fn.Return<ReadonlyArray<ShownFlag>, DaemonError> {
    const event = yield* finalEvent({ type: "flags" });
    if (event.type !== "flags") return yield* unexpected(event);
    return event.flags;
  }

  *changeFlag(change: FlagChange): Effect.fn.Return<ChangedFlag, DaemonError> {
    const event = yield* finalEvent({ type: "changeFlag", change });
    if (event.type !== "flagChanged") return yield* unexpected(event);
    return event.changed;
  }

  *startDaemon(): Effect.fn.Return<void> {
    const statuses = yield* pipe(daemonStatuses, Effect.catch(() => Effect.succeed([])));
    const ours = statuses.filter((status) => status.registration.packageName === name && status.executableExists);
    const uid = Option.map(Option.fromUndefinedOr(process.getuid), (getuid) => getuid());
    for (const { registration } of ours) {
      // A daemon that is still starting has no socket yet either, so this must never stop one: `kickstart` without -k
      // and `start` leave a running or starting daemon alone, where `kickstart -k` and `restart` would kill it.
      const command = startCommandFor(registration, uid);
      const result = yield* Effect.sync(() => spawnSync(command.file, command.args, { stdio: ["ignore", "ignore", "pipe"] }));
      if (result.status !== 0) {
        yield* Effect.logError(formatStartFailure(registration.unit, result));
      }
    }
  }
}

export interface StartCommand {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
}

/** Command that starts one registered daemon without stopping a running or starting instance. */
export function startCommandFor(
  registration: { readonly kind: string; readonly unit: string },
  uid: Option.Option<number>,
): StartCommand {
  if (registration.kind === "launchd") {
    return {
      file: "launchctl",
      args: ["kickstart", `gui/${Option.getOrElse(uid, () => 0)}/${registration.unit}`],
    };
  }
  if (registration.kind === "systemd") {
    return { file: "systemctl", args: ["--user", "start", registration.unit] };
  }
  return { file: "schtasks", args: ["/Run", "/TN", registration.unit] };
}

/** Formats a failed service-manager start attempt using trimmed stderr when present, else the exit status. */
export function formatStartFailure(
  unit: string,
  result: { readonly status: number | null; readonly stderr: string | Uint8Array | null | undefined },
): string {
  const stderr = Option.match(Option.fromNullishOr(result.stderr), {
    onNone: () => "",
    onSome: (value) => EffectString.trim(String(value)),
  });
  const detail = EffectString.isEmpty(stderr) ? `exit ${result.status}` : stderr;
  return `Could not start ${unit}: ${detail}`;
}

/** The event that ends the conversation, after handing each earlier one (only `open`, during a sign-in) to `onEvent`. */
function finalEvent(
  message: ControlRequest,
  onEvent: (event: ControlEvent) => Effect.Effect<void> = () => Effect.void,
): Effect.Effect<ControlEvent, DaemonError> {
  return pipe(
    requestEvents(message),
    Stream.tap(onEvent),
    Stream.runLast,
    Effect.flatMap(Option.match({
      onNone: () => Effect.fail(new DaemonFailed({ message: "the daemon closed the connection without answering" })),
      onSome: (event) => Effect.succeed(event),
    })),
  );
}

/** An `error` event is the daemon refusing the request; anything else is an answer to a different request. */
function unexpected(event: ControlEvent): Effect.Effect<never, DaemonFailed> {
  return Effect.fail(new DaemonFailed({
    message: event.type === "error" ? event.message : `unexpected answer from the daemon: ${JSON.stringify(event)}`,
  }));
}

export const DaemonControlLive = Layer.succeed(DaemonControl, new DaemonControlImpl());
