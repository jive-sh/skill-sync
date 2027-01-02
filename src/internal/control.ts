import { createConnection, createServer, type Server, type Socket } from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { Cause, Data, Effect, Queue, Stream, String as EffectString } from "effect";
import { CONTROL_SOCKET } from "./config";
import type { DriveDoc, ReadableDoc } from "./comment-watch/google-docs";
import type { FlagChange, ShownFlag } from "./comment-watch/flags/interface";
import type { WatchChange } from "./comment-watch/settings";
import type { ChangedFlag, Replied } from "./comment-watch/service";
import type { Watching } from "./comment-watch/watching";
import type { PrWatching } from "./pr-watch/watching";
import type { RetractionOutcome, RetractionRefusalReason } from "./skill-refinement/feedback/retraction";
import type { ListedSkill } from "./wire";

/**
 * The channel between the CLI and the running daemon.
 *
 * The daemon owns the sync token: it claims it from the server once a passkey approves its sign-in, and keeps it in `~/.jive/`, so it never
 * passes through the CLI. The CLI's `login`, `logout`, `list` and `add` are requests to the daemon over this
 * channel. Messages are newline-delimited JSON; each request gets events until one that
 * ends it.
 */

export type ControlRequest =
  /** `id` is the ID to ask for when the service does not know this machine's key yet, or knows it with no ID; null for a machine that has one, and the service refuses it for any other. */
  | { readonly type: "login"; readonly id: string | null }
  /** Signs the comment watch in to Figma (`FigmaSignIns`): answered with `open`, then `figmaSignedIn` once approved. */
  | { readonly type: "figmaLogin" }
  | { readonly type: "logout" }
  /** The synced list, which the daemon fetches from the server with its token. */
  | { readonly type: "list" }
  /** Puts a skill on this machine on the synced list, after checking its files (`checkSkillToAdd`). */
  | { readonly type: "add"; readonly skill: string }
  /** Hands one feedback item to this machine's skill refinement workflow: a few words naming it, and its text. */
  | { readonly type: "feedback"; readonly slug: string; readonly text: string }
  /** Retracts one feedback item handed over by mistake, by the id `feedback` gave (`retraction.ts`). */
  | { readonly type: "retract"; readonly item: string }
  /** What the daemon is watching for comments and pull requests, as its own reads found it. */
  | { readonly type: "watching" }
  | { readonly type: "listWatchDocs" }
  | { readonly type: "readWatchDoc"; readonly document: string }
  | { readonly type: "changeWatch"; readonly change: WatchChange }
  /** An agent's words for a comment it was told of, to be posted once. */
  | { readonly type: "reply"; readonly key: string; readonly text: string }
  /** The comment watch's flag rules (`skill-sync flag show`). */
  | { readonly type: "flags" }
  /** A change to a flag rule (`skill-sync flag on`, `off` and `split`). */
  | { readonly type: "changeFlag"; readonly change: FlagChange };

export type ControlEvent =
  /**
   * Sign-in has started: the page that approves it, from a browser on this computer or any other; with a passkey for
   * `login`, in Figma for `figmaLogin`.
   */
  | { readonly type: "open"; readonly url: string }
  /** `machine` is the machine's ID. */
  | { readonly type: "signedIn"; readonly machine: string }
  /** `account` is the handle of the Figma account the comment watch now reads and posts as. */
  | { readonly type: "figmaSignedIn"; readonly account: string }
  | { readonly type: "signedOut"; readonly revoked: boolean }
  | { readonly type: "list"; readonly skills: ReadonlyArray<ListedSkill> }
  /**
   * The skill is on the synced list. `added` is false when it already was. `folders` are this machine's
   * folders that hold it; `syncingFolders` are those ticked on the dashboard, which upload it.
   */
  | {
    readonly type: "added";
    readonly skill: string;
    readonly added: boolean;
    readonly folders: ReadonlyArray<string>;
    readonly syncingFolders: ReadonlyArray<string>;
  }
  /** The item is in the workflow's intake, under this id. */
  | { readonly type: "feedbackAdded"; readonly id: string }
  | { readonly type: "feedbackRetracted"; readonly outcome: RetractionOutcome }
  /** The item was not retracted, for `reason`, which `message` says in plain words. */
  | { readonly type: "retractionRefused"; readonly reason: RetractionRefusalReason; readonly message: string }
  | { readonly type: "watching"; readonly comments: Watching; readonly prWatch: PrWatching }
  | { readonly type: "watchDocs"; readonly docs: ReadonlyArray<DriveDoc> }
  | { readonly type: "watchDocRead"; readonly doc: ReadableDoc }
  | { readonly type: "watchChanged"; readonly changed: boolean; readonly unavailable: string | null }
  | { readonly type: "replied"; readonly replied: Replied }
  | { readonly type: "flags"; readonly flags: ReadonlyArray<ShownFlag> }
  | { readonly type: "flagChanged"; readonly changed: ChangedFlag }
  | { readonly type: "error"; readonly message: string };

