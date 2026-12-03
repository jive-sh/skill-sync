/**
 * WHAT THIS MACHINE WATCHES, from `commentWatch` in `~/.jive/skill-sync.json`. The code knows kinds of sources and nothing
 * about any one of them: every Doc, repository, person and T3 project is named here, on the machine that watches them.
 */
import { Effect, Schema, SchemaIssue } from 'effect';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DEFAULT_TAG } from './protocol';

const Name = Schema.NonEmptyString;
const Repository = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/));
const Author = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/));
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

const GoogleSignIn = Schema.Struct({
  tokenCommand: TokenCommand,
  quotaProject: Schema.optionalKey(Name),
});
export type GoogleSignIn = typeof GoogleSignIn.Type;

const googleSignInOf = ({ tokenCommand, quotaProject }: GoogleSignIn): GoogleSignIn =>
  quotaProject === undefined ? { tokenCommand } : { tokenCommand, quotaProject };

/** The open pull requests these authors wrote in these repositories (`owner/name`), read and answered as `gh` is signed in. */
export const GitHubPullRequestsSettings = Schema.Struct({
  kind: Schema.Literal('github-pull-requests'),
  repositories: Schema.NonEmptyArray(Repository),
  authors: Schema.NonEmptyArray(Author),
});
export type GitHubPullRequestsSettings = typeof GitHubPullRequestsSettings.Type;

export type SourceSettings = GoogleDocSettings | GitHubPullRequestsSettings;
export interface CommentWatchSettings {
  /** The name that tags the agent in a pull request or Doc comment, without its @. */
  readonly tag: string;
  readonly google?: GoogleSignIn;
  readonly sources: ReadonlyArray<SourceSettings>;
}

const Listed = Schema.decodeUnknownEffect(Schema.Struct({
  tag: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/))),
  sources: Schema.Array(Schema.Unknown),
  google: Schema.optionalKey(GoogleSignIn),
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
  return { tag: listed.tag ?? DEFAULT_TAG, sources, ...(listed.google === undefined ? {} : { google: listed.google }) };
});

export const WatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literals(['watch', 'unwatch']), kind: Schema.Literal('pr'), repository: Repository, author: Author }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('doc'), document: Name }),
]);
export type WatchChange = typeof WatchChange.Type;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function changedSources(sources: ReadonlyArray<SourceSettings>, change: WatchChange): ReadonlyArray<SourceSettings> {
  if (change.kind === 'doc') {
    return sources.some((s) => s.kind === 'google-doc' && s.document === change.document)
      ? sources.filter((s) => s.kind !== 'google-doc' || s.document !== change.document)
      : sources;
  }
  const { repository, author } = change;
  const existing = repositoryAuthors(sources).some((p) => same(p.repository, repository) && same(p.author, author));
  if (change.action === 'watch') {
    return existing ? sources : [...sources, { kind: 'github-pull-requests', repositories: [repository], authors: [author] }];
  }
  if (!existing) return sources;
  // A source is a cross product. Only the selected repository loses the author.
  return sources.flatMap((s): ReadonlyArray<SourceSettings> => {
    if (s.kind !== 'github-pull-requests' || !s.repositories.some((r) => same(r, repository)) || !s.authors.some((a) => same(a, author))) return [s];
    const [firstRepository, ...otherRepositories] = s.repositories.filter((r) => !same(r, repository));
    const [firstAuthor, ...otherAuthors] = s.authors.filter((a) => !same(a, author));
    const selected = s.repositories.find((r) => same(r, repository))!;
    return [
      ...(firstRepository === undefined ? [] : [{ ...s, repositories: [firstRepository, ...otherRepositories] } as const]),
      ...(firstAuthor === undefined ? [] : [{ ...s, repositories: [selected], authors: [firstAuthor, ...otherAuthors] } as const]),
    ];
  });
}

/** Use the named Doc's sign-in for its check, otherwise the machine default or the sole sign-in already in use. */
export const googleSignIn = (settings: CommentWatchSettings, document?: string): GoogleSignIn | undefined => {
  const existing = settings.sources.find((s): s is GoogleDocSettings => s.kind === 'google-doc' && s.document === document);
  if (existing !== undefined) return googleSignInOf(existing);
  if (settings.google !== undefined) return settings.google;
  const accounts = settings.sources.flatMap((s) => s.kind === 'google-doc' ? [googleSignInOf(s)] : []);
  const [first] = accounts;
  return first !== undefined && accounts.every((account) => JSON.stringify(account) === JSON.stringify(first)) ? first : undefined;
};

const SettingsFile = Schema.Record(Schema.String, Schema.Unknown);
const readFile = (file: string) => Effect.try({
  try: () => Schema.decodeUnknownSync(SettingsFile)(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}),
  catch: (cause) => String(cause),
});
const watchSettings = (raw: unknown) => raw === undefined
  ? Effect.succeed({ tag: DEFAULT_TAG, sources: [] } satisfies CommentWatchSettings)
  : decodeSettings(raw);

/** What a settings file says to watch: no source where it names none. */
export const readSettings = (file: string): Effect.Effect<CommentWatchSettings, string> =>
  Effect.flatMap(Effect.mapError(readFile(file), (why) => file + ' could not be read: ' + why),
    (raw) => Effect.mapError(watchSettings(raw['commentWatch']), (why) => 'commentWatch in ' + file + ': ' + why));

/** Edits only commentWatch, replacing the file atomically. The daemon serializes edits and their reloads. */
export const changeSettings = (file: string, input: unknown) => Effect.gen(function* () {
  const change = yield* Effect.mapError(Schema.decodeUnknownEffect(WatchChange, { onExcessProperty: 'error' })(input), (e) => formatIssue(e.issue));
  const raw = yield* readFile(file);
  const current = yield* watchSettings(raw['commentWatch']);
  const sources = changedSources(current.sources, change);
  if (sources === current.sources) return false;
  const original = raw['commentWatch'];
  // Preserve a sole legacy sign-in when its last Doc is removed, so Drive can still list Docs.
  const keepGoogle = change.kind === 'doc' && !sources.some((s) => s.kind === 'google-doc') ? googleSignIn(current) : undefined;
  const commentWatch = {
    ...(typeof original === 'object' && original !== null ? original : {}), sources,
    ...(keepGoogle === undefined ? {} : { google: keepGoogle }),
  };
  yield* Effect.try({
    try: () => {
      const temporary = file + '.' + randomUUID();
      try {
        fs.writeFileSync(temporary, JSON.stringify({ ...raw, commentWatch }, null, 2) + '\n', { flag: 'wx', mode: fs.statSync(file).mode & 0o777 });
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    catch: (cause) => 'could not save ' + file + ': ' + String(cause),
  });
  return true;
});
