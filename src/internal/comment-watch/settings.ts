/**
 * WHAT THIS MACHINE WATCHES, from `commentWatch` in `~/.jive/skill-sync.json`. The code knows kinds of sources and nothing
 * about any one of them: every Doc, repository, person and T3 project is named here, on the machine that watches them.
 */
import { Effect, Schema, SchemaIssue } from 'effect';
import fs from 'node:fs';
import { DEFAULT_TAG } from './protocol';

const Name = Schema.NonEmptyString;
/** Prints an access token on its standard output: a program and its arguments, run without a shell. */
const TokenCommand = Schema.NonEmptyArray(Name);

/** A Google Doc, and which of its tabs, by id: a tab's id is immutable and its title is not. */
export const GoogleDocSettings = Schema.Struct({
  kind: Schema.Literal('google-doc'),
  document: Name,
  /** Each watched tab, and the T3 project whose command thread answers what is left on it. */
  tabs: Schema.NonEmptyArray(Schema.Struct({ tab: Name, project: Name })),
  tokenCommand: TokenCommand,
  /** The Google Cloud project the Docs API counts the reads against, for a sign-in that names none. */
  quotaProject: Schema.optionalKey(Name),
});
export type GoogleDocSettings = typeof GoogleDocSettings.Type;

/** The open pull requests these authors wrote in these repositories (`owner/name`), read and answered as `gh` is signed in. */
export const GitHubPullRequestsSettings = Schema.Struct({
  kind: Schema.Literal('github-pull-requests'),
  repositories: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/))),
  authors: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/))),
});
export type GitHubPullRequestsSettings = typeof GitHubPullRequestsSettings.Type;

export type SourceSettings = GoogleDocSettings | GitHubPullRequestsSettings;
export interface CommentWatchSettings {
  /** The name that tags the agent in a pull request comment, without its @. */
  readonly tag: string;
  readonly sources: ReadonlyArray<SourceSettings>;
}

const Listed = Schema.decodeUnknownEffect(Schema.Struct({
  tag: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/))),
  sources: Schema.Array(Schema.Unknown),
}), { onExcessProperty: 'error' });
const sourceOfKind: Readonly<Record<SourceSettings['kind'], (source: unknown) => Effect.Effect<SourceSettings, Schema.SchemaError>>> = {
  'google-doc': Schema.decodeUnknownEffect(GoogleDocSettings, { onExcessProperty: 'error' }),
  'github-pull-requests': Schema.decodeUnknownEffect(GitHubPullRequestsSettings, { onExcessProperty: 'error' }),
};
const isKind = Schema.is(Schema.Literals(['google-doc', 'github-pull-requests']));
const formatIssue = SchemaIssue.makeFormatterDefault();

/** A repository and an author watched there, as GitHub compares names: whatever their case. */
export interface RepositoryAuthor { readonly repository: string; readonly author: string }
export const repositoryAuthors = (sources: ReadonlyArray<SourceSettings>): ReadonlyArray<RepositoryAuthor> =>
  sources.flatMap((s) => (s.kind === 'github-pull-requests' ? s.repositories.flatMap((repository) => s.authors.map((author) => ({ repository, author }))) : []));

/** Every place the settings name, one name each whatever its case. Pure. */
const places = (sources: ReadonlyArray<SourceSettings>): ReadonlyArray<string> => [
  ...sources.flatMap((s) => (s.kind === 'google-doc' ? [s.document, ...s.tabs.map((t) => `${s.document} ${t.tab}`)] : [])),
  ...repositoryAuthors(sources).map((p) => `${p.repository} ${p.author}`.toLowerCase()),
];

/** The settings' `commentWatch`, or why it names nothing this machine can watch. A typo'd key fails rather than being ignored. */
export const decodeSettings = (raw: unknown): Effect.Effect<CommentWatchSettings, string> => Effect.gen(function* () {
  const listed = yield* Effect.mapError(Listed(raw), (e) => formatIssue(e.issue));
  // Each by its own kind, so what is wrong with one is said of it and not of every kind it might have been.
  const sources = yield* Effect.forEach(listed.sources, (source, i): Effect.Effect<SourceSettings, string> => {
    const kind = typeof source === 'object' && source !== null && 'kind' in source ? source.kind : undefined;
    if (!isKind(kind)) return Effect.fail(`source ${i + 1}'s kind is neither google-doc nor github-pull-requests`);
    return Effect.mapError(sourceOfKind[kind](source), (e) => `source ${i + 1} (${kind}): ${formatIssue(e.issue)}`);
  });
  const named = places(sources);
  const twice = named.find((p, i) => named.indexOf(p) !== i);
  if (twice !== undefined) return yield* Effect.fail(`${twice} is named twice`);
  return { tag: listed.tag ?? DEFAULT_TAG, sources };
});

/** What a settings file says to watch: no source where it names none. */
export const readSettings = (file: string): Effect.Effect<CommentWatchSettings, string> => Effect.gen(function* () {
  const raw = yield* Effect.try({ try: () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as { readonly commentWatch?: unknown } : {}), catch: (e) => `${file} could not be read: ${String(e)}` });
  if (raw.commentWatch === undefined) return { tag: DEFAULT_TAG, sources: [] };
  return yield* Effect.mapError(decodeSettings(raw.commentWatch), (why) => `commentWatch in ${file}: ${why}`);
});