const isFinal = (event: ControlEvent): boolean => event.type !== "open";

/** No daemon is listening on the control socket: it is stopped, or has not started since the install. */
export class DaemonNotRunning extends Data.TaggedError("DaemonNotRunning")<{ readonly message: string }> {}

/** The daemon is running but the request failed: it refused it, answered nonsense, or hung up. */
export class DaemonFailed extends Data.TaggedError("DaemonFailed")<{ readonly message: string }> {}

/**
 * Sends one request and streams the daemon's events, ending after the final one. The socket is closed when the
 * stream ends or is interrupted, so a caller that stops waiting (a time limit on Tab) leaves nothing open.
 */
export function requestEvents(message: ControlRequest): Stream.Stream<ControlEvent, DaemonNotRunning | DaemonFailed> {
  return Stream.callback<ControlEvent, DaemonNotRunning | DaemonFailed>((queue) => Effect.acquireRelease(
    Effect.sync(() => {
      let settled = false;
      const fail = (error: DaemonNotRunning | DaemonFailed) => {
        if (settled) return;
        settled = true;
        Queue.failCauseUnsafe(queue, Cause.fail(error));
      };
      const socket = createConnection(CONTROL_SOCKET);
      socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
      socket.on("error", (cause: NodeJS.ErrnoException) => fail(cause.code === "ENOENT" || cause.code === "ECONNREFUSED"
        ? new DaemonNotRunning({ message: `the skill-sync daemon is not running (${cause.code} on ${CONTROL_SOCKET})` })
        : new DaemonFailed({ message: cause.message })));
      readLines(socket, (line) => {
        if (settled) return;
        let event: ControlEvent;
        try {
          event = JSON.parse(line) as ControlEvent;
        } catch {
          return fail(new DaemonFailed({ message: `unexpected answer from the daemon: ${line}` }));
        }
        Queue.offerUnsafe(queue, event);
        if (isFinal(event)) {
          settled = true;
          socket.end();
          Queue.endUnsafe(queue);
        }
      });
      socket.on("close", () => fail(new DaemonFailed({ message: "the daemon closed the connection without answering" })));
      return socket;
    }),
    (socket) => Effect.sync(() => socket.destroy()),
  ));
}

/** One request being answered: send events, and end the conversation with a final one. */
export interface Reply {
  readonly send: (event: ControlEvent) => void;
}

/**
 * Listens on the control socket. Resolves false, without listening, when another live daemon already
 * holds it: two installs of skill-sync mean two daemons, and the second stands down rather than fight.
 */
export async function serve(handle: (message: ControlRequest, reply: Reply) => void): Promise<Server | false> {
  if (await answers()) return false;
  // Nothing answered, so a socket file left here is from a daemon that died; it would block the listen.
  if (process.platform !== "win32") rmSync(CONTROL_SOCKET, { force: true });

  const server = createServer((socket) => {
    const reply: Reply = {
      send: (event) => {
        if (socket.writable) socket.write(`${JSON.stringify(event)}\n`);
        if (isFinal(event)) socket.end();
      },
    };
    readLines(socket, (line) => {
      try {
        handle(JSON.parse(line) as ControlRequest, reply);
      } catch (cause) {
        reply.send({ type: "error", message: cause instanceof Error ? cause.message : String(cause) });
      }
    });
    socket.on("error", () => {}); // A CLI that went away mid-request; nothing to tell it.
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(CONTROL_SOCKET, () => resolve());
  });
  // Only this user may talk to the daemon that holds their token.
  if (process.platform !== "win32") chmodSync(CONTROL_SOCKET, 0o600);
  return server;
}

/** Whether a live daemon is listening on the control socket. */
function answers(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(CONTROL_SOCKET);
    socket.on("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

function readLines(socket: Socket, onLine: (line: string) => void): void {
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = EffectString.trim(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (!EffectString.isEmpty(line)) onLine(line);
    }
  });
}
