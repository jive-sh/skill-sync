/** A GOOGLE DOC IN THE SETTINGS: which of its tabs are watched, and the Google sign-in it is read as. */
import { Schema } from 'effect';
import type { CommentWatchSettings, SourceSettings } from '../../settings';

const Name = Schema.NonEmptyString;
/** Prints an access token on its standard output: a program and its arguments, run without a shell. */
export const TokenCommand = Schema.NonEmptyArray(Name);

/** A Google Doc, and which of its tabs, by id: a tab's id is immutable and its title is not. */
export const GoogleDocSettings = Schema.Struct({
  kind: Schema.Literal('google-doc'),
  document: Name,
  /**
   * Each watched top-level tab, which covers every tab underneath it, at any depth, as the Doc nests them when it is read. A
   * tab that is not top-level is refused when the Doc is read.
   */
  tabs: Schema.NonEmptyArray(Schema.String.annotate({ message: 'expected a tab id alone, such as "t.0": commentWatch.harness names who answers' }).check(Schema.isNonEmpty())),
  tokenCommand: TokenCommand,
  /** The Google Cloud project the Docs API counts the reads against, for a sign-in that names none. */
  quotaProject: Schema.optionalKey(Name),
});
export type GoogleDocSettings = typeof GoogleDocSettings.Type;

export const GoogleSignIn = Schema.Struct({
  tokenCommand: TokenCommand,
  quotaProject: Schema.optionalKey(Name),
});
export type GoogleSignIn = typeof GoogleSignIn.Type;

/** Stops watching a whole Doc. A Doc is added by editing the settings. */
export const GoogleDocWatchChange = Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('doc'), document: Name });

export const isGoogleDoc = (s: SourceSettings): s is GoogleDocSettings => s.kind === 'google-doc';

const googleSignInOf = ({ tokenCommand, quotaProject }: GoogleSignIn): GoogleSignIn =>
  quotaProject === undefined ? { tokenCommand } : { tokenCommand, quotaProject };

/** Use the named Doc's sign-in for its check, otherwise the machine default or the sole sign-in already in use. */
export const googleSignIn = (settings: CommentWatchSettings, document?: string): GoogleSignIn | undefined => {
  const existing = settings.sources.filter(isGoogleDoc).find((s) => s.document === document);
  if (existing !== undefined) return googleSignInOf(existing);
  if (settings.google !== undefined) return settings.google;
  const accounts = settings.sources.filter(isGoogleDoc).map(googleSignInOf);
  const [first] = accounts;
  return first !== undefined && accounts.every((account) => JSON.stringify(account) === JSON.stringify(first)) ? first : undefined;
};
