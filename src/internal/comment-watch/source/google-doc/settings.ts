/** A GOOGLE DOC IN THE SETTINGS: which of its tabs are watched, and the Google sign-in it is read as. */
import { Array as EffectArray, Option, Schema } from 'effect';
import type { CommentWatchSettings, SourceSettings } from '../../settings';

const Name = Schema.NonEmptyString;
/** Prints an access token on its standard output: a program and its arguments, run without a shell. */
export const TokenCommand = Schema.NonEmptyArray(Name);
export const GoogleAccount = Schema.String.check(Schema.isPattern(/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/));

const command = { tokenCommand: TokenCommand };
const desktop = { googleAccount: GoogleAccount };
/** The Google Cloud project the Docs API counts the reads against, for a sign-in that names none. */
const quotaProject = Schema.optionalKey(Name);
export const GoogleSignIn = Schema.Union([Schema.Struct({ ...command, quotaProject }), Schema.Struct({ ...desktop, quotaProject })]);
export type GoogleSignIn = typeof GoogleSignIn.Type;

/** A Google Doc, and which of its tabs, by id: a tab's id is immutable and its title is not. */
const doc = {
  kind: Schema.Literal('google-doc'),
  document: Name,
  /**
   * Each watched top-level tab, which covers every tab underneath it, at any depth, as the Doc nests them when it is read. A
   * tab that is not top-level is refused when the Doc is read.
   */
  tabs: Schema.NonEmptyArray(Schema.String.annotate({ message: 'expected a tab id alone, such as "t.0": commentWatch.harness names who answers' }).check(Schema.isNonEmpty())),
  quotaProject,
};
export const GoogleDocSettings = Schema.Union([Schema.Struct({ ...doc, ...command }), Schema.Struct({ ...doc, ...desktop })]);
export type GoogleDocSettings = typeof GoogleDocSettings.Type;

/** Stops watching a whole Doc. A Doc is added by editing the settings. */
export const GoogleDocWatchChange = Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('doc'), document: Name });

export const isGoogleDoc = (s: SourceSettings): s is GoogleDocSettings => s.kind === 'google-doc';

const googleSignInOf = (account: GoogleSignIn): GoogleSignIn => {
  const credentials = 'googleAccount' in account ? { googleAccount: account.googleAccount } : { tokenCommand: account.tokenCommand };
  return Option.match(Option.fromUndefinedOr(account.quotaProject), {
    onNone: () => credentials,
    onSome: (quotaProject) => ({ ...credentials, quotaProject }),
  });
};

/** Use the named Doc's sign-in for its check, otherwise the machine default or the sole sign-in already in use. */
export const googleSignInOption = (settings: CommentWatchSettings, document?: string): Option.Option<GoogleSignIn> => {
  const googleDocs = settings.sources.filter(isGoogleDoc);
  const maybeExisting = Option.flatMap(Option.fromUndefinedOr(document), (docId) =>
    EffectArray.findFirst(googleDocs, (s) => s.document === docId).pipe(Option.map(googleSignInOf)),
  );
  if (Option.isSome(maybeExisting)) return maybeExisting;
  const maybeDefault = Option.fromUndefinedOr(settings.google);
  if (Option.isSome(maybeDefault)) return maybeDefault;
  const accounts = googleDocs.map(googleSignInOf);
  return EffectArray.head(accounts).pipe(
    Option.filter((first) => accounts.every((account) => JSON.stringify(account) === JSON.stringify(first))),
  );
};

/** Use the named Doc's sign-in for its check, otherwise the machine default or the sole sign-in already in use. */
export const googleSignIn = (settings: CommentWatchSettings, document?: string) =>
  Option.getOrUndefined(googleSignInOption(settings, document));
