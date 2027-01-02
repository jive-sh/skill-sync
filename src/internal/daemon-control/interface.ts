import { Context, type Effect, type Option } from "effect";
import type { DaemonFailed, DaemonNotRunning } from "../control";
import type { FlagChange, ShownFlag } from "../comment-watch/flags/interface";
import type { WatchChange } from "../comment-watch/settings";
import type { ChangedFlag, Replied } from "../comment-watch/service";
import type { Watching } from "../comment-watch/watching";
import type { PrWatching } from "../pr-watch/watching";
import type { RetractionOutcome, RetractionRefused } from "../skill-refinement/feedback/retraction";
import type { ListedSkill } from "../wire";

export type DaemonError = DaemonNotRunning | DaemonFailed;

/** What `addSkill` did; see the `added` event in `control.ts`. */
export interface AddedSkill {
  /** False when the skill was already on the synced list. */
  readonly added: boolean;
  /** This machine's folders that hold the skill. */
  readonly folders: ReadonlyArray<string>;
  /** Those of them ticked on the dashboard, which upload it. */
  readonly syncingFolders: ReadonlyArray<string>;
}

/**
 * What the CLI asks of the running daemon, which owns the sync token, so every request that needs the token goes
 * through it. Every method fails with `DaemonNotRunning` when no daemon listens; none starts one by itself, so Tab
 * completion can ask without waiting for a daemon to start.
 */
export interface IDaemonControl {
  /**
   * Signs this machine in. `openSignInPage` is given the page where a passkey approves the sign-in, on this computer or
   * any other, and the method returns the machine's name once the daemon has claimed its token.
   */
  login(input: { readonly id: Option.Option<string>; readonly openSignInPage: (url: string) => Effect.Effect<void> }): Effect.fn.Return<string, DaemonError>;
  /**
   * Signs the comment watch in to Figma. `openSignInPage` is given the link that approves it in Figma, from a browser on this
   * computer or any other, and the method returns the Figma account's handle once the daemon keeps its sign-in.
   */
  figmaLogin(input: { readonly openSignInPage: (url: string) => Effect.Effect<void> }): Effect.fn.Return<string, DaemonError>;
  /** Signs this machine out; returns whether the server revoked the token. */
  logout(): Effect.fn.Return<boolean, DaemonError>;
  /** The synced list, as the server holds it. */
  listSyncedSkills(): Effect.fn.Return<ReadonlyArray<ListedSkill>, DaemonError>;
  /** Puts a skill on this machine on the synced list, once the daemon has checked its files. */
  addSkill(skill: string): Effect.fn.Return<AddedSkill, DaemonError>;
  /** Hands one feedback item to this machine's skill refinement workflow; returns its id in the intake. */
  addFeedback(item: { readonly slug: string; readonly text: string }): Effect.fn.Return<string, DaemonError>;
  /** Retracts one feedback item handed over by mistake, by the id `addFeedback` returned; gives what it did, or why it didn't. */
  retractFeedback(item: string): Effect.fn.Return<RetractionOutcome | RetractionRefused, DaemonError>;
  /** What the daemon is watching for comments and pull requests now, as its own reads found it. */
  watching(): Effect.fn.Return<{ readonly comments: Watching; readonly prWatch: PrWatching }, DaemonError>;
  changeWatch(change: WatchChange): Effect.fn.Return<{ readonly changed: boolean; readonly unavailable: Option.Option<string> }, DaemonError>;
  /** Hands over an agent's words for a comment it was told of; says what became of them. */
  reply(words: { readonly key: string; readonly text: string }): Effect.fn.Return<Replied, DaemonError>;
  /** The comment watch's flag rules, with each variant this machine cannot run. */
  flags(): Effect.fn.Return<ReadonlyArray<ShownFlag>, DaemonError>;
  /** Changes a flag rule; says how it reads now, or why it was not changed. */
  changeFlag(change: FlagChange): Effect.fn.Return<ChangedFlag, DaemonError>;
  /**
   * Starts this package's registered daemon through its service manager (launchd, systemd or Task Scheduler), and leaves
   * one that is running or still starting alone.
   */
  startDaemon(): Effect.fn.Return<void>;
}

export class DaemonControl extends Context.Service<DaemonControl, IDaemonControl>()("DaemonControl") {}
