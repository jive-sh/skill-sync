/**
 * A KIND OF PLACE COMMENTS ARE LEFT, as the settings, the watch commands and `skill-sync watching` know it: everything about one
 * kind is in its own folder, and the code above it knows only this. Adding a kind is one more implementation, listed in
 * `kinds.ts`.
 */
import type { Effect } from 'effect';
import type { HttpClient } from 'effect/http';
import type { CommentWatchSettings, SourceSettings, WatchChange } from '../settings';
import type { KeptPlace, ReadState, WatchedPlace } from '../watching';
import type { ICommentSource } from './interface';
import type { ISignIn } from './sign-in';

export interface SourceDeps {
  readonly client: HttpClient.HttpClient;
  readonly signIn: (by: { readonly service: string; readonly command: ReadonlyArray<string> }) => ISignIn;
  /** The home folder commands run in. */
  readonly home: string;
  /**
   * A request to the Skill Sync service as this machine, with its session, for a sign-in the service holds the app's secret
   * for: Figma's, which only the service can renew.
   */
  readonly skillSync: (path: string, init: RequestInit) => Promise<Response>;
}

export interface ISourceKind {
  /** The `kind` its settings entries and its places carry. */
  readonly kind: SourceSettings['kind'];
  /** One settings entry of this kind, or why it is not one: a mistyped key fails rather than being ignored. */
  decode(raw: unknown): Effect.Effect<SourceSettings, string>;
  /** Every place and entry in it that the settings' entries of this kind name, one name each whatever its case. Pure. */
  places(sources: ReadonlyArray<SourceSettings>): ReadonlyArray<string>;
  /** The sources that read the settings' entries of this kind. */
  sources(input: { readonly settings: CommentWatchSettings; readonly deps: SourceDeps }): ReadonlyArray<ICommentSource>;
  /** The settings after a watch change; the same object where the change is not of this kind or changes nothing. */
  change(input: { readonly settings: CommentWatchSettings; readonly change: WatchChange }): CommentWatchSettings;
  /** A place of this kind as `skill-sync watching` gives it. Pure. */
  watched(place: KeptPlace): WatchedPlace;
  /** What `skill-sync watching` prints for a place, where it is of this kind; none for any other. Pure. */
  lines(input: { readonly place: WatchedPlace; readonly line: WatchingLine }): ReadonlyArray<string>;
}

/** One printed line: its depth, its name, and the state and link it was read with. */
export type WatchingLine = (input: { readonly depth: number; readonly name: string; readonly state: ReadState & { readonly link: string } }) => string;
