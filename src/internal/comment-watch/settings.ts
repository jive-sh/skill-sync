import { prSettings } from '../pr-watch/settings';
import { parseSettings, updateSettings } from '../machine-jsonc';
import { ProjectWatchChange, type ProjectSettings } from './source/project/settings';
/**
 * WHAT THIS MACHINE WATCHES, from `commentWatch` in `~/.jive/skill-sync.jsonc`. The code knows kinds of sources and nothing
 * about any one of them: every Doc, repository, page, person and T3 project is named here, on the machine that watches them.
 * What each kind's entries hold, and how a watch change alters them, is that kind's (`source/kinds.ts`).
 */
import { Effect, Schema, SchemaIssue } from 'effect';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DEFAULT_TAG } from './protocol';
import { ConfluencePageWatchChange, type ConfluencePageSettings } from './source/confluence-page/settings';
import { DiscordChannelWatchChange, type DiscordChannelSettings } from './source/discord-channel/settings';
import { GitHubPullRequestsWatchChange, repositoryProjects, type GitHubPullRequestsSettings } from './source/github-pull-requests/settings';
import { GoogleDocWatchChange, GoogleSignIn, type GoogleDocSettings } from './source/google-doc/settings';
import { SlackApp, SlackChannelWatchChange, type SlackChannelSettings } from './source/slack-channel/settings';
import { KINDS } from './source/kinds';

export type SourceSettings = GoogleDocSettings | GitHubPullRequestsSettings | ConfluencePageSettings | DiscordChannelSettings | SlackChannelSettings | ProjectSettings;
export interface CommentWatchSettings {
  /** The name that tags the agent wherever comments are watched, without its @. In Discord and Slack a mention of the bot tags it too. */
  readonly tag: string;
  readonly google?: GoogleSignIn;
  readonly slack?: SlackApp;
  readonly sources: ReadonlyArray<SourceSettings>;
}

const Listed = Schema.decodeUnknownEffect(Schema.Struct({
  tag: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/))),
  sources: Schema.Array(Schema.Unknown),
  google: Schema.optionalKey(GoogleSignIn),
  slack: Schema.optionalKey(SlackApp),
}), { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

/** The settings' `commentWatch`, or why it names nothing this machine can watch. A typo'd key fails rather than being ignored. */
export const decodeSettings = (raw: unknown): Effect.Effect<CommentWatchSettings, string> => Effect.gen(function* () {
  const listed = yield* Effect.mapError(Listed(raw), (e) => formatIssue(e.issue));
  // Each by its own kind, so what is wrong with one is said of it and not of every kind it might have been.
  const sources = yield* Effect.forEach(listed.sources, (source, i): Effect.Effect<SourceSettings, string> => {
    const kind = typeof source === 'object' && source !== null && 'kind' in source ? source.kind : undefined;
    const known = KINDS.find((k) => k.kind === kind);
    if (known === undefined) return Effect.fail(`source ${i + 1}'s kind is none of ${KINDS.map((k) => k.kind).join(', ')}`);
    return Effect.mapError(known.decode(source), (why) => `source ${i + 1} (${known.kind}): ${why}`);
  });
  const named = KINDS.flatMap((k) => k.places(sources));
  const twice = named.find((p, i) => named.indexOf(p) !== i);
  if (twice !== undefined) return yield* Effect.fail(`${twice} is named twice`);
  const projects = repositoryProjects(sources);
  if ('twice' in projects) return yield* Effect.fail(`${projects.twice} is named for two T3 projects: a repository's pull requests go to one project's Comment Router`);
  return { ...listed, tag: listed.tag ?? DEFAULT_TAG, sources };
});

/** A change to what is watched, from a watch command: each kind's own. */
export const WatchChange = Schema.Union([...GitHubPullRequestsWatchChange.members, GoogleDocWatchChange, ...ConfluencePageWatchChange.members, ...DiscordChannelWatchChange.members, ...SlackChannelWatchChange.members, ...ProjectWatchChange.members]);
export type WatchChange = typeof WatchChange.Type;

const SettingsFile = Schema.Record(Schema.String, Schema.Unknown);
const readFile = (file: string) => Effect.try({
  try: () => Schema.decodeUnknownSync(SettingsFile)(fs.existsSync(file) ? parseSettings(fs.readFileSync(file, 'utf8')) : {}),
  catch: (cause) => String(cause),
});
const watchSettings = (raw: unknown): Effect.Effect<CommentWatchSettings, string> => raw === undefined
  ? Effect.succeed({ tag: DEFAULT_TAG, sources: [] } satisfies CommentWatchSettings)
  : decodeSettings(raw);

export const readWatches = (file: string) => Effect.gen(function* () {
  const raw = yield* readFile(file);
  const comments = yield* watchSettings(raw['commentWatch']);
  const prs = yield* Effect.try({ try: () => prSettings(raw, comments), catch: (e) => String(e) });
  return { comments, prs };
});

/** What a settings file says to watch: no source where it names none. */
export const readSettings = (file: string): Effect.Effect<CommentWatchSettings, string> =>
  Effect.flatMap(Effect.mapError(readFile(file), (why) => file + ' could not be read: ' + why),
    (raw) => Effect.mapError(watchSettings(raw['commentWatch']), (why) => 'commentWatch in ' + file + ': ' + why));

/** The settings after a change: each kind takes the change that is its own. */
export const changedSettings = (settings: CommentWatchSettings, change: WatchChange): CommentWatchSettings =>
  KINDS.reduce((current, kind) => kind.change({ settings: current, change }), settings);

/** Edits only commentWatch, replacing the file atomically. The daemon serializes edits and their reloads. */
export const changeSettings = (file: string, input: unknown) => Effect.gen(function* () {
  const change = yield* Effect.mapError(Schema.decodeUnknownEffect(WatchChange, { onExcessProperty: 'error' })(input), (e) => formatIssue(e.issue));
  const raw = yield* readFile(file);
  const current = yield* watchSettings(raw['commentWatch']);
  const changed = changedSettings(current, change);
  yield* Effect.try({ try: () => prSettings(raw, changed), catch: (e) => String(e) });
  if (changed === current) return false;
  const original = raw['commentWatch'];
  const commentWatch = {
    ...(typeof original === 'object' && original !== null ? original : {}), sources: changed.sources,
    ...(changed.google === undefined ? {} : { google: changed.google }),
  };
  yield* Effect.try({
    try: () => {
      const temporary = file + '.' + randomUUID();
      try {
        fs.writeFileSync(temporary, updateSettings(fs.readFileSync(file, 'utf8'), 'commentWatch', commentWatch), { flag: 'wx', mode: fs.statSync(file).mode & 0o777 });
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    catch: (cause) => 'could not save ' + file + ': ' + String(cause),
  });
  return true;
});
